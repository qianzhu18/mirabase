import { z } from "zod"

import { classifyFile } from "../adapters/parsers.js"

export const ProcessingStatusSchema = z.enum([
  "accepted",
  "processing",
  "published",
  "no_recallable_content",
  "failed",
  "discarded",
  "deleted",
])
export type ProcessingStatus = z.infer<typeof ProcessingStatusSchema>

/**
 * The two distinguishable sub-states of `accepted`.
 *
 * `accepted` covers two facts: the original and job are durably stored, and a job is actually waiting in the queue for
 * a worker. As one value, an orphan version that nobody advances looks identical to healthily queued content.
 *
 * - `queued`: the content is in the processing queue (`jobs.status = 'queued'`) and a worker will claim it.
 * - `received`: accepted, but its job is not in the queue. This covers the window after `retryEntry` or reprocess sets
 *   the version back to `accepted` before a new job takes over, and orphan versions left by a crash before enqueueing.
 *   It is not a failure (the original is safe), but it does not advance by itself.
 *
 * Do not add `queued` to `ProcessingStatus`: the frozen contract only promises that response shapes gain fields, not
 * that enum values widen. Older clients send an unknown `status` to their default branch, which may display queued
 * content as done. As an orthogonal field, older clients are unaffected: they still read `status` as `accepted`.
 */
export const AcceptedStateSchema = z.enum(["received", "queued"])
export type AcceptedState = z.infer<typeof AcceptedStateSchema>

/**
 * Derives the `accepted` sub-state from the external status and `jobs.status`. Returns `undefined` for any other status
 * (the field is absent), not a sentinel.
 *
 * The rule uses `jobs.status`, not `versions.status`: being queued is a fact of the job row that the version does not
 * record.
 *
 * Known imprecision: between a worker claiming the job and `stage-parse` moving the version from `accepted` to
 * `processing`, `/entries/{id}/processing` (whose `status` reads only the version) reports `accepted` + `received`. The
 * job output is unaffected: `running` is mapped to `processing` first and never reaches this axis.
 */
export function acceptedState(status: ProcessingStatus, jobStatus: string): AcceptedState | undefined {
  if (status !== "accepted") return undefined
  return jobStatus === "queued" ? "queued" : "received"
}

/**
 * One step of the content processing chain (the five intermediate stages).
 *
 * The values match `InboxProcessingStage` on the App side exactly (`parsing` / `ocr` / `asr` / `embedding` /
 * `indexing`), so clients decode the raw value directly.
 *
 * Like `AcceptedState`, this is an orthogonal axis, not a new `ProcessingStatus` value.
 */
export const ProcessingStageSchema = z.enum(["parsing", "ocr", "asr", "embedding", "indexing"])
export type ProcessingStage = z.infer<typeof ProcessingStageSchema>

/**
 * Medium of the original. The medium decides what parse does for this content: text extraction for PDF, OCR for images
 * and screenshots, ASR for audio.
 */
export type CaptureMedium = "image" | "audio" | "other"

/**
 * Derives the medium from a `captures` row. The medium is recorded only in `captures` (`kind` plus `meta.filename` /
 * `meta.mime`), not in `jobs` or `versions`.
 *
 * The defaults are identical to those in `ingest/stage-parse.ts` (`upload.bin` / `application/octet-stream`): the read
 * output must classify exactly as parse does, or the reported stage would differ from what the engine is doing.
 * Classification reuses `classifyFile`.
 */
export function captureMedium(
  kind: string | null,
  filename: string | null,
  mime: string | null,
): CaptureMedium {
  if (kind !== "file") return "other"
  switch (classifyFile(filename ?? "upload.bin", mime ?? "application/octet-stream")) {
    case "image":
      return "image"
    case "audio":
    case "video":
      return "audio"
    default:
      return "other"
  }
}

/**
 * Maps `jobs.stage` and medium to the step of the chain. Work outside the chain (`snapshot` / `relate` / `projection` /
 * `cleanup` / `purge`) returns `undefined`: it is not a content processing stage.
 *
 * The rule uses `jobs.stage`: `versions.status` says only `processing` for both parse and index.
 *
 * External stage names are offset by one from internal stage names:
 * - The internal `index` stage chunks, embeds and stores chunks and vectors; it is reported as `embedding`.
 * - The internal `publish` stage switches `current_version_id` and queues the retrieval projection, after which the
 *   content is searchable; it is reported as `indexing`.
 *
 * Known imprecisions:
 * 1. A scanned PDF actually goes through OCR (`parsePdf` recognizes page images when the text layer is empty), but that
 *    is unknown until the file is opened, so a pdf always reports `parsing`.
 * 2. Video and audio share the ASR stage: video checks duration and audio track, then transcribes the track; when too
 *    long or without a track it ends normally in the same stage, keeping only the original and metadata.
 * 3. There is no finer boundary between `embedding` and `indexing`: vectors are computed and stored in one transaction
 *    of the same `index` job.
 */
function chainStage(jobStage: string, medium: CaptureMedium): ProcessingStage | undefined {
  switch (jobStage) {
    case "parse":
      return medium === "image" ? "ocr" : medium === "audio" ? "asr" : "parsing"
    case "index":
      return "embedding"
    case "publish":
      return "indexing"
    default:
      return undefined
  }
}

/**
 * Derives the step in progress from the external status, `jobs.stage` and medium. Absent unless the status is
 * `processing`.
 */
export function processingStage(
  status: ProcessingStatus,
  jobStage: string,
  medium: CaptureMedium,
): ProcessingStage | undefined {
  if (status !== "processing") return undefined
  return chainStage(jobStage, medium)
}

/**
 * Derives the step where processing failed from the external status, `jobs.stage` and medium. Absent unless the status
 * is `failed`.
 *
 * Shares `chainStage` with `processingStage`, so the step in progress and the failed step use the same coordinates.
 *
 * The failed step is always one of three: in `applyTerminalFailure` (`jobs/transitions.ts`) only `parse`, `index` and
 * `publish` set `versions.status` to `failed` (`cleanup` / `purge` write `entries.deletion_status`; `relate` /
 * `snapshot` / `projection` write nothing).
 */
export function failedStage(
  status: ProcessingStatus,
  jobStage: string,
  medium: CaptureMedium,
): ProcessingStage | undefined {
  if (status !== "failed") return undefined
  return chainStage(jobStage, medium)
}

export const JobSchema = z.object({
  job_id: z.string().min(1),
  status: ProcessingStatusSchema,
  // Present only when status === "accepted": presence means the axis applies, absence means it does not (same rule as
  // the optional fields of EntryReceipt, see contract.ts).
  accepted_state: AcceptedStateSchema.optional(),
  // Two more axes with the same rule, each tied to one status (processing / failed) and never both present.
  processing_stage: ProcessingStageSchema.optional(),
  failed_stage: ProcessingStageSchema.optional(),
  entry_id: z.string().min(1).optional(),
  version_id: z.string().min(1).optional(),
  updated_at: z.string().datetime(),
  error_code: z.string().min(1).optional(),
  error_message: z.string().min(1).optional(),
}).strict()

export type Job = Readonly<z.infer<typeof JobSchema>>

/**
 * Receipt of `POST /v1/jobs/{job_id}/cancel`. It cancels all in-flight processing of the version the job belongs to
 * (see `processing/cancel-processing.ts`):
 *
 * - `cancelled`: the version was not finished and has been stopped; it becomes failed with `error_code` `cancelled`.
 *   `POST /v1/entries/{entry_id}/reprocess` with `reason: "retry_failed"` starts it again.
 * - `already_finished`: the version is already final (published / no_recallable_content / failed) and nothing was
 *   stopped; side stages still queued (summary, classification and others) are cancelled too.
 *
 * `status` follows the same rule as `GET /v1/entries/{entry_id}/processing` and is the version's status after the
 * cancel.
 */
export const JobCancellationReceiptSchema = z.object({
  job_id: z.string().min(1),
  entry_id: z.string().min(1),
  version_id: z.string().min(1),
  outcome: z.enum(["cancelled", "already_finished"]),
  status: ProcessingStatusSchema,
}).strict()

export type JobCancellationReceipt = Readonly<z.infer<typeof JobCancellationReceiptSchema>>
