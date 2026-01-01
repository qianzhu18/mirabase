import { z } from "zod"

import { EngineError } from "../engine-error.js"
import type { CandidateFilter } from "../recall/recall-scope.js"
import { LABEL_EXPRESSION_LIMITS, type LabelExpression } from "../recall/label-expression.js"

/**
 * Caller metadata. The API shape is `metadata: {key: value | [values]}`, stored as `key=value` strings in
 * `entries.labels`, one per value. Keys cannot contain `=`, so splitting at the first `=` is unambiguous. Filters match
 * exactly, and all three stages (PostgreSQL candidates, vector index pushdown, authoritative recheck) use the same
 * `CandidateFilter.labels`, so the index never admits what the recheck rejects.
 *
 * Keys starting with `mirabase.` belong to the service (`mirabase.mode`) and cannot be written by callers. Identity
 * field names in the body (`user_id`, `tenant_id` and the like) are rejected with 403 earlier by
 * `assertNoAuthContextOverrides`; this module does not relax that.
 */
export const METADATA_MAX_VALUES = 32
const METADATA_VALUE_MAX_BYTES = 256
const RESERVED_KEY_PREFIX = "mirabase."

const MetadataKey = z.string().regex(/^[a-z0-9_.-]{1,64}$/u, "metadata keys are 1 to 64 of a-z, 0-9, '_', '.', '-'")
  .refine((key) => !key.startsWith(RESERVED_KEY_PREFIX), "metadata keys starting with 'mirabase.' are reserved")

const MetadataValue = z.string().min(1, "metadata values must not be empty")
  .refine((value) => Buffer.byteLength(value, "utf8") <= METADATA_VALUE_MAX_BYTES, `metadata values are at most ${String(METADATA_VALUE_MAX_BYTES)} bytes`)

const MetadataValues = z.array(MetadataValue).min(1).max(METADATA_MAX_VALUES)

function countValues(metadata: Readonly<Record<string, string | readonly string[]>>): number {
  return Object.values(metadata).reduce((total, value) => total + (typeof value === "string" ? 1 : new Set(value).size), 0)
}

/**
 * zod wraps key problems as "Invalid key in record"; this surfaces the inner message that states the rule. `field`
 * remains `metadata.<key>`.
 */
const keyMessage = { error: (issue: { readonly code?: string; readonly issues?: readonly { readonly message: string }[] }) =>
  issue.code === "invalid_key" ? issue.issues?.[0]?.message : undefined }

export const MetadataSchema = z.record(MetadataKey, z.union([MetadataValue, MetadataValues]), keyMessage)
  .refine((metadata) => countValues(metadata) <= METADATA_MAX_VALUES, `metadata holds at most ${String(METADATA_MAX_VALUES)} values in total`)

export type EntryMetadata = Readonly<Record<string, string | readonly string[]>>

/**
 * Sorted and deduplicated: the same metadata yields the same array whatever the order of keys and values, which
 * comparison and idempotency rely on.
 */
export function metadataLabels(metadata: EntryMetadata): string[] {
  const labels = new Set<string>()
  for (const [key, value] of Object.entries(metadata)) {
    for (const item of typeof value === "string" ? [value] : value) labels.add(`${key}=${item}`)
  }
  return [...labels].sort()
}

/**
 * Reads labels back: a single value is a string, several values a sorted array. Labels without `=` were not written
 * through here and are omitted.
 */
export function labelsMetadata(labels: readonly string[]): Record<string, string | string[]> {
  const grouped = new Map<string, string[]>()
  for (const label of [...labels].sort()) {
    const cut = label.indexOf("=")
    if (cut <= 0) continue
    const key = label.slice(0, cut)
    grouped.set(key, [...(grouped.get(key) ?? []), label.slice(cut + 1)])
  }
  return Object.fromEntries([...grouped].map(([key, values]) => [key, values.length === 1 ? values[0] as string : values]))
}

/**
 * Merge by key (`metadata_patch` of `PATCH /v2/entries/{id}`): a key with a value is replaced, a key with `null` is
 * removed, other keys are untouched.
 * `metadata` replaces everything, so two callers changing different keys would overwrite each other; the patch is
 * merged with the current value read under the entry's row lock and does not.
 */
export const MetadataPatchSchema = z.record(MetadataKey, z.union([MetadataValue, MetadataValues, z.null()]), keyMessage)
  .refine((patch) => Object.keys(patch).length >= 1, "metadata_patch needs at least one key")

export type EntryMetadataPatch = Readonly<Record<string, string | readonly string[] | null>>

/**
 * Returns the stored labels with the patch applied. Exceeding the total limit after the merge is a 422 and nothing is
 * written.
 */
export function patchedLabels(stored: readonly string[], patch: EntryMetadataPatch): string[] {
  const merged: Record<string, string | readonly string[]> = labelsMetadata(stored)
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key]
    else merged[key] = value
  }
  if (countValues(merged) > METADATA_MAX_VALUES) {
    throw new EngineError("validation_error", 422, `metadata holds at most ${String(METADATA_MAX_VALUES)} values in total`, "metadata_patch")
  }
  // Labels not written as metadata (no `=`) are kept: `labelsMetadata` omits them and the merge must not drop them.
  return [...new Set([...metadataLabels(merged), ...stored.filter((label) => label.indexOf("=") <= 0)])].sort()
}

/**
 * Metadata filter of the list (`GET /v2/entries?metadata=`): a JSON object giving one required value per key; keys are
 * combined with AND.
 * Exact match only, the same as a single value in the retrieval `filter.metadata`; `any` is not accepted on the list.
 */
export const MetadataMatchSchema = z.record(MetadataKey, MetadataValue, keyMessage)
  .refine((match) => Object.keys(match).length >= 1 && Object.keys(match).length <= 8, "metadata takes 1 to 8 keys")

/**
 * Parses the JSON from the query string into labels that must all match. Malformed JSON, a non-object, or an invalid
 * key or value is a 422 on `metadata`.
 */
export function metadataMatchLabels(raw: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new EngineError("validation_error", 422, "metadata must be a JSON object such as {\"status\":\"final\"}", "metadata")
  }
  const match = MetadataMatchSchema.safeParse(parsed)
  if (!match.success) {
    throw new EngineError("validation_error", 422, `metadata: ${match.error.issues[0]?.message ?? "must be a JSON object of keys and values"}`, "metadata")
  }
  return metadataLabels(match.data)
}

/**
 * Metadata scope of a key (`metadata_scope` of `POST /v2/api-keys`): one value or a list of values per key. A scoped
 * key reads only entries that carry one of the listed values on every key, and entries it writes get the first value on
 * every key. So `{"customer": ["acme", "shared"]}` reads acme and shared entries and writes acme entries.
 */
export const MetadataScopeSchema = z.record(MetadataKey, z.union([MetadataValue, z.array(MetadataValue).min(1).max(8)]), keyMessage)
  .refine((scope) => Object.keys(scope).length >= 1 && Object.keys(scope).length <= 8, "metadata_scope takes 1 to 8 keys")

export type MetadataScope = Readonly<z.infer<typeof MetadataScopeSchema>>

/**
 * Stored form: one group of `key=value` strings per key. Groups are sorted by key; within a group the caller's order is
 * kept (the first is the value stamped on writes) and duplicates are removed.
 */
export type MetadataScopeGroups = readonly (readonly string[])[]

export function metadataScopeGroups(scope: MetadataScope): string[][] {
  return Object.keys(scope).sort().map((key) => {
    const value = scope[key]
    return [...new Set(typeof value === "string" ? [value] : value ?? [])].map((item) => `${key}=${item}`)
  })
}

/** The shape returned to the caller: a single value is a string, several values an array in stored order. */
export function metadataScopeView(groups: MetadataScopeGroups): Record<string, string | string[]> {
  return Object.fromEntries(groups.flatMap((group) => {
    const first = group[0]
    if (first === undefined) return []
    const cut = first.indexOf("=")
    const values = group.map((label) => label.slice(cut + 1))
    return [[first.slice(0, cut), values.length === 1 ? values[0] as string : values] as const]
  }))
}

/**
 * Validates a scope read from JSONB: a non-empty array of non-empty groups of `key=value` strings for one key. A
 * failure means the data was corrupted.
 */
export const StoredMetadataScopeSchema = z.array(z.array(z.string().regex(/^[a-z0-9_.-]{1,64}=.+$/su)).min(1)).min(1)

export function sameLabels(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((label, index) => label === right[index])
}

const Instant = z.iso.datetime({ offset: true })

/**
 * One condition of `filter.where` (the three retrieval requests of the developer API). A condition is exactly one of
 * the following; anything else is a 422:
 * - `{and: [...]}` or `{or: [...]}` with 1 to 16 conditions;
 * - `{not: condition}`;
 * - `{key, operator}`: `key` is a metadata key and the operator is `eq` (one value), `in` (1 to 32 values), `exists`
 *   (`true` if the key is present, `false` if absent), or a range of `gt` / `gte` / `lt` / `lte` (at least one; all
 *   numbers or all dates).
 *
 * `and` / `or` / `not` nest at most 3 levels and an expression has at most 16 `key` conditions
 * (`LABEL_EXPRESSION_LIMITS`).
 */
export type FilterConditionInput = {
  readonly and?: readonly FilterConditionInput[] | undefined
  readonly or?: readonly FilterConditionInput[] | undefined
  readonly not?: FilterConditionInput | undefined
  readonly key?: string | undefined
  readonly eq?: string | undefined
  readonly in?: readonly string[] | undefined
  readonly exists?: boolean | undefined
  readonly gt?: number | string | undefined
  readonly gte?: number | string | undefined
  readonly lt?: number | string | undefined
  readonly lte?: number | string | undefined
}

const FULL_DATE = /^\d{4}-\d{2}-\d{2}$/u
/**
 * Normalizes a date written as `YYYY-MM-DD` or an ISO instant with a time zone to an ISO instant in UTC. Returns
 * undefined when it cannot be parsed (February 30 included).
 */
export function normalizeDateBound(raw: string): string | undefined {
  if (FULL_DATE.test(raw)) {
    const date = new Date(`${raw}T00:00:00.000Z`)
    return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw ? undefined : date.toISOString()
  }
  if (!Instant.safeParse(raw).success) return undefined
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

const RangeBound = z.union([
  z.number().finite().refine((value) => Math.abs(value) < 1e30, "range bounds are numbers below 1e30 in magnitude"),
  z.string().max(40).refine((value) => normalizeDateBound(value) !== undefined, "a date bound is YYYY-MM-DD or an ISO 8601 instant with an offset"),
])

export const FilterConditionSchema: z.ZodType<FilterConditionInput> = z.lazy(() => z.object({
  and: z.array(FilterConditionSchema).min(1).max(LABEL_EXPRESSION_LIMITS.conditions).optional(),
  or: z.array(FilterConditionSchema).min(1).max(LABEL_EXPRESSION_LIMITS.conditions).optional(),
  not: FilterConditionSchema.optional(),
  key: MetadataKey.optional(),
  eq: MetadataValue.optional(),
  in: MetadataValues.optional(),
  exists: z.boolean().optional(),
  gt: RangeBound.optional(),
  gte: RangeBound.optional(),
  lt: RangeBound.optional(),
  lte: RangeBound.optional(),
}).strict().superRefine((condition, context) => {
  const groups = [condition.and, condition.or, condition.not].filter((item) => item !== undefined).length
  const operators = ["eq", "in", "exists"].filter((name) => condition[name as "eq" | "in" | "exists"] !== undefined).length
  const bounds = (["gt", "gte", "lt", "lte"] as const).filter((name) => condition[name] !== undefined)
  const leaf = condition.key !== undefined || operators > 0 || bounds.length > 0
  if (groups + (leaf ? 1 : 0) !== 1) {
    context.addIssue({ code: "custom", message: "a condition is exactly one of {and}, {or}, {not} or {key, operator}" })
    return
  }
  if (!leaf) return
  if (condition.key === undefined) {
    context.addIssue({ code: "custom", message: "a condition with an operator needs a key", path: ["key"] })
    return
  }
  if (operators + (bounds.length > 0 ? 1 : 0) !== 1) {
    context.addIssue({ code: "custom", message: "a key condition takes exactly one of eq, in, exists, or a range (gt, gte, lt, lte)" })
    return
  }
  const kinds = new Set(bounds.map((name) => typeof condition[name]))
  if (kinds.size > 1) context.addIssue({ code: "custom", message: "range bounds must be all numbers or all dates", path: [bounds[0] ?? "gt"] })
  if (condition.gt !== undefined && condition.gte !== undefined) context.addIssue({ code: "custom", message: "use gt or gte, not both", path: ["gte"] })
  if (condition.lt !== undefined && condition.lte !== undefined) context.addIssue({ code: "custom", message: "use lt or lte, not both", path: ["lte"] })
}))

/** Nesting depth (levels of `and` / `or` / `not`) and number of `key` conditions. */
function expressionSize(condition: FilterConditionInput): { readonly depth: number; readonly conditions: number } {
  const children = condition.and ?? condition.or ?? (condition.not === undefined ? undefined : [condition.not])
  if (children === undefined) return { depth: 0, conditions: 1 }
  const sizes = children.map(expressionSize)
  return { depth: 1 + Math.max(...sizes.map((size) => size.depth)), conditions: sizes.reduce((sum, size) => sum + size.conditions, 0) }
}

const WhereSchema = FilterConditionSchema.superRefine((condition, context) => {
  const size = expressionSize(condition)
  if (size.depth > LABEL_EXPRESSION_LIMITS.depth) {
    context.addIssue({ code: "custom", message: `where nests and, or and not at most ${String(LABEL_EXPRESSION_LIMITS.depth)} levels deep` })
  }
  if (size.conditions > LABEL_EXPRESSION_LIMITS.conditions) {
    context.addIssue({ code: "custom", message: `where holds at most ${String(LABEL_EXPRESSION_LIMITS.conditions)} key conditions` })
  }
})

/** Compiles a validated condition into the expression of the descriptor. */
export function labelExpressionOf(condition: FilterConditionInput): LabelExpression {
  if (condition.and !== undefined) return { kind: "and", items: condition.and.map(labelExpressionOf) }
  if (condition.or !== undefined) return { kind: "or", items: condition.or.map(labelExpressionOf) }
  if (condition.not !== undefined) return { kind: "not", item: labelExpressionOf(condition.not) }
  const key = condition.key ?? ""
  if (condition.eq !== undefined) return { kind: "in", key, values: [condition.eq] }
  if (condition.in !== undefined) return { kind: "in", key, values: [...new Set(condition.in)] }
  if (condition.exists !== undefined) {
    const exists: LabelExpression = { kind: "exists", key }
    return condition.exists ? exists : { kind: "not", item: exists }
  }
  const bounds = { gt: condition.gt, gte: condition.gte, lt: condition.lt, lte: condition.lte }
  const numeric = Object.values(bounds).some((value) => typeof value === "number")
  const pick = <T>(convert: (value: number | string) => T): { gt?: T; gte?: T; lt?: T; lte?: T } => Object.fromEntries(
    Object.entries(bounds).flatMap(([name, value]) => value === undefined ? [] : [[name, convert(value)]]),
  )
  return numeric
    ? { kind: "number_range", key, bounds: pick((value) => value as number) }
    : { kind: "date_range", key, bounds: pick((value) => normalizeDateBound(value as string) ?? "") }
}

const RetrievalFilterShape = {
  metadata: z.record(MetadataKey, z.union([MetadataValue, z.object({ any: MetadataValues }).strict()]), keyMessage)
    .refine((metadata) => Object.keys(metadata).length >= 1 && Object.keys(metadata).length <= METADATA_MAX_VALUES, `filter.metadata takes 1 to ${String(METADATA_MAX_VALUES)} keys`)
    .optional(),
  source_types: z.array(z.string().min(1).max(128)).min(1).max(8).optional(),
  occurred_from: Instant.optional(),
  occurred_to: Instant.optional(),
}

/**
 * The retrieval `filter`. Keys are combined with AND, values inside `any` with OR. Time refers to when the source
 * occurred, falling back to the write time when `occurred_at` was not given; both bounds are inclusive. Field names
 * match the response: `source_types` takes the `source_type` values of hits.
 *
 * This schema is for MCP tools and has no `where`; the three HTTP retrieval requests use
 * `DeveloperRetrievalFilterSchema` below.
 */
export const RetrievalFilterSchema = z.object(RetrievalFilterShape).strict().refine(
  (filter) => filter.metadata !== undefined || filter.source_types !== undefined
    || filter.occurred_from !== undefined || filter.occurred_to !== undefined,
  "filter needs at least one condition",
)

/** The `filter` of HTTP search, context and answer: the fields above plus `where`, combined with AND. */
export const DeveloperRetrievalFilterSchema = z.object({ ...RetrievalFilterShape, where: WhereSchema.optional() }).strict().refine(
  (filter) => filter.metadata !== undefined || filter.source_types !== undefined
    || filter.occurred_from !== undefined || filter.occurred_to !== undefined || filter.where !== undefined,
  "filter needs at least one condition",
)

export type RetrievalFilter = Readonly<z.infer<typeof RetrievalFilterSchema>> & { readonly where?: FilterConditionInput | undefined }

export type RetrievalNarrowing = Pick<CandidateFilter, "labels" | "sourceTypes" | "entryTimeFrom" | "entryTimeTo" | "labelExpression">

/**
 * The `kind` at write time (`text`, `url`, `conversation`) and the `source_type` read back (`note`, `web`,
 * `agent-conversation`) are two vocabularies. Filters accept both, so filtering by `["text"]` does not silently match
 * nothing. Stored and returned values are unchanged.
 */
export const SOURCE_TYPE_OF_INGEST_KIND: Readonly<Record<string, string>> = {
  text: "note",
  url: "web",
  conversation: "agent-conversation",
}

/**
 * Compiles `filter` into candidate filter fields. Without a filter the result is an empty object.
 *
 * `scope` is the metadata scope of the calling key (`key-metadata-scope.ts`): each group is added to `labels`, so
 * candidates come only from within the scope and entries outside it take no candidate slots. This is not the access
 * check: the authoritative recheck reads the key's scope itself (`space-access.ts`).
 */
export function retrievalNarrowing(filter: RetrievalFilter | undefined, scope?: MetadataScopeGroups): RetrievalNarrowing {
  const scoped = scope === undefined || scope.length === 0 ? [] : scope.map((group) => [...group])
  if (filter === undefined) return scoped.length === 0 ? {} : { labels: scoped }
  const from = filter.occurred_from === undefined ? undefined : new Date(filter.occurred_from)
  const to = filter.occurred_to === undefined ? undefined : new Date(filter.occurred_to)
  if (from !== undefined && to !== undefined && from.getTime() > to.getTime()) {
    throw new EngineError("validation_error", 422, "occurred_from is after occurred_to", "filter.occurred_from")
  }
  const asked = filter.metadata === undefined ? [] : Object.entries(filter.metadata).map(([key, value]) =>
    [...new Set(typeof value === "string" ? [value] : value.any)].map((item) => `${key}=${item}`))
  const labels = filter.metadata === undefined && scoped.length === 0 ? undefined : [...scoped, ...asked]
  return {
    ...(labels === undefined ? {} : { labels }),
    ...(filter.where === undefined ? {} : { labelExpression: labelExpressionOf(filter.where) }),
    ...(filter.source_types === undefined ? {} : { sourceTypes: [...new Set(filter.source_types.map((type) => SOURCE_TYPE_OF_INGEST_KIND[type] ?? type))] }),
    ...(from === undefined ? {} : { entryTimeFrom: from.toISOString() }),
    ...(to === undefined ? {} : { entryTimeTo: to.toISOString() }),
  }
}
