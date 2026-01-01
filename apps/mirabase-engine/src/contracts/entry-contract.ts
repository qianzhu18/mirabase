import { DiarizationSchema } from "../recognition/diarization-contract.js"
import { GeneratedSourcesSchema } from "../entries/generated-sources.js"
import { PublicTableMetadataSchema } from "../tables/model.js"
import { z } from "zod"
import { EvidenceLocatorSchema } from "@mirabase/evidence"
import { ReadAnchorSchema, ReadWindowSchema } from "./read-anchor-contract.js"
import { NativeNoteMetadataSchema } from "../entries/native-note.js"
import { DeduplicatedIntoSchema, DuplicateResolutionSchema } from "../entries/write-receipt.js"

import { CONTENT_MAX_CHARS } from "../contract.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { snapshotHtmlInput } from "../adapters/styled-snapshot.js"
import {
  AcceptedStateSchema,
  ProcessingStageSchema,
  ProcessingStatusSchema,
  acceptedState,
  captureMedium,
  failedStage,
  processingStage,
  type AcceptedState,
  type CaptureMedium,
  type ProcessingStage,
  type ProcessingStatus,
} from "./job-contract.js"

/**
 * Wire contract of the cloud entry API. The source of truth is `schema/tsp-output/public/openapi.yaml` (Entry / Version
 * / VersionContent / EntryProcessing / *EntryRequest); this is its zod mirror, and a change to either must be mirrored
 * in the other.
 *
 * Do not reuse the evo shapes in `contract.ts`: the evo API takes an `input` discriminated union and returns a bare
 * receipt, while the cloud API takes flat title/content/source_type and returns an accepted receipt. The two coexist on
 * purpose.
 */

const IdSchema = cloudInputString(256, "trim", "nonempty")
const SourceTypeSchema = cloudInputString(128, "trim", "nonempty").refine(
  (value) => value !== "account_memory", "account_memory is reserved for the account memory plane",
)
const TitleSchema = cloudInputString(512, "trim", "nonempty")
const ContentSchema = cloudInputString(CONTENT_MAX_CHARS, "preserve", "nonempty")
const IdempotencyKeySchema = cloudInputString(512, "trim", "nonempty")
const ReasonSchema = cloudInputString(4_096, "trim", "nonempty")

/** EntryWriteRequestBase: fields shared by the four write operations. */
const WriteBase = {
  sources: GeneratedSourcesSchema.optional(),
  space_id: IdSchema,
  // Public v1 writes accept only the knowledge tier. Memory enters through memory-candidates and footprint is not
  // public, so `tier` has a single allowed value.
  tier: z.literal("knowledge"),
  source_type: SourceTypeSchema,
  title: TitleSchema,
  content: ContentSchema,
  idempotency_key: IdempotencyKeySchema,
} as const

const ExistingEntryRef = {
  entry_id: IdSchema,
  base_version_id: IdSchema,
} as const

/** Web source: url and html come as a pair (the route checks the pairing; the schema checks each shape). */
const SourceUrlSchema = cloudInputString(2_048, "trim", "nonempty")
const CapturedHtmlSchema = cloudInputString(CONTENT_MAX_CHARS, "preserve", "nonempty")

/**
 * An invalid snapshot is dropped before the identity check: objects and arrays never take part in the write, so the
 * content must not be rejected because one happens to contain keys such as tenant_id. Other fields are kept as is, and
 * the order of the existing authorization checks is unchanged.
 */
export function normalizeCreateEntrySnapshot(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || !("operation" in value) || value.operation !== "create" || !("snapshot_html" in value)) return value
  const { snapshot_html, ...request } = value
  const snapshot = snapshotHtmlInput(snapshot_html)
  return snapshot === undefined ? request : { ...request, snapshot_html: snapshot }
}

/**
 * The caller's own stable document id (a Notion page id, an email Message-ID, a stable bookmark hash…). Alone it is
 * only stored in `entries.external_id` for provenance; with `upsert_by` it becomes the match key for rewriting the same
 * source.
 */
const ExternalIdSchema = cloudInputString(2_048, "trim", "nonempty")

/**
 * Identity dimension for rewriting the same source. Only `external_id` is allowed: a URL is not a stable identity
 * (tracking parameters, anchors, session ids, site restructuring), so as an upsert key it would either miss the same
 * document or make two different documents overwrite each other.
 */
const UpsertBySchema = z.literal("external_id")

export const CreateEntryWriteRequestSchema = z.object({
  ...WriteBase,
  operation: z.literal("create"),
  memory_kind: z.enum(["preference", "decision", "progress"]).optional(),
  memory_scope: z.string().min(1).max(262).regex(/^(project|agent:.+)$/u).optional(),
  url: SourceUrlSchema.optional(),
  html: CapturedHtmlSchema.optional(),
  // The reading snapshot is independent of the content: an invalid or oversized value drops only the snapshot and does
  // not reject the write.
  snapshot_html: z.preprocess(snapshotHtmlInput, z.string().optional()),
  external_id: ExternalIdSchema.optional(),
  upsert_by: UpsertBySchema.optional(),
  duplicate_resolution: DuplicateResolutionSchema.optional(),
}).strict()

export const CreateEntryRequestSchema = z.discriminatedUnion("operation", [
  CreateEntryWriteRequestSchema,
  z.object({ ...WriteBase, ...ExistingEntryRef, operation: z.literal("append") }).strict(),
  z.object({ ...WriteBase, ...ExistingEntryRef, operation: z.literal("replace") }).strict(),
  z.object({ ...WriteBase, ...ExistingEntryRef, operation: z.literal("correct"), reason: ReasonSchema }).strict(),
])
export type CreateEntryRequest = Readonly<z.infer<typeof CreateEntryRequestSchema>>

/** PATCH: the entry is identified by the path, so neither space_id nor tier is accepted. */
const UpdateBase = {
  sources: GeneratedSourcesSchema.optional(),
  title: TitleSchema,
  content: ContentSchema,
  source_type: SourceTypeSchema,
  base_version_id: IdSchema,
  idempotency_key: IdempotencyKeySchema,
} as const

export const UpdateEntryRequestSchema = z.discriminatedUnion("operation", [
  z.object({ ...UpdateBase, operation: z.literal("replace") }).strict(),
  z.object({ ...UpdateBase, operation: z.literal("correct"), reason: ReasonSchema }).strict(),
])
export type UpdateEntryRequest = Readonly<z.infer<typeof UpdateEntryRequestSchema>>

/**
 * Two reprocess semantics. They are different state transitions, not aliases.
 *
 * - `retry_failed`: requeues the stage the latest version is stuck in and never creates a version. Only parse, index
 *   and publish mark a version as failed (see `applyTerminalFailure` in `jobs/transitions.ts`), so only they can be
 *   retried.
 * - `reprocess` (default): derives a new target version from the same original through `processing/reprocess.ts` (with
 *   its fingerprint cache). The source version must be published or no_recallable_content, which is the test for an
 *   intact original lineage.
 */
export const ReprocessEntryReasonSchema = z.enum(["retry_failed", "reprocess"])
export type ReprocessEntryReason = z.infer<typeof ReprocessEntryReasonSchema>

/** The body may be omitted entirely, which is equivalent to `{"reason":"reprocess"}`. */
export const ReprocessEntryRequestSchema = z.object({
  reason: ReprocessEntryReasonSchema.optional(),
}).strict()
export type ReprocessEntryRequest = Readonly<z.infer<typeof ReprocessEntryRequestSchema>>

/** Same shape as a write receipt: `version_id` is the version being advanced and `job_id` is the id to poll. */
export const ReprocessEntryReceiptSchema = z.object({
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  job_id: z.string().min(1),
  status: z.literal("accepted"),
}).strict()
export type ReprocessEntryReceipt = Readonly<z.infer<typeof ReprocessEntryReceiptSchema>>

/** Explicit governance command; ordinary content updates may never smuggle a Space move. */
export const MoveEntryRequestSchema = z.object({
  source_space_id: IdSchema,
  target_space_id: IdSchema,
  source_type: SourceTypeSchema.optional(),
}).strict()
export type MoveEntryRequest = Readonly<z.infer<typeof MoveEntryRequestSchema>>

export const MoveEntryReceiptSchema = z.object({
  entry_id: IdSchema,
  source_space_id: IdSchema,
  target_space_id: IdSchema,
  kind: z.enum(["moved", "unchanged"]),
}).strict()
export type MoveEntryReceipt = Readonly<z.infer<typeof MoveEntryReceiptSchema>>

export const EntryOperationSchema = z.enum(["create", "append", "replace", "correct", "revert"])
export type EntryOperation = z.infer<typeof EntryOperationSchema>

export const EntrySchema = z.object({
  memory_pinned: z.boolean().optional(),
  flags: z.object({ stale_sources: z.boolean() }).optional(),
  owner_actor: z.string().optional(),
  memory_kind: z.enum(["preference", "decision", "progress"]).optional(),
  memory_scope: z.string().optional(),
  agent_disconnected: z.boolean().optional(),
  entry_id: z.string().min(1),
  space_id: z.string().min(1),
  tier: z.literal("knowledge"),
  source_type: z.string().min(1),
  title: z.string(),
  canonical_url: z.string().nullable(),
  /**
   * The entry that superseded this one (near-duplicate detection in the relate stage, `entries.superseded_by`).
   * Non-null means this content was superseded by a later entry and retrieval no longer returns it. It is not deleted:
   * the text and highlights remain.
   */
  superseded_by: z.string().min(1).nullable(),
  current_version_id: z.string().min(1).nullable(),
  latest_version_id: z.string().min(1),
  processing_status: ProcessingStatusSchema,
  /**
   * Summary (`entries.summary`), generated by the `summarize` side stage after publish. Null means not generated yet or
   * no usable text.
   */
  summary: z.string().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
}).strict()
export type Entry = Readonly<z.infer<typeof EntrySchema>>

export const EntryProcessingSchema = z.object({
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  job_id: z.string().min(1),
  // The job of this version on the parse, index, publish chain. `job_id` is the latest job of the version, which after
  // publish is often a side stage such as a `job_sum_…` summary job; cancelling and polling must target the chain job.
  // `job_id` keeps its meaning for existing clients. Absent for versions without a chain job.
  pipeline_job_id: z.string().min(1).optional(),
  status: ProcessingStatusSchema,
  // Same axis and rule as for jobs: both outputs must give the same queueing state for one entry, so it is derived
  // through `acceptedState()`.
  accepted_state: AcceptedStateSchema.optional(),
  // Likewise derived through `processingStage()` / `failedStage()`, so both outputs give the same stage for one entry.
  processing_stage: ProcessingStageSchema.optional(),
  failed_stage: ProcessingStageSchema.optional(),
  updated_at: z.string().datetime(),
  error_code: z.string().min(1).optional(),
  error_message: z.string().min(1).optional(),
}).strict()
export type EntryProcessing = Readonly<z.infer<typeof EntryProcessingSchema>>

export const VersionSchema = z.object({
  sources: GeneratedSourcesSchema.optional(),
  flags: z.object({ stale_sources: z.boolean() }).optional(),
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  operation: EntryOperationSchema,
  source_type: z.string().min(1),
  title: z.string(),
  processing_status: ProcessingStatusSchema,
  created_at: z.string().datetime(),
  published_at: z.string().datetime().nullable(),
  actor_kind: z.enum(["user", "pi", "agent", "import", "system"]).optional(),
  actor_ref: z.string().optional(),
  message: z.string().refine(value => [...value].length <= 120).optional(),
  message_by: z.enum(["user", "pi"]).optional(),
  parent_version_ids: z.array(z.string()).optional(),
  checkpoint: z.boolean().optional(),
  content_sha256: z.string().optional(),
  original_sha256: z.string().optional(),
  restored_from: z.string().optional(),
  index_state: z.enum(["indexed", "held"]).optional(),
}).strict()
export type Version = Readonly<z.infer<typeof VersionSchema>>
export const VersionPageSchema = z.object({ data: z.array(VersionSchema), next_cursor: z.string().optional() }).strict()

/**
 * TypeSpec `VersionAudioSegment`: the UTF-8 byte range of one transcribed sentence in the text and its millisecond
 * range in the recording.
 */
export const VersionAudioSegmentSchema = z.object({
  id: z.string().min(1),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  start_ms: z.number().int().min(0),
  end_ms: z.number().int().min(0),
  speaker: z.string().min(1).optional(),
}).strict()

export const SubtitleMetadataSchema = z.object({ format: z.enum(["srt", "vtt"]), cue_count: z.number().int().nonnegative(), duration_ms: z.number().int().nonnegative() }).strict()

export const VersionContentSchema = z.object({
  versions: VersionPageSchema.optional(),
  content_window: ReadWindowSchema.optional(),
  locators: z.array(EvidenceLocatorSchema).optional(),
  next_anchor: ReadAnchorSchema.optional(),
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  media_type: z.enum(["text/plain", "text/markdown"]),
  content: z.string(),
  content_kind: z.enum(["text", "image", "pdf", "audio", "video", "email", "office", "ebook", "table", "subtitle", "xmind"]).optional(),
  table: PublicTableMetadataSchema.optional(),
  subtitle: SubtitleMetadataSchema.optional(),
  duration_ms: z.number().int().nonnegative().safe().optional(),
  description: z.string().optional(),
  no_recallable_reason: z.enum(["too_long", "no_audio_track"]).optional(),
  ebook: z.object({
    format: z.enum(["epub", "mobi", "azw3"]),
    title: z.string().optional(),
    authors: z.array(z.string()).optional(),
    language: z.string().optional(),
  }).strict().optional(),
  native_note: NativeNoteMetadataSchema.optional(),
  audio_segments: z.object({
    diarization: DiarizationSchema.optional(),
    version_id: z.string().min(1),
    segments: z.array(VersionAudioSegmentSchema),
  }).strict().optional(),
}).strict()
export type VersionContent = Readonly<z.infer<typeof VersionContentSchema>>
export type VersionAudioSegment = z.infer<typeof VersionAudioSegmentSchema>

export const RecognizedTextSchema = z.object({
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  recognized: z.boolean(),
  text: z.string(),
  pages: z.array(z.object({
    page: z.number().int().min(1).max(2147483647).nullable(),
    text: z.string(),
  }).strict()),
}).strict()
export type RecognizedText = Readonly<z.infer<typeof RecognizedTextSchema>>

/**
 * Write receipt. accepted only means durably received: the original content and the processing job are persisted. It
 * does not mean the content is retrievable; that requires the job to reach published, see `GET /v1/jobs/{job_id}` or
 * `GET /v1/entries/{id}/processing`.
 */
export const AcceptedEntryReceiptSchema = z.object({
  // Always emitted by current writes; optional only for receipts persisted before the field existed.
  version_created: z.boolean().optional(),
  checkbox_only: z.boolean().optional(),
  deduplicated_into: DeduplicatedIntoSchema.optional(),
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  job_id: z.string().min(1),
  status: z.literal("accepted"),
  /**
   * Whether this write landed on an existing entry (same-source rewrite).
   *
   * Absent: the write did not use `upsert_by`. `false`: it did, no entry with that identity existed, and a new one was
   * created. `true`: it did, and the write became a new version of the existing entry, whose id is `entry_id`.
   */
  upserted: z.boolean().optional(),
}).strict()
export type AcceptedEntryReceipt = Readonly<z.infer<typeof AcceptedEntryReceiptSchema>>

export const DeleteEntryReceiptSchema = z.object({
  entry_id: z.string().min(1),
  // The tombstone is an entry-level axis (`entries.deleted` + `entries.deletion_status`), orthogonal to the processing
  // axis of `versions.status`. The receipt only promises that the tombstone and cleanup job are persisted; read
  // physical cleanup progress from `GET /v1/jobs/{cleanup_job_id}`.
  deletion_status: z.literal("tombstoned"),
  cleanup_job_id: z.string().min(1),
}).strict()
export type DeleteEntryReceipt = Readonly<z.infer<typeof DeleteEntryReceiptSchema>>

/**
 * Removes the tombstone of a delete. `restored=false` signals an idempotent no-op (the entry was not tombstoned), not
 * an error. `reprocess_queued=true` means the cleanup job already removed derived data and the engine requeued
 * processing to rebuild it.
 */
export const RestoreEntryReceiptSchema = z.object({
  entry_id: z.string().min(1),
  restored: z.boolean(),
  reprocess_queued: z.boolean(),
}).strict()
export type RestoreEntryReceipt = Readonly<z.infer<typeof RestoreEntryReceiptSchema>>

/**
 * Maps `versions.status` to the externally observable status.
 *
 * `indexed` is internal (chunks and embeddings are stored but not published) and is reported as `processing`. A failed
 * edit version stays in history as `discarded`, and the entry's latest falls back to current. `deleted` is not on this
 * axis; callers apply the entry tombstone first.
 */
export function versionProcessingStatus(status: string | null): ProcessingStatus {
  switch (status) {
    case "accepted":
      return "accepted"
    case "processing":
    case "indexed":
      return "processing"
    case "published":
      return "published"
    case "no_recallable_content":
      return "no_recallable_content"
    case "failed":
      return "failed"
    case "discarded":
      return "discarded"
    default:
      // No version row means the entry was just accepted: report accepted and do not invent a final state.
      return "accepted"
  }
}

/** Reverse mapping: the external status of a list filter to the allowed set of `versions.status` values. */
export function versionStatusesFor(status: ProcessingStatus): readonly string[] {
  switch (status) {
    case "accepted":
      return ["accepted"]
    case "processing":
      return ["processing", "indexed"]
    case "published":
      return ["published"]
    case "no_recallable_content":
      return ["no_recallable_content"]
    case "failed":
      return ["failed"]
    case "discarded":
      return ["discarded"]
    case "deleted":
      // The tombstone axis is not in versions.status; callers use the e.deleted branch.
      return []
  }
}

export {
  AcceptedStateSchema,
  ProcessingStageSchema,
  ProcessingStatusSchema,
  acceptedState,
  captureMedium,
  failedStage,
  processingStage,
  type AcceptedState,
  type CaptureMedium,
  type ProcessingStage,
  type ProcessingStatus,
}

export const SubmittedProposalReceiptSchema = z.object({
  version_created: z.boolean().optional(),
  deduplicated_into: DeduplicatedIntoSchema.optional(),
  entry_id: z.string(), status: z.literal("proposal_submitted"), message: z.literal("已提交建议"),
  proposal_id: z.string(), base_version_id: z.string(), proposed_version_id: z.string(), upserted: z.boolean().optional(),
}).strict()
export const DuplicateConfirmationReceiptSchema = z.object({ status: z.literal("needs_confirmation"),
  version_created: z.boolean().optional(),
  entry_id: z.string(), version_id: z.string(), deduplicated_into: DeduplicatedIntoSchema }).strict()
export const EntryWriteReceiptSchema = z.discriminatedUnion("status", [AcceptedEntryReceiptSchema, SubmittedProposalReceiptSchema, DuplicateConfirmationReceiptSchema])
export type EntryWriteReceipt = z.infer<typeof EntryWriteReceiptSchema>
