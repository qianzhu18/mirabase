/**
 * Metadata filter expressions (`filter.where`): `in`, `not`, `exists`, and numeric and date ranges, combined with `and`
 * / `or`.
 *
 * Like `CandidateFilter.labels` (`filter.metadata`), the expression is part of the descriptor and has two renderings.
 * `compileLabelExpression` renders SQL, used by candidates, the fresh buffer and authority verification, so results
 * always satisfy the expression. `labelExpressionPushdown` renders the vector index pushdown and includes only what can
 * be expressed exactly (`in` and its `and` / `or` / `not`); `exists` and ranges are unconstrained there. Pushdown may
 * only widen, never narrow; extra candidates are rejected by authority verification with the SQL.
 *
 * Metadata lives in `entries.labels`, one `key=value` string per value. Range comparison reads the part after `=`:
 * - Numbers: plain decimals such as `-12` and `3.5` (no scientific notation, no `NaN`); other values are not compared.
 * - Dates: `YYYY-MM-DD` or an ISO 8601 instant; a value without a time zone is read as UTC,
 *   and unparsable values are not compared.
 * When a key has several values, one value inside the range is a match, as with `metadata`.
 *
 * Cost is bounded by `LABEL_EXPRESSION_LIMITS`: nesting depth 3, 16 conditions, 32 values per `in`. Each condition is
 * one clause over the row's `labels` array with no join, and candidates are already narrowed by Space.
 */

export type LabelRangeBounds<T> = { readonly gt?: T; readonly gte?: T; readonly lt?: T; readonly lte?: T }

export type LabelExpression =
  | { readonly kind: "and"; readonly items: readonly LabelExpression[] }
  | { readonly kind: "or"; readonly items: readonly LabelExpression[] }
  | { readonly kind: "not"; readonly item: LabelExpression }
  /** Matches any of the `key=value` pairs. `eq` is an `in` with one value. */
  | { readonly kind: "in"; readonly key: string; readonly values: readonly string[] }
  | { readonly kind: "exists"; readonly key: string }
  | { readonly kind: "number_range"; readonly key: string; readonly bounds: LabelRangeBounds<number> }
  /** Bounds are already normalized to UTC ISO instants. */
  | { readonly kind: "date_range"; readonly key: string; readonly bounds: LabelRangeBounds<string> }

export const LABEL_EXPRESSION_LIMITS = { depth: 3, conditions: 16, values: 32 } as const

/**
 * Number: optional minus sign, up to 30 integer and 30 fractional digits. Text of this form always casts to `numeric`,
 * so the cast inside CASE cannot throw.
 */
const NUMBER_TEXT = "^-?[0-9]{1,30}([.][0-9]{1,30})?$"
/**
 * Date or ISO instant. Combined with `pg_input_is_valid`: February 30 matches this pattern but is not a date, so it is
 * skipped without an error.
 */
const DATE_TEXT = "^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]{1,6})?)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?$"

const OPERATORS = [["gt", ">"], ["gte", ">="], ["lt", "<"], ["lte", "<="]] as const

/**
 * Renders a boolean clause over the `en` alias. `push` adds a parameter and returns its position. The result is never
 * NULL.
 */
export function compileLabelExpression(expression: LabelExpression, push: (value: unknown) => number): string {
  switch (expression.kind) {
    case "and":
      return `(${expression.items.map((item) => compileLabelExpression(item, push)).join(" AND ")})`
    case "or":
      return `(${expression.items.map((item) => compileLabelExpression(item, push)).join(" OR ")})`
    case "not":
      return `(NOT ${compileLabelExpression(expression.item, push)})`
    case "in":
      return `COALESCE(en.labels && $${push(expression.values.map((value) => `${expression.key}=${value}`))}::text[], FALSE)`
    case "exists":
      return `EXISTS (SELECT 1 FROM unnest(en.labels) AS label(v) WHERE starts_with(label.v, $${push(`${expression.key}=`)}))`
    case "number_range":
    case "date_range": {
      const prefix = push(`${expression.key}=`)
      const start = push(expression.key.length + 2)
      const value = `substr(label.v, $${start}::int)`
      const typed = expression.kind === "number_range"
        ? `(CASE WHEN ${value} ~ '${NUMBER_TEXT}' THEN ${value}::numeric END)`
        : `(CASE WHEN ${value} ~ '${DATE_TEXT}' AND pg_input_is_valid(${value}, 'timestamptz') THEN ${value}::timestamptz END)`
      const cast = expression.kind === "number_range" ? "numeric" : "timestamptz"
      const bounds = expression.bounds as LabelRangeBounds<number | string>
      const comparisons = OPERATORS.flatMap(([name, operator]) => {
        const bound = bounds[name]
        return bound === undefined ? [] : [`${typed} ${operator} $${push(typeof bound === "number" ? String(bound) : bound)}::${cast}`]
      })
      return `EXISTS (SELECT 1 FROM unnest(en.labels) AS label(v) WHERE starts_with(label.v, $${prefix}) AND ${comparisons.join(" AND ")})`
    }
    default: {
      const unreachable: never = expression
      return unreachable
    }
  }
}

type Pushdown = { readonly condition: unknown; readonly exact: boolean } | undefined

/**
 * Renders the vector index pushdown. Returns undefined when this part is not pushed down (unconstrained). A part with
 * `exact` false must not go inside `not`: negating a widened condition narrows it and would block points that should
 * match.
 */
export function labelExpressionPushdown(expression: LabelExpression, labelsField: string): Pushdown {
  switch (expression.kind) {
    case "in":
      return { condition: { key: labelsField, match: { any: expression.values.map((value) => `${expression.key}=${value}`) } }, exact: true }
    case "exists":
    case "number_range":
    case "date_range":
      return undefined
    case "and": {
      const parts = expression.items.map((item) => labelExpressionPushdown(item, labelsField))
      const kept = parts.filter((part): part is NonNullable<Pushdown> => part !== undefined)
      if (kept.length === 0) return undefined
      return { condition: { must: kept.map((part) => part.condition) }, exact: kept.length === parts.length && kept.every((part) => part.exact) }
    }
    case "or": {
      const parts = expression.items.map((item) => labelExpressionPushdown(item, labelsField))
      if (parts.some((part) => part === undefined)) return undefined
      const kept = parts as readonly NonNullable<Pushdown>[]
      return { condition: { should: kept.map((part) => part.condition) }, exact: kept.every((part) => part.exact) }
    }
    case "not": {
      const inner = labelExpressionPushdown(expression.item, labelsField)
      return inner === undefined || !inner.exact ? undefined : { condition: { must_not: [inner.condition] }, exact: true }
    }
    default: {
      const unreachable: never = expression
      return unreachable
    }
  }
}
