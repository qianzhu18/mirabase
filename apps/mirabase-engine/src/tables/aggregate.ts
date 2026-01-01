import type { TableGrid, TableRow } from "@mirabase/document-parsing"
import { AggregateBudget, AggregateTimeBudgetExceeded, type BudgetSkip } from "./aggregate-budget.js"
import { computeAggregate, type AggregateComputation, type ComputeSkip } from "./aggregate-calc.js"
import { formatDecimal, type Decimal } from "./aggregate-decimal.js"
import { profileTable, type ColumnProfile, type TableProfile, type TableSkip } from "./aggregate-profile.js"
import { questionHasAggregateWords, readAggregateQuestion, type AggregatePlan, type QuestionSkip } from "./aggregate-question.js"
import type { TableSheet } from "./model.js"

/**
 * Table aggregation computed by the server.
 *
 * A language model handed a whole table miscounts and misadds rows, and a context budget may hold only part of the
 * table. For aggregation questions the server therefore computes the number itself and returns it as a separate piece
 * of evidence.
 *
 * When: only on the developer API context route (`/v2/retrieval/context` and `/v2/retrieval/answer`). If the question
 * has aggregation words (`aggregateIntent`) and retrieval hit a table the caller can read, the question is read against
 * the whole table. `answer` reads the original question of this turn, not the retrieval query, which may carry
 * conditions from an earlier turn. Supported: sum, count, average, single-row maximum and minimum, and "which X has the
 * most or least" (group by X, sum or count, pick one). Filters are values of the table's columns found in the question
 * and a date on the only date column; values of one column are ORed, columns are ANDed.
 *
 * Principle: fail closed. The result is served as authoritative evidence, so it exists only when the whole question was
 * understood: every filter, negation, grouping and date maps to the table and no qualifier is left unread. Otherwise
 * nothing is added and the ordinary evidence answers. A missed computation costs little; a wrong number marked as exact
 * is far worse.
 *
 * - Reading (`aggregate-question.ts`): rules, no model. Every character must be claimed as a date, a table value, a
 *   header or a lexicon word (`aggregate-lexicon.ts`).
 * - Arithmetic (`aggregate-calc.ts`, `aggregate-decimal.ts`): every data row, fixed-point decimals, averages rounded to
 *   two more places than the operands and marked as rounded; rows with an empty measured cell are left out and counted.
 * - Data rows (`aggregate-profile.ts`): rows below the header minus verified total and subtotal rows. Tables whose rows
 *   cannot be determined safely are not computed.
 * - Limits (`aggregate-budget.ts`): rows, cells, characters and synchronous time per request, question length, and
 *   characters examined per cell.
 *
 * Output: one separate evidence entry (`ComputedTableOption` in `recall/context-router/assemble.ts`), placed first for
 * its source and citing the table's entry and version. Its first line is the fixed `COMPUTED_TABLE_MARKER`, followed by
 * operation, column, filters, `N of M rows` and the result, then the matching rows or group values when they fit. The
 * response shape is unchanged and `tableEvidenceProjections` is untouched. The reason for a refusal is recorded in
 * `route.rules_fired` as `table_aggregate:not_computed:<reason>`. A file's own text can contain the marker line, so
 * callers must not treat it as proof of origin.
 *
 * Access: the table is read through `readVisibleTableData`, which applies the read root and the key's metadata scope,
 * and only tables that still have matching chunks after final filtering are considered.
 *
 * Not supported, all refused: ambiguous readings; malformed tables; negation, comparison, ranges, relative time,
 * quarters, top N, one number per group, distinct counts, shares, nested operations and two questions in one sentence;
 * joins and aggregation across tables or worksheets. Each table is computed on its own, with at most
 * `MAX_COMPUTED_TABLES` results per question.
 */

/**
 * First line of a computed evidence entry. Fixed text: callers and models use it to tell a server-computed result from
 * table content.
 */
export const COMPUTED_TABLE_MARKER = "Computed by the server from the complete table (exact arithmetic over every data row, not a model estimate)."

export {
  AggregateBudget, AGGREGATE_TIME_BUDGET_MS, MAX_AGGREGATE_CELLS_PER_REQUEST, MAX_AGGREGATE_CHARS_PER_REQUEST, MAX_AGGREGATE_QUESTION_CHARS, MAX_AGGREGATE_ROWS_PER_REQUEST,
} from "./aggregate-budget.js"
export const MAX_COMPUTED_TABLES = 3
/** Maximum matching rows listed; beyond that only the number is given. */
const MAX_LISTED_ROWS = 200
const MAX_LISTED_GROUPS = 50
const MAX_LISTED_POSITIONS = 5

export type AggregateSkip = TableSkip | QuestionSkip | ComputeSkip | BudgetSkip

/**
 * A computed result. `summary` holds the marker, operation, filters, row count and result; `detail` holds the matching
 * rows or group values and may be omitted.
 */
export type TableAggregate = {
  readonly summary: readonly string[]
  readonly detail: readonly string[]
  /** Data rows scanned, charged against the size caps. */
  readonly scannedRows: number
}

export type TableAggregateOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "skipped"; readonly reason: AggregateSkip }
  | { readonly kind: "computed"; readonly aggregate: TableAggregate }

/** Detects aggregation words from the question alone, so the whole table is read only when needed. */
export function aggregateIntent(question: string): boolean {
  return questionHasAggregateWords(question)
}

const quoted = (text: string): string => `"${text.replaceAll('"', '\\"')}"`
const csv = (value: string): string => (/[",\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value)
const pad = (value: number): string => String(value).padStart(2, "0")

function columnOf(profile: TableProfile, index: number | undefined): ColumnProfile {
  const column = profile.columns.find((item) => item.index === index)
  if (column === undefined) throw new Error("aggregate plan names a column the table does not have")
  return column
}

function amount(value: Decimal, column: ColumnProfile | undefined): string {
  // Currency goes first as written in the table (`$`, `S$`); a code such as `USD` is followed by a space.
  const currency = column?.currency.toUpperCase() ?? ""
  return `${currency}${/[A-Z]$/u.test(currency) ? " " : ""}${formatDecimal(value)}${column === undefined || column.unit === "" ? "" : ` ${column.unit}`}`
}

function filterText(profile: TableProfile, plan: AggregatePlan): string {
  const parts = plan.equals.map((filter) => {
    const column = columnOf(profile, filter.column)
    const labels = filter.values.map((value) => quoted(column.values.get(value) ?? value))
    return labels.length === 1 ? `${column.name} = ${labels[0] ?? ""}` : `${column.name} is one of ${labels.join(", ")}`
  })
  const date = plan.date
  if (date !== undefined) {
    const name = columnOf(profile, date.column).name
    if (date.year === undefined) parts.push(`${name} in month ${pad(date.month ?? 0)}${date.day === undefined ? "" : `, day ${pad(date.day)}`} (the question gave no year; no row of this table falls in it)`)
    else {
      const value = [String(date.year), ...(date.month === undefined ? [] : [pad(date.month)]), ...(date.day === undefined ? [] : [pad(date.day)])].join("-")
      const inferred = date.yearInferred ? ` (the question gave no year; ${String(date.year)} is the only year in this table that has it)` : ""
      parts.push(`${name} ${date.day === undefined ? "in" : "="} ${value}${inferred}`)
    }
  }
  return parts.length === 0 ? "none (all rows)" : parts.join("; ")
}

function operationText(profile: TableProfile, plan: AggregatePlan): string {
  const measure = plan.measure === undefined ? "" : quoted(columnOf(profile, plan.measure).name)
  if (plan.op === "count") return "count of rows"
  if (plan.op === "sum") return `sum of column ${measure}`
  if (plan.op === "average") return `average of column ${measure} (per row)`
  if (plan.op === "max" || plan.op === "min") return `${plan.op === "max" ? "largest" : "smallest"} single value in column ${measure}`
  const group = columnOf(profile, plan.groupBy).name
  const each = plan.groupOp === "count" ? "count of rows" : `sum of column ${measure}`
  const most = plan.groupOp === "count" ? (plan.op === "argmax" ? "most rows" : "fewest rows") : `${plan.op === "argmax" ? "largest" : "smallest"} sum`
  return `${each} for each value of column ${quoted(group)}; the ${group} with the ${most}`
}

function positions(rows: readonly number[]): string {
  const shown = rows.slice(0, MAX_LISTED_POSITIONS).join(", ")
  return `${rows.length === 1 ? "row" : "rows"} ${shown}${rows.length > MAX_LISTED_POSITIONS ? ` and ${String(rows.length - MAX_LISTED_POSITIONS)} more` : ""}`
}

function resultText(profile: TableProfile, computed: AggregateComputation): string {
  const { plan, value } = computed
  const measure = plan.measure === undefined ? undefined : columnOf(profile, plan.measure)
  if (value.kind === "count") return String(value.value)
  if (value.kind === "sum") return amount(value.value, measure)
  if (value.kind === "extreme") return `${amount(value.value, measure)} (${positions(value.at)})`
  if (value.kind === "average") {
    const how = value.exact ? "exact" : `rounded half up to ${String(value.places)} decimal places`
    return `${amount(value.value, measure)} (average of ${String(value.count)} values; sum ${formatDecimal(value.total)}; ${how})`
  }
  const group = columnOf(profile, plan.groupBy).name
  const figure = (digits: Decimal): string => plan.groupOp === "count" ? `${formatDecimal(digits)} rows` : amount(digits, measure)
  const [winner, ...ties] = value.winners
  if (winner === undefined) return ""
  if (ties.length === 0) return `${group} = ${quoted(winner.label)} with ${figure(winner.value)}`
  return `tie between ${value.winners.map((item) => `${group} = ${quoted(item.label)}`).join(" and ")}, each with ${figure(winner.value)}`
}

/** Notes a reader needs to verify the result: which total rows were excluded and whether identical rows exist. */
function tableNotes(profile: TableProfile): string {
  const notes: string[] = []
  const excluded = profile.summaryRows.length
  if (excluded > 0) notes.push(`${String(excluded)} total/subtotal ${excluded === 1 ? "row" : "rows"} of the table (${positions(profile.summaryRows)}) excluded, not counted as data`)
  if (profile.duplicateRows > 0) notes.push(`${String(profile.duplicateRows)} data ${profile.duplicateRows === 1 ? "row is an exact duplicate" : "rows are exact duplicates"} of an earlier row and ${profile.duplicateRows === 1 ? "is" : "are"} counted like any other row`)
  return notes.map((note) => `; ${note}`).join("")
}

function rowsText(profile: TableProfile, computed: AggregateComputation): string {
  const { plan, matched, totalRows, skippedEmpty } = computed
  const filtered = plan.equals.length > 0 || plan.date !== undefined
  const head = `${filtered ? `${String(matched.length)} of ${String(totalRows)} rows matched the filter` : `all ${String(totalRows)} rows`}${tableNotes(profile)}`
  if (skippedEmpty === 0) return head
  // Rows left out of the arithmetic: the measured cell, or the grouping cell, is empty.
  const blank = [...(plan.measure === undefined ? [] : [plan.measure]), ...(plan.groupBy === undefined ? [] : [plan.groupBy])]
    .map((index) => quoted(columnOf(profile, index).name)).join(" or ")
  return `${head}; ${String(skippedEmpty)} of them left out for an empty ${blank} cell`
}

function rowLine(sheet: TableSheet, row: TableRow): string {
  const values = new Map(row[1].map((cell) => [cell[0], cell[2]]))
  return [String(row[0]), ...sheet.columns.map((column) => csv(values.get(column.index) ?? ""))].join(",")
}

function detailLines(sheet: TableSheet, profile: TableProfile, computed: AggregateComputation): readonly string[] {
  const { plan, matched, totalRows, value } = computed
  if (value.kind === "groups") {
    const group = columnOf(profile, plan.groupBy).name
    const figure = plan.groupOp === "count" ? "rows" : `sum of ${columnOf(profile, plan.measure).name}`
    const shown = value.groups.slice(0, MAX_LISTED_GROUPS)
    const order = plan.op === "argmax" ? "largest first" : "smallest first"
    return [
      `Groups (${String(shown.length)} of ${String(value.groups.length)} groups, ${order}):`,
      [csv(group), csv(figure), ...(plan.groupOp === "count" ? [] : ["rows"])].join(","),
      ...shown.map((item) => [csv(item.label), formatDecimal(item.value), ...(plan.groupOp === "count" ? [] : [String(item.rows)])].join(",")),
    ]
  }
  // Rows are not listed when all rows match: that is the whole table.
  if (matched.length === 0 || matched.length === totalRows || matched.length > MAX_LISTED_ROWS) return []
  return [
    `Matching rows (${String(matched.length)} of ${String(totalRows)} rows):`,
    ["row", ...sheet.columns.map((column) => csv(column.name))].join(","),
    ...matched.map((row) => rowLine(sheet, row)),
  ]
}

/**
 * Reads the question and computes over the whole table. `title` is the file's own name, which a question may use to
 * refer to the table. `budget` is the request's size and time budget, shared across tables; a fresh one is created when
 * omitted.
 *
 * Returns `none` for a non-aggregation question, `skipped` with a reason when the question cannot be read, the table is
 * malformed or a cap is exceeded, and otherwise the computed result.
 */
export function aggregateTable(question: string, sheet: TableSheet, grid: TableGrid, context: { readonly title?: string; readonly budget?: AggregateBudget } = {}): TableAggregateOutcome {
  if (!aggregateIntent(question)) return { kind: "none" }
  const budget = context.budget ?? new AggregateBudget()
  const over = budget.admit(grid)
  if (over !== undefined) return { kind: "skipped", reason: over }
  budget.begin()
  try {
    return aggregateAdmitted(question, sheet, grid, { ...context, budget })
  } catch (error) {
    if (error instanceof AggregateTimeBudgetExceeded) return { kind: "skipped", reason: "time_budget" }
    throw error
  } finally {
    budget.end()
  }
}

function aggregateAdmitted(question: string, sheet: TableSheet, grid: TableGrid, context: { readonly title?: string; readonly budget: AggregateBudget }): TableAggregateOutcome {
  const profiled = profileTable(sheet, grid, context.budget)
  if ("skip" in profiled) return { kind: "skipped", reason: profiled.skip }
  const { profile } = profiled
  const reading = readAggregateQuestion(question, profile, context)
  if (reading.kind === "none") return { kind: "none" }
  if (reading.kind === "skip") return { kind: "skipped", reason: reading.reason }
  const result = computeAggregate(profile, reading.plan, context.budget)
  if ("skip" in result) return { kind: "skipped", reason: result.skip }
  const { computed } = result
  const where = sheet.name === null ? "" : `Sheet: ${quoted(sheet.name)}`
  return {
    kind: "computed",
    aggregate: {
      summary: [
        COMPUTED_TABLE_MARKER,
        ...(where === "" ? [] : [where]),
        `Operation: ${operationText(profile, reading.plan)}`,
        `Filter: ${filterText(profile, reading.plan)}`,
        `Rows: ${rowsText(profile, computed)}`,
        `Result: ${resultText(profile, computed)}`,
      ],
      detail: detailLines(sheet, profile, computed),
      scannedRows: profile.rows.length,
    },
  }
}

/**
 * Renders the text of a result. `detail: false` gives the summary only, for small budgets. With several tables
 * computed, each result says it covers only its own table.
 */
export function aggregateText(aggregate: TableAggregate, options: { readonly detail: boolean; readonly tables?: number }): string {
  const [marker = COMPUTED_TABLE_MARKER, ...rest] = aggregate.summary
  const scope = (options.tables ?? 1) > 1 ? [`Scope: this table only. ${String(options.tables)} tables matched this question, each computed separately; they are not added together.`] : []
  return [marker, ...scope, ...rest, ...(options.detail ? aggregate.detail : [])].join("\n")
}
