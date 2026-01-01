import { z } from "zod"
import { cloudInputString } from "./requests/cloud-input-string.js"

import type { EvidenceLedger, UndeterminedReason } from "./recall/evidence-ledger.js"

// Zod mirror of schema/*.tsp in the mirabase repo. The playground facade
// forwards /v1/* verbatim, so field names here are the public contract.

// The processing outcome has three mutually exclusive, exhaustive states: `published` (ready), `no_recallable_content`
// (finished normally with nothing to retrieve, such as an image without text; a rerun changes nothing) and `failed` (a
// fault).
export const EntryStatusSchema = z.enum([
  "accepted",
  "processing",
  "indexed",
  "published",
  "no_recallable_content",
  "failed",
  "deleted",
])
export type EntryStatus = z.infer<typeof EntryStatusSchema>

export const DeletionStatusSchema = z.enum([
  "tombstoned",
  "cleanup_pending",
  "cleanup_running",
  "cleanup_completed",
  "cleanup_failed",
])
export type DeletionStatus = z.infer<typeof DeletionStatusSchema>

// Limit in characters (zod counts UTF-16 code units, not bytes). Without it one paste of tens of MB yields tens of
// thousands of chunks, hundreds of embedding requests and one huge transaction in a single job.
export const CONTENT_MAX_CHARS = 2_000_000

export const EntryInputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("content"), content: z.string().min(1).max(CONTENT_MAX_CHARS) }).strict(),
  // `html`: the full rendered DOM from the clipper, same limit; above it the client falls back to the bare URL.
  z.object({
    kind: z.literal("url"),
    url: z.string().url(),
    html: z.string().max(CONTENT_MAX_CHARS).optional(),
    cover_blob_ref: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
    // Text extracted by the client: used when the server cannot parse the html or finds no text. Not part of the
    // snapshot.
    fallback_text: z.string().min(1).max(CONTENT_MAX_CHARS).optional(),
  }).strict(),
  z.object({ kind: z.literal("file"), file_id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("record"), fields: z.record(z.string(), z.string()) }).strict(),
  z
    .object({
      kind: z.literal("event"),
      name: z.string().min(1),
      payload: z.record(z.string(), z.string()),
    })
    .strict(),
])
export type EntryInput = z.infer<typeof EntryInputSchema>

export const EntrySourceSchema = z
  .object({
    source_type: z.string().min(1),
    // null is an explicit move back to the default/personal space; omission
    // means "leave the current collection unchanged" on PATCH.
    collection_id: z.string().nullable().optional(),
    external_id: z.string().optional(),
    occurred_at: z.string().optional(),
    canonical_url: z.string().url().optional(),
    // Optional claimed tier. The engine never derives authority from this
    // field; it must match the server-issued write intent.
    tier: z.enum(["knowledge", "memory", "footprint"]).optional(),
  })
  .strict()
export type EntrySource = z.infer<typeof EntrySourceSchema>

// Placeholder type for deprecated fields. The key is kept only because optional request fields are never removed from
// the frozen surface; the content is ignored (not validated, not stored). Removing the key would make a strict request
// schema answer 422 to old clients that still send it.
const DeprecatedIgnoredSchema = z.unknown()

// Only `dedupe` is read (by entry-create.ts). `.loose()` keeps accepting and ignoring the unread keys `priority`,
// `snapshot` and `indexing_hint` that old clients still send.
export const EntryOptionsSchema = z
  .object({
    dedupe: z.boolean().optional(),
  })
  .loose()
export type EntryOptions = z.infer<typeof EntryOptionsSchema>

export const CreateEntryRequestSchema = z
  .object({
    input: EntryInputSchema,
    source: EntrySourceSchema.optional(),
    policy: DeprecatedIgnoredSchema.optional(),
    options: EntryOptionsSchema.optional(),
    idempotency_key: z.string().min(1).optional(),
  })
  .strict()
export type CreateEntryRequest = z.infer<typeof CreateEntryRequestSchema>

const UpdateEntrySharedShape = {
  source: EntrySourceSchema.optional(),
  policy: DeprecatedIgnoredSchema.optional(),
  options: EntryOptionsSchema.optional(),
} as const

const ContentUpdateShape = {
  ...UpdateEntrySharedShape,
  input: EntryInputSchema,
  base_version_id: z.string().min(1),
} as const

export const UpdateEntryRequestSchema = z.union([
  z.object({ ...ContentUpdateShape, operation: z.literal("replace") }).strict(),
  z.object({ ...ContentUpdateShape, operation: z.literal("correct"), reason: z.string().min(1) }).strict(),
  z
    .object({
      ...UpdateEntrySharedShape,
      input: z.undefined().optional(),
      operation: z.undefined().optional(),
      base_version_id: z.undefined().optional(),
      reason: z.undefined().optional(),
    })
    .strict(),
])
export type UpdateEntryRequest = z.infer<typeof UpdateEntryRequestSchema>

// For the optional fields below, present means the stated condition holds and absent means it does not.
export type EntryReceipt = {
  /**
   * Whether the write produced a new version that is not held. May be absent on read receipts and on durable receipts
   * stored before the field existed. A replay keeps the first value.
   */
  readonly version_created?: boolean
  readonly checkbox_only?: boolean
  readonly needs_confirmation?: boolean
  readonly deduplicated_into?: import("./entries/write-deduplication.js").DeduplicatedInto
  readonly proposal?: { readonly proposal_id: string; readonly base_version_id: string; readonly proposed_version_id: string }
  readonly entry_id: string
  readonly version_id: string
  readonly status: EntryStatus
  readonly effective: boolean
  readonly trace_id: string
  // Only when the entry has a current version (after publish). Absent on a create receipt.
  readonly current_version_id?: string
  // Always present on a create through the durable write path (version and entry are stored in one transaction) and on
  // the footprint branch.
  readonly latest_version_id?: string
  // Only when the version row for `latest_version_id` is found; "accepted" on a create receipt.
  readonly latest_version_status?: EntryStatus
  // Only when the entry has a tombstone status (delete receipt). An idempotency_key that matches a tombstoned entry
  // does not replay the tombstone: the key is detached and the request is handled as a new write (entry-create.ts).
  readonly deletion_status?: DeletionStatus
  // Only on write-path receipts where `dedupe` is not disabled and `input_hash` matches a live entry. Not set for an
  // idempotency_key match or on the footprint branch.
  readonly deduped?: boolean
  // Only on the direct receipt of `deleteEntry`: whether the delete left a tombstone (`delete`, recoverable within the
  // retention window) or removed the data physically (`purge`, skips the retention window and removes the original).
  readonly mode?: "delete" | "purge"
}

export const RecallModeSchema = z.enum(["retrieve", "answer"])
export type RecallMode = z.infer<typeof RecallModeSchema>

export const TierSchema = z.enum(["knowledge", "memory", "footprint"])
export type Tier = z.infer<typeof TierSchema>

// Time window. Only `from` and `to` are read; the values stay plain strings and are parsed by recall.
const timeRangeFields = {
  from: z.string().optional(),
  to: z.string().optional(),
}
// The legacy /v1/recalls stays loose (it used to accept any key and must not start answering 422); the split endpoints
// are strict.
const LegacyTimeRangeSchema = z.object(timeRangeFields).loose()
export const TimeRangeSchema = z.object(timeRangeFields).strict()
export const EntryScopeIdsSchema = z.array(cloudInputString(256, "trim", "nonempty")).min(1).max(500)
  .transform(ids => [...new Set(ids)])

export const RecallScopeSchema = z
  .object({
    collection_ids: z.array(z.string()).optional(),
    entry_ids: EntryScopeIdsSchema.optional(),
    // Semantic type assigned by the organizer (`event_tags.collection`), such as "websites" or "notes".
    collections: z.array(z.string()).optional(),
    // Topic tags assigned by the organizer (`event_tags.topics`, a JSONB array); any match counts.
    topics: z.array(z.string()).optional(),
    source_type: z.string().optional(),
    time_range: LegacyTimeRangeSchema.optional(),
    tenant: z.string().optional(),
    // Which tiers to search. Absent → knowledge only (memory stays private to
    // the agent that must ask for it explicitly).
    tiers: z.array(TierSchema).optional(),
    client_id: z.string().trim().min(1).optional(),
    session_id: z.string().trim().min(1).optional(),
  })
  .loose()
export type RecallScope = z.infer<typeof RecallScopeSchema>

export const RecallProfileSchema = z.enum(["knowledge", "memory", "experience"])
export type RecallProfile = z.infer<typeof RecallProfileSchema>

// Only `profile` (recall-plan.ts), `reference_time` and `top_k` (recall.ts) are read. `.loose()` keeps accepting unread
// keys from old clients; the split endpoints reuse the same fields but are strict.
const retrievalFields = {
  profile: RecallProfileSchema.optional(),
  reference_time: z.string().datetime({ offset: true }).optional(),
  top_k: z.number().int().min(1).max(50).optional(),
}

export const RecallRetrievalSchema = z.object(retrievalFields).loose()
export const RetrievalOptionsSchema = z.object(retrievalFields).strict()

// The only live switch is `evidence_ledger`. Loose so that old senders of unread keys keep working; streaming is a
// separate route, not a switch here.
export const RecallOutputSchema = z
  .object({
    // The evidence ledger is returned only on explicit opt-in, so the response for callers that do not ask for it is
    // unchanged.
    evidence_ledger: z.boolean().optional(),
  })
  .loose()

export const StructuredInputSchema = z
  .object({
    query: z.string().optional(),
  })
  .loose()

// Prior conversation turns for multi-turn follow-ups. The client sends the completed turns before the current question;
// recall uses them to resolve references ("它/那个/继续") in both retrieval and answer generation.
export const RecallHistoryTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string(),
  })
  .loose()
export type RecallHistoryTurn = z.infer<typeof RecallHistoryTurnSchema>

// Ephemeral context: text sent with the question, used for this one answer and never stored. It creates no capture,
// entry, chunk or vector and is written to no table, not even recall_traces.
//
// Threat model: the text comes from an arbitrary web page and is untrusted input that may carry injected instructions.
// Three defenses must all hold:
// 1) It never takes part in retrieval. The query, time hints and scope come only from the user's question (recall.ts).
// 2) In the prompt it is wrapped in a one-time random fence and declared to be data, separate from the question and
// from the numbered evidence (`buildUntrustedPageSection` in adapters/llm.ts).
// 3) It produces no citations (see EphemeralContextSchema).
//
// Limit in characters. Longer text is truncated, not rejected with 422, and the response reports the truncation.
export const EPHEMERAL_CONTEXT_MAX_CHARS = 20_000

/**
 * Limit for the page title. The title is equally untrusted and goes inside the fence; without a limit a long title
 * would bypass the page budget. Truncated, not rejected; the truncation receipt covers only the text.
 */
export const EPHEMERAL_CONTEXT_TITLE_MAX_CHARS = 1_000

export const EphemeralContextSchema = z
  .object({
    text: z.string().min(1),
    // Page title, so the model can name the current page in the answer. Untrusted, fenced like the text.
    title: z.string().optional(),
    // No `url` field on purpose: nothing is stored, so there is no provenance to record, and a url would invite forged
    // citations.
  })
  .strict()
export type EphemeralContext = z.infer<typeof EphemeralContextSchema>

// Ephemeral context produces no citations. It has no entry_id, and a placeholder id in the citation envelope would be a
// dead link for consumers that open the entry. The model refers to it in the answer text as the current page (see
// llm.ts).
export type EphemeralContextTruncation = {
  readonly original_chars: number
  readonly used_chars: number
}

export const CreateRecallRequestSchema = z
  .object({
    input: z.union([z.string().min(1), StructuredInputSchema]),
    mode: RecallModeSchema.default("answer"),
    scope: RecallScopeSchema.optional(),
    retrieval: RecallRetrievalSchema.optional(),
    output: RecallOutputSchema.optional(),
    policy: DeprecatedIgnoredSchema.optional(),
    history: z.array(RecallHistoryTurnSchema).optional(),
    // Used only when mode=answer. Retrieval ignores it by design (threat model, point 1).
    ephemeral_context: EphemeralContextSchema.optional(),
  })
  .strict()
export type CreateRecallRequest = z.infer<typeof CreateRecallRequestSchema>

// Proactive surfacing: given a working context (draft, note, conversation
// turn), return memories worth showing without an explicit question.
export const CreateSurfaceRequestSchema = z
  .object({
    context: z.string().min(1),
    top_k: z.number().int().min(1).max(20).optional(),
    exclude_entry_ids: z.array(z.string()).optional(),
    scope: RecallScopeSchema.optional(),
  })
  .strict()
export type CreateSurfaceRequest = z.infer<typeof CreateSurfaceRequestSchema>

export type SurfaceResult = {
  readonly entry_id: string
  readonly version: string
  readonly source_id: string
  readonly title: string
  readonly score: number
  readonly excerpt: string
  readonly created_at: string
  readonly tier: "knowledge" | "memory"
}

export type SurfacePayload = {
  readonly results: readonly SurfaceResult[]
  readonly trace_id: string
}

export type FactProjectionMatch = {
  readonly kind: "fact"
  readonly fact_id: string
  /**
   * A historical projection is bound to the immutable claim and its own source; it must not borrow the text of the
   * fact's newer version.
   */
  readonly claim_id?: string
  readonly statement: string
  readonly valid_from?: string
  readonly source_quote?: string
}

// Episode narrative of a chat source, attached to a hit as navigation context. Forms a discriminated union with the
// fact variant (by `kind`). An episode is not evidence: citations and evidence still come from the entry's source
// excerpt.
export type EpisodeProjectionMatch = {
  readonly kind: "episode"
  readonly episode_id: string
  readonly narrative: string
}

export type RecallProjection = FactProjectionMatch | EpisodeProjectionMatch

export type RecallResult = {
  readonly entry_id: string
  readonly version_id: string
  readonly chunk_id: string
  readonly version: string
  readonly source_id: string
  readonly source_type: string
  readonly title: string
  readonly score: number
  readonly snippet: string
  readonly excerpt: string
  readonly processing_status: "published"
  readonly tier: "knowledge" | "memory" | "footprint"
  readonly projection?: RecallProjection
  /** When the source says the event happened (entries.occurred_at), not when the record entered the system. */
  readonly event_time?: string
  /** When the system first recorded the source (entries.created_at). */
  readonly captured_at?: string
  /** Real-world validity interval of the fact, [valid_from, valid_to). An unknown end is omitted. */
  readonly valid_from?: string
  readonly valid_to?: string
  // Episode narrative of the hit's entry (session-level context). Not exclusive with `projection`. Present only when
  // the flag is on and the entry has an episode.
  readonly episode_context?: string
}

export type Citation = {
  readonly entry_id: string
  readonly version: string
  readonly source_id: string
  readonly title: string
  readonly anchor: string
  readonly tier: "knowledge" | "memory" | "footprint"
}

export type RecallPayload = {
  readonly mode: RecallMode
  readonly answer?: string
  readonly results: readonly RecallResult[]
  readonly citations: readonly Citation[]
  // Only in answer mode: the final evidence that entered the prompt (after `selectAnswerHits`). `results` holds all
  // final candidates; the two differ when the ledger disqualifies candidates.
  readonly answer_evidence?: readonly RecallResult[]
  readonly trace_id: string
  // Only when output.evidence_ledger=true (see RecallOutputSchema). If the ledger cannot be built the field is absent
  // as a whole; a partial verdict is never returned.
  readonly evidence_ledger?: EvidenceLedger
  // Only in answer mode when the answer states that it cannot be determined: the ledger was not built, or a conflict,
  // time or count could not be decided. When present, the answer is the fixed undetermined sentence plus a list of
  // records, not a model conclusion.
  readonly undetermined_reason?: UndeterminedReason
  // Present only when the ephemeral context was truncated, so the caller can tell the user that only the first N
  // characters were read.
  readonly ephemeral_context_truncated?: EphemeralContextTruncation
}

// Retrieval and answering differ in success semantics, failure handling, latency and cost, and attack surface, so they
// are two endpoints, POST /v1/recall and POST /v1/answer, not one with a `mode` parameter. The legacy POST /v1/recalls
// (with `mode`) is part of the frozen `/v1` compatibility surface and is kept as is. The new endpoints use strict
// schemas with explicit fields. Routes are in retrieval-routes.ts.

// Strict scope: same fields as RecallScopeSchema, but strict and with the strict time_range.
const recallScopeStrictFields = {
  collection_ids: z.array(z.string()).optional(),
  entry_ids: EntryScopeIdsSchema.optional(),
  collections: z.array(z.string()).optional(),
  topics: z.array(z.string()).optional(),
  source_type: z.string().optional(),
  time_range: TimeRangeSchema.optional(),
  tenant: z.string().optional(),
  tiers: z.array(TierSchema).optional(),
  client_id: z.string().trim().min(1).optional(),
  session_id: z.string().trim().min(1).optional(),
}
export const StrictRecallScopeSchema = z.object(recallScopeStrictFields).strict()

export const RecallRequestSchema = z
  .object({
    query: z.string().min(1),
    scope: StrictRecallScopeSchema.optional(),
    retrieval: RetrievalOptionsSchema.optional(),
  })
  .strict()
export type RecallRequest = z.infer<typeof RecallRequestSchema>

export const AnswerHistoryTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string(),
  })
  .strict()

export const AnswerRequestSchema = z
  .object({
    query: z.string().min(1),
    scope: StrictRecallScopeSchema.optional(),
    retrieval: RetrievalOptionsSchema.optional(),
    history: z.array(AnswerHistoryTurnSchema).optional(),
    ephemeral_context: EphemeralContextSchema.optional(),
    include_evidence_ledger: z.boolean().optional(),
  })
  .strict()
export type AnswerRequest = z.infer<typeof AnswerRequestSchema>

export type RecallResponse = {
  readonly results: readonly RecallResult[]
  readonly trace_id: string
}

// Abstaining is a first-class status decided by the engine, not something the caller infers from the answer string.
export type AnswerStatus = "answered" | "abstained"

export type AnswerResponse = {
  readonly status: AnswerStatus
  readonly answer: string
  readonly citations: readonly Citation[]
  // The final evidence that entered the prompt (after `selectAnswerHits`), not all candidates.
  readonly evidence: readonly RecallResult[]
  readonly trace_id: string
  // Only when include_evidence_ledger=true and the ledger was built. On a build failure the field is absent as a whole;
  // a partial verdict is never returned.
  readonly evidence_ledger?: EvidenceLedger
  // Only when the answer states that it cannot be determined. `status` is still `answered`: records were found but
  // could not be verified.
  readonly undetermined_reason?: UndeterminedReason
  readonly ephemeral_context_truncated?: EphemeralContextTruncation
}

// `space` is the only metadata key the engine reads (Space delete protection and Space membership). Other keys are
// tolerated, stored and echoed, never interpreted.
export const CollectionMetadataSchema = z
  .object({
    // `.nullish()`: `space: null` is a common serialization of "no Space" and must not be rejected with 422. A value of
    // the wrong type is treated as absent and not stored.
    space: z.string().nullish().catch(undefined),
  })
  .loose()
export type CollectionMetadata = z.infer<typeof CollectionMetadataSchema>

export const CreateCollectionRequestSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  metadata: CollectionMetadataSchema.optional(),
})

// This schema uses zod's default strip mode: unknown keys such as the removed `config` are dropped silently, without a
// 422.
export const CreateSourceRequestSchema = z.object({
  source_type: z.string().min(1),
  name: z.string().optional(),
})

// Body of POST /v1/source-profiles/distill. One call processes a bounded batch; repeat until `processed` is 0.
export const SourceProfileDistillRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict()
export type SourceProfileDistillRequest = z.infer<typeof SourceProfileDistillRequestSchema>

export const CreateConsolidationRunRequestSchema = z
  .object({
    // IANA time zone name that decides where a day starts and ends (default Asia/Shanghai). An invalid value is
    // rejected with 422 at the route, before the asynchronous run.
    timezone: z.string().min(1).optional(),
    // Correction appended to the distillation prompt. It is part of the cache fingerprint, so sending it recomputes the
    // affected days.
    correction: z.string().optional(),
  })
  .loose()

// Body of the compatibility delete (POST /v1/delete). `rawEventId` and `entryId` are two names for the same id; give
// one. If both are given, `rawEventId` wins.
//
// Do not change `.nullish().catch(null)`: clients commonly send one field and null for the other, and a bare
// `.optional()` would reject `{rawEventId: null, entryId: "e1"}` with 422. A value of the wrong type is treated as
// null.
export const EvoDeleteRequestSchema = z
  .object({
    target: z
      .object({
        rawEventId: z.string().nullish().catch(null),
        entryId: z.string().nullish().catch(null),
      })
      .loose()
      .optional(),
  })
  .loose()

export type MirabaseErrorBody = {
  readonly code: string
  readonly status: number
  readonly message: string
  readonly retryable: boolean
  readonly field?: string
  /**
   * The processing job the conflict refers to. Present only on a 409 that means a job is already running (currently
   * only `POST /v1/entries/{entry_id}/reprocess`).
   */
  readonly job_id?: string
  /** Only on a `/v2` 412: the entry's latest version now. Never present on `/v1`. */
  readonly current_version_id?: string
  readonly request_id: string
}

export function envelopeBody<T>(data: T, nextCursor: string | null = null): {
  data: T
  next_cursor: string | null
} {
  return { data, next_cursor: nextCursor }
}

export function errorBody(
  code: string,
  status: number,
  message: string,
  requestId: string,
  field?: string,
  retryable = status === 429 || status >= 500,
  jobId?: string,
  currentVersionId?: string,
): { error: MirabaseErrorBody } {
  return {
    error: {
      code,
      status,
      message,
      retryable,
      request_id: requestId,
      ...(field === undefined ? {} : { field }),
      ...(jobId === undefined ? {} : { job_id: jobId }),
      ...(currentVersionId === undefined ? {} : { current_version_id: currentVersionId }),
    },
  }
}

export * from "./processing-contracts.js"
export * from "./domain.js"
