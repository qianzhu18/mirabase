import { z } from "zod"

import { CONTEXT_TOKENIZER } from "../../adapters/context-tokenizer.js"
import { SELECTION_REASONS } from "../../recall/context-router/assemble.js"
import { CONTEXT_DETAILS, CONTEXT_PURPOSES, CONTEXT_SOURCES, CONTEXT_TIERS } from "../../recall/context-router/plan.js"
import { TASK_KINDS } from "../../recall/context-router/planner.js"
import { cloudInputString } from "../../requests/cloud-input-string.js"
import { DeveloperRetrievalFilterSchema } from "../../entries/entry-metadata.js"
import { RoutedContextFlagSchema } from "../../contracts/context-contract.js"
import { isValidTimeZone } from "../../recall/answer-dates.js"
import { OUTPUT_LANGUAGE_TAG, OUTPUT_LANGUAGE_TAG_MAX_CHARS } from "../../recall/answer-output-language.js"
import { MemoryContextSectionSchema } from "../../contracts/memory-context-contract.js"
import { EXPLAIN_ADMISSIONS, EXPLAIN_BOOSTS, EXPLAIN_BRANCHES } from "../../recall/retrieval-explain.js"
import { MAX_PER_ENTRY } from "../../recall/retrieval-profiles.js"
import { SearchMemorySchema } from "./search-memories.js"
import { assertWithinPathHistory, parseAsOf, type AsOf } from "../as-of.js"

const Id = cloudInputString(256, "trim", "nonempty")

/**
 * Reference instant and time zone for relative times in a question ("yesterday", "last week"). Search, context and
 * answer share these two fields; the defaults are now and the deployment's time zone.
 */
const RetrievalClockFields = {
  reference_time: z.iso.datetime({ offset: true }).optional(),
  /**
   * Retrieve as of an earlier moment (`cloud-api/as-of.ts`): only passages of the version each entry had then, from
   * entries that existed and were not in the trash then, and only memories held then. Also the default
   * `reference_time`. Range and format are checked by `retrievalMoment`.
   */
  as_of: z.string().min(1).max(64).optional(),
  timezone: z.string().min(1).max(64)
    .refine(isValidTimeZone, { message: "timezone must be an IANA time zone name such as America/New_York" }).optional(),
}

export type RetrievalClockInput = {
  readonly reference_time?: string | undefined; readonly timezone?: string | undefined; readonly as_of?: string | undefined
}

/** The reference time given by the request; otherwise the moment being read (`as_of`); otherwise now. */
export function retrievalReferenceTime(input: RetrievalClockInput): Date {
  if (input.reference_time !== undefined) return new Date(input.reference_time)
  return input.as_of === undefined ? new Date() : new Date(input.as_of)
}

/**
 * The moment a retrieval request reads at, validated: an RFC 3339 instant, not in the future, and within the change
 * feed's retention (retrieval needs each entry's trash state then).
 */
export function retrievalMoment(input: RetrievalClockInput): AsOf | undefined {
  if (input.as_of === undefined) return undefined
  const asOf = parseAsOf(input.as_of)
  assertWithinPathHistory(asOf)
  return asOf
}

/** What a response says about the moment it was read at. */
export const RetrievalAsOfSchema = z.object({
  time: z.string(),
  /**
   * Entries the caller can read that existed then and have changed since: their text of that moment is not in the
   * search index, so this result cannot contain it. `count` stops at 100 (`capped`); `entries` lists up to 20 with
   * the version each had then, to read with `GET /v2/entries/{id}/content?as_of=`.
   */
  not_searchable: z.object({
    count: z.number().int().nonnegative(),
    capped: z.boolean(),
    entries: z.array(z.object({ entry_id: z.string(), version_id: z.string() }).strict()),
  }).strict(),
}).strict()
const SpaceIds = z.array(Id).min(1).max(64)

/**
 * `explain: true`: each hit, item and citation gets an `explain`, and the response a top-level `explain`. It only adds
 * fields; results and order do not change, and without it retrieval does no extra work (`recall/retrieval-explain.ts`).
 */
const ExplainFlag = { explain: z.boolean().optional() }

const ExplainRank = z.object({ rank: z.number().int().positive(), score: z.number() }).strict()

export const HitExplainSchema = z.object({
  found_by: z.array(z.object({ branch: z.enum(EXPLAIN_BRANCHES), rank: z.number().int().positive() }).strict()).readonly(),
  fused: ExplainRank.optional(),
  rerank: ExplainRank.extend({ pass: z.string().optional() }).strict().optional(),
  matched_terms: z.array(z.string()).readonly().optional(),
  lexical: z.enum(["strong", "covered", "partial"]).optional(),
  admitted_by: z.enum(EXPLAIN_ADMISSIONS).optional(),
  boosts: z.array(z.enum(EXPLAIN_BOOSTS)).readonly().optional(),
  reordered_by_date: z.string().optional(),
  computed_table: z.literal(true).optional(),
}).strict()

export const ExplainSummarySchema = z.object({
  terms: z.array(z.string()),
  candidates: z.array(z.object({ branch: z.enum(EXPLAIN_BRANCHES), count: z.number().int().nonnegative() }).strict()),
  fused_count: z.number().int().nonnegative(),
  rerank: z.object({ applied: z.boolean(), pool: z.number().int().nonnegative(), below_floor: z.number().int().nonnegative() }).strict(),
  clauses: z.array(z.string()).optional(),
  /**
   * The planning step (`recall/context-router/planner-run.ts`). Present only for context and answer on tiers that use a
   * model, when planning is enabled.
   */
  plan: z.object({
    status: z.enum(["planned", "cached", "fallback", "skipped"]),
    reason: z.string().optional(),
    latency_ms: z.number().int().nonnegative(),
    task_kind: z.enum(TASK_KINDS).optional(),
    needs: z.array(z.object({ query: z.string(), sources: z.array(z.enum(CONTEXT_SOURCES)), implicit: z.boolean() }).strict()).optional(),
    time_window: z.boolean().optional(),
    aggregate: z.boolean().optional(),
    current: z.boolean().optional(),
    named_files: z.number().int().nonnegative().optional(),
    coverage: z.object({ gaps: z.number().int().nonnegative(), filled: z.number().int().nonnegative(), skipped: z.string().optional() }).strict().optional(),
  }).strict().optional(),
}).strict()

const AnswerExplainSchema = ExplainSummarySchema.extend({
  /** Citations of each answer sentence (a trailing `[cN]` belongs to its sentence). Empty on abstain. */
  sentences: z.array(z.object({ text: z.string(), citation_ids: z.array(z.string()) }).strict()),
}).strict()

/** The date stated in the passage itself (`recall/passage-dates.ts`), as `YYYY-MM-DD`, and where it was read from. */
const StatedDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)
export const STATED_DATE_SOURCES = ["text", "heading", "document"] as const
const Weight = z.number().min(0).max(1).optional()

export const MAX_SEARCH_LIMIT = 50
export const DEFAULT_SEARCH_LIMIT = 20

/**
 * Caller retrieval knobs (`recall/retrieval-profiles.ts`), same name and meaning on all three requests, all optional.
 * `profile` names a retrieval profile declared by the deployment; `rerank: false` skips the rerank; `min_score` is the
 * minimum rerank score (0 to 1, replacing the default floor); `max_per_entry` caps hits per entry.
 */
const RetrievalKnobFields = {
  profile: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u, "profile is 1 to 64 of a-z, 0-9, '-', '_', starting with a letter").optional(),
  rerank: z.boolean().optional(),
  min_score: z.number().min(0).max(1).optional(),
  max_per_entry: z.number().int().min(1).max(MAX_PER_ENTRY).optional(),
}

/** What `output` on search returns: matching passages, or the memory statements distilled from them. */
export const SEARCH_OUTPUTS = ["passages", "memories"] as const

/**
 * Fields selectable by `fields` in search: the optional hit fields. The seven required ones (`entry_id`, `version_id`,
 * `title`, `text`, `score`, `citation_id`, `source_type`) are always present.
 */
export const SEARCH_HIT_OPTIONAL_FIELDS = [
  "space_id", "path", "url", "occurred_at", "modified_at", "stated_date", "stated_date_from", "freshness", "memory",
] as const
export type SearchHitOptionalField = (typeof SEARCH_HIT_OPTIONAL_FIELDS)[number]

const WeightsSchema = z.object({
  memory: Weight, agent_profile: Weight, skills: Weight, files: Weight, changes: Weight, knowledge: Weight,
}).strict().refine(
  (weights) => CONTEXT_SOURCES.some((source) => weights[source] !== 0),
  { message: "weights must leave at least one source on" },
)

export const DeveloperContextRequestSchema = z.object({
  task: cloudInputString(1_000, "trim", "nonempty"),
  space_ids: SpaceIds.optional(),
  purpose: z.enum(CONTEXT_PURPOSES).optional(),
  weights: WeightsSchema.optional(),
  tier: z.enum(CONTEXT_TIERS).optional(),
  budget_tokens: z.number().int().min(500).max(16_000).optional(),
  have_memory_etag: z.string().min(1).max(128).optional(),
  filter: DeveloperRetrievalFilterSchema.optional(),
  /**
   * How the pack is laid out and what the budget measures.
   * - `compact`: the response adds `rendered`, the pack as prompt text in the most economical form
   *   (`recall/context-router/compact-render.ts`); `budget_tokens` and `tokens_used` measure this text instead of the
   *   JSON response, and the budget defaults to 2,500.
   * - `text`: the response adds `rendered` in the longer layout (`developer-context-render.ts`); the budget measures
   *   the JSON response and defaults to 4,000.
   * - `json`: no `rendered`; the budget measures the JSON response and defaults to 4,000. This was the behavior without
   *   `render` before 2026-11-25.
   *
   * Omitted: the deployment's default (`MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER`), `compact` unless set to `json`.
   */
  render: z.enum(["text", "compact", "json"]).optional(),
  /**
   * `graded`: the first items carry their excerpt and the rest are pointers (one sentence plus path or entry id and
   * version). `full`: every item carries its excerpt. `card`: as `graded`, but an item below the cutoff whose Entry has
   * a summary is a card (summary and outline headings). Defaults to `graded` with `render: "compact"`, else `full`.
   */
  detail: z.enum(CONTEXT_DETAILS).optional(),
  ...RetrievalKnobFields,
  ...RetrievalClockFields,
  ...ExplainFlag,
}).strict()
export type DeveloperContextRequest = z.infer<typeof DeveloperContextRequestSchema>

const CitationId = z.string().regex(/^c[1-9][0-9]*$/u)
const SELECTED_BY = new RegExp(`^(?:${SELECTION_REASONS.join("|")})(?::[1-9][0-9]?)?$`, "u")

/** Same number as the CHECK on `context_pack_feedback`. */
export const MAX_FEEDBACK_CITATIONS = 256

export const DeveloperContextFeedbackRequestSchema = z.object({
  used_citation_ids: z.array(CitationId).min(1).max(MAX_FEEDBACK_CITATIONS),
}).strict()

/**
 * The confirmed distilled memory behind a hit. Present only when the evidence read path is enabled; `id` is the same as
 * in `/v2/memories/{id}`.
 */
const RoutedMemorySchema = z.object({
  id: z.string(),
  kind: z.string(),
  text: z.string(),
  valid_from: z.string().optional(),
  valid_to: z.string().optional(),
  replaced_by: z.object({ id: z.string(), text: z.string() }).strict().optional(),
  /** Context items with `selected_by: "knowledge"` only: files and independent sources stating this statement. */
  sources: z.object({ files: z.number().int().min(1), independent: z.number().int().min(1) }).strict().optional(),
}).strict()

const RoutedItemSchema = z.object({
  entry_id: Id,
  version_id: Id,
  space_id: Id.optional(),
  title: z.string(),
  text: z.string(),
  citation_id: CitationId,
  source: z.enum(CONTEXT_SOURCES),
  path: z.string().optional(),
  url: z.string().optional(),
  occurred_at: z.string().optional(),
  modified_at: z.string().optional(),
  stated_date: StatedDate.optional(),
  stated_date_from: z.enum(STATED_DATE_SOURCES).optional(),
  is_current_version: z.literal(false).optional(),
  flags: z.array(RoutedContextFlagSchema).min(1).optional(),
  freshness: z.literal("pending_index").optional(),
  memory_kind: z.string().optional(),
  change: z.object({ op: z.string(), at: z.string() }).strict().optional(),
  memory: RoutedMemorySchema.optional(),
  /**
   * `full`: `text` is the excerpt; `pointer`: one sentence, read the rest by `path`, `url` or `entry_id`; `card`: the
   * Entry's summary and outline headings (only with `detail: "card"`).
   */
  detail: z.enum(["full", "pointer", "card"]),
  /** Why the item is here: one of `SELECTION_REASONS`, with the need or clause number after a colon. */
  selected_by: z.string().regex(SELECTED_BY),
  /** Current-state tasks: citation id of a newer item on the same topic. */
  newer_source: CitationId.optional(),
  explain: HitExplainSchema.optional(),
}).strict()

const ContextRouteSchema = z.object({
  purpose: z.enum(CONTEXT_PURPOSES),
  tier: z.enum(CONTEXT_TIERS),
  rules_fired: z.array(z.string()),
  sources: z.array(z.object({
    source: z.enum(CONTEXT_SOURCES),
    budget: z.number().int().nonnegative(),
    used: z.number().int().nonnegative(),
    picked: z.number().int().nonnegative(),
    omitted: z.number().int().nonnegative(),
    why: z.string(),
  }).strict()),
  unused_tokens: z.number().int().nonnegative(),
}).strict()

/**
 * Entries in scope are still being processed and may be missing from this result (`readPendingProcessing` in
 * `processing-progress.ts`). Present only when there are some. Separate from `partial`, which means retrieval itself
 * was degraded.
 */
export const PendingProcessingSchema = z.object({ entries: z.number().int().positive() }).strict()

/**
 * What the request cost, on deployments that sell prepaid tokens and only for accounts on them (`developer-api/billing/
 * request-usage.ts`): absent otherwise, so the response is unchanged. `tokens_reserved` is held for model calls that settle
 * moments after the response; the ledger has their final figure under the request id.
 */
export const RequestUsageSchema = z.object({
  tokens_charged: z.number().int().nonnegative(),
  tokens_reserved: z.number().int().nonnegative(),
  tokens_remaining: z.number().int().nonnegative().optional(),
}).strict()

export const DeveloperContextResponseSchema = z.object({
  pack_id: Id,
  memory_view_etag: z.string().optional(),
  memory_view: z.object({ sections: z.array(MemoryContextSectionSchema) }).strict().optional(),
  /**
   * The caller's memories that apply to this task and are not in `memory_view`, strongest first: sensitive ones only on
   * a stronger match and never when the result goes to someone else, no account memory for a delegated caller.
   * Depends on the task, unlike the view.
   */
  memory_for_task: z.object({ sections: z.array(MemoryContextSectionSchema) }).strict().optional(),
  items: z.array(RoutedItemSchema),
  route: ContextRouteSchema,
  tokens_used: z.number().int().nonnegative(),
  budget_tokens: z.number().int().min(500).max(16_000),
  tokenizer: z.literal(CONTEXT_TOKENIZER),
  omitted: z.object({ count: z.number().int().nonnegative(), max_score: z.number().nullable() }).strict(),
  scope_used: z.object({ space_ids: z.array(Id) }).strict(),
  partial: z.boolean(),
  pending_processing: PendingProcessingSchema.optional(),
  /** Present only when the request gave `as_of`. */
  as_of: RetrievalAsOfSchema.optional(),
  /**
   * Absent only with `render: "json"`. `tokens` measures this text; with `compact` it equals `tokens_used`, with `text`
   * it is not included in `tokens_used`.
   */
  rendered: z.object({ text: z.string(), tokens: z.number().int().nonnegative() }).strict().optional(),
  explain: ExplainSummarySchema.optional(),
  usage: RequestUsageSchema.optional(),
}).strict()
export type DeveloperContextResponse = z.infer<typeof DeveloperContextResponseSchema>

export const DeveloperSearchRequestSchema = z.object({
  query: cloudInputString(1_000, "trim", "nonempty"),
  space_ids: SpaceIds.optional(),
  path: z.string().min(1).max(8_192).optional(),
  include: z.array(z.literal("memory")).min(1).max(1).optional(),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
  filter: DeveloperRetrievalFilterSchema.optional(),
  /**
   * Same meaning as `tier` of context: `fast` is lexical only with no model call, `standard` is the default behavior,
   * `deep` doubles the candidate and rerank pools.
   */
  tier: z.enum(CONTEXT_TIERS).optional(),
  /** Hits carry only these optional fields (the seven required ones are always present). Omitted means all. */
  fields: z.array(z.enum(SEARCH_HIT_OPTIONAL_FIELDS)).max(SEARCH_HIT_OPTIONAL_FIELDS.length)
    .refine((fields) => new Set(fields).size === fields.length, "fields lists each field once").optional(),
  /** What the response lists: the passages found (default), or only the memory statements they stand for. */
  output: z.enum(SEARCH_OUTPUTS).optional(),
  ...RetrievalKnobFields,
  ...RetrievalClockFields,
  ...ExplainFlag,
}).strict().refine(
  (input) => input.output !== "memories" || (input.fields === undefined && input.max_per_entry === undefined),
  { message: "fields and max_per_entry shape passages; they cannot be combined with output: \"memories\"", path: ["output"] },
)
export type DeveloperSearchRequest = z.infer<typeof DeveloperSearchRequestSchema>

export const DeveloperSearchHitSchema = z.object({
  entry_id: Id,
  version_id: Id,
  space_id: Id.optional(),
  title: z.string(),
  text: z.string(),
  score: z.number(),
  citation_id: CitationId,
  source_type: z.string(),
  path: z.string().optional(),
  url: z.string().optional(),
  occurred_at: z.string().optional(),
  modified_at: z.string().optional(),
  stated_date: StatedDate.optional(),
  stated_date_from: z.enum(STATED_DATE_SOURCES).optional(),
  freshness: z.literal("pending_index").optional(),
  memory: RoutedMemorySchema.optional(),
  explain: HitExplainSchema.optional(),
}).strict()
export type DeveloperSearchHit = z.infer<typeof DeveloperSearchHitSchema>

export const DeveloperSearchResponseSchema = z.object({
  data: z.array(DeveloperSearchHitSchema),
  /** Only with `output: "memories"`, where `data` is empty. */
  memories: z.array(SearchMemorySchema).optional(),
  trace_id: Id,
  partial: z.boolean(),
  explain: ExplainSummarySchema.optional(),
  usage: RequestUsageSchema.optional(),
  pending_processing: PendingProcessingSchema.optional(),
  /** Present only when the request gave `as_of`. */
  as_of: RetrievalAsOfSchema.optional(),
}).strict()

/**
 * Same routing parameters as `context`, plus question, history and output language. Turn count and turn length are
 * tighter than in `/v1`.
 */
export const MAX_ANSWER_HISTORY_TURNS = 10
const MAX_ANSWER_TURN_CHARS = 4_000

export const DeveloperAnswerRequestSchema = z.object({
  question: cloudInputString(4_000, "trim", "nonempty"),
  space_ids: SpaceIds.optional(),
  purpose: z.enum(CONTEXT_PURPOSES).optional(),
  weights: WeightsSchema.optional(),
  tier: z.enum(CONTEXT_TIERS).optional(),
  budget_tokens: z.number().int().min(500).max(16_000).optional(),
  history: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: cloudInputString(MAX_ANSWER_TURN_CHARS, "trim", "nonempty"),
  }).strict()).max(MAX_ANSWER_HISTORY_TURNS).optional(),
  output_language: z.string().max(OUTPUT_LANGUAGE_TAG_MAX_CHARS)
    .regex(OUTPUT_LANGUAGE_TAG, { message: "output_language must be a BCP 47 language tag such as en or zh-CN" }).optional(),
  filter: DeveloperRetrievalFilterSchema.optional(),
  /** `evidence`: the response adds `evidence`, every entry the model read (without text). */
  include: z.array(z.literal("evidence")).min(1).max(1).optional(),
  /**
   * `true`: the response is `text/event-stream` (`delta` / `final` / `error`). Omitted or `false` gives a single JSON
   * response.
   */
  stream: z.boolean().optional(),
  ...RetrievalKnobFields,
  ...RetrievalClockFields,
  ...ExplainFlag,
}).strict()
export type DeveloperAnswerRequest = z.infer<typeof DeveloperAnswerRequestSchema>

/**
 * `deadline_exceeded`: the answer deadline (`MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS`, default 20 s) passed before the
 * model finished; `partial` is true and the evidence the model read is listed (`evidence`), so the caller can answer
 * from it or retry with `stream: true`.
 */
export const ANSWER_ABSTAIN_REASONS = ["no_evidence", "model_abstained", "insufficient_evidence", "deadline_exceeded"] as const

const AnswerCitationSchema = z.object({
  citation_id: CitationId,
  entry_id: Id,
  version_id: Id,
  space_id: Id.optional(),
  path: z.string().optional(),
  url: z.string().optional(),
  occurred_at: z.string().optional(),
  modified_at: z.string().optional(),
  stated_date: StatedDate.optional(),
  stated_date_from: z.enum(STATED_DATE_SOURCES).optional(),
  title: z.string(),
  source: z.enum(CONTEXT_SOURCES),
  text: z.string(),
  explain: HitExplainSchema.optional(),
}).strict()

/** One piece of evidence the model read, without text. Cited ones have their text in `citations`. */
const AnswerEvidenceSchema = AnswerCitationSchema.omit({ text: true })
export type DeveloperAnswerEvidence = z.infer<typeof AnswerEvidenceSchema>
export type DeveloperAnswerCitation = z.infer<typeof AnswerCitationSchema>

export const DeveloperAnswerResponseSchema = z.object({
  status: z.enum(["answered", "abstained"]),
  answer: z.string(),
  reason: z.enum(ANSWER_ABSTAIN_REASONS).optional(),
  citations: z.array(AnswerCitationSchema),
  evidence: z.array(AnswerEvidenceSchema).optional(),
  evidence_count: z.number().int().nonnegative(),
  pack_id: Id,
  partial: z.boolean(),
  pending_processing: PendingProcessingSchema.optional(),
  /** Present only when the request gave `as_of`. */
  as_of: RetrievalAsOfSchema.optional(),
  route: ContextRouteSchema,
  explain: AnswerExplainSchema.optional(),
  usage: RequestUsageSchema.optional(),
}).strict()
export type DeveloperAnswerResponse = z.infer<typeof DeveloperAnswerResponseSchema>
