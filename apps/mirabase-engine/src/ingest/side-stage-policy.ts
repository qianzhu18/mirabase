import { OWNER_NOTE_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "../entries/source-types.js"
import { DeferredRetryError, ProviderRateLimitError } from "../processing-contracts.js"

/**
 * Entries for which a summary or classification is not worth a model call.
 *
 * Four kinds, each for its own reason:
 *
 * - Owner note mirrors (`source_type = user_note`): hidden entries the `/v1` compatibility routes derive for
 *   highlights and notes, publishing a new version throughout editing. Their summaries and classifications are shown
 *   nowhere, and the classifications would pollute the tag list.
 * - Document attachments (`source_type = document_attachment`): images pasted into a writing draft. They are parsed and
 *   indexed but appear on no retrieval surface (`recall/recall-scope.ts`).
 * - Bare links (the text is a single URL): when fetching fails only the link remains, and the model could only guess
 *   from the domain.
 * - Short notes, for summaries only: a note shorter than `MIN_SUMMARY_CHARS` is shorter than its summary would be.
 *   Classification is not skipped by length: most quick notes are below that length and the inbox view depends on their
 *   classification.
 *
 * The test uses only facts of the entry (type and current text), not the model or prompt, so the runtime stages and the
 * backfill commands (`processing/side-stage-backfill.ts`, `consolidation/distill-backfill.ts`) share it.
 *
 * Memory distillation (`distill`) skips the same kinds but with a much lower length threshold: personal memories are
 * mostly in short notes, so only fragments too short for one complete statement are skipped.
 */
export type SideStage = "classify" | "summarize"
/**
 * All side stages covered by the skip rules and failure backoff. `distill` has its own backfill command, so it is not
 * part of `SideStage`. `cue` (`stage-cue.ts`) uses only the failure backoff: it runs for memories alone and decides
 * for itself which of them need it.
 */
export type SideStagePolicyStage = SideStage | "distill" | "cue"
export type SideStageSkipReason = "owner_note_mirror" | "document_attachment" | "account_memory" | "bare_url" | "too_short"

/** Minimum text length for a summary, in UTF-16 code units (one per Chinese character). */
export const MIN_SUMMARY_CHARS = 300

/**
 * Minimum text length for memory distillation: about one Chinese statement with a time and an action, such as
 */
export const MIN_DISTILL_CHARS = 8

const BARE_URL = /^https?:\/\/\S+$/iu

export function sideStageSkipReason(
  stage: SideStagePolicyStage,
  input: { readonly sourceType: string; readonly content: string },
): SideStageSkipReason | undefined {
  if (input.sourceType === OWNER_NOTE_SOURCE_TYPE) return "owner_note_mirror"
  if (input.sourceType === DOCUMENT_ATTACHMENT_SOURCE_TYPE) return "document_attachment"
  if (input.sourceType === ACCOUNT_MEMORY_SOURCE_TYPE) return "account_memory"
  const trimmed = input.content.trim()
  if (BARE_URL.test(trimmed)) return "bare_url"
  if (stage === "summarize" && trimmed.length < MIN_SUMMARY_CHARS) return "too_short"
  if (stage === "distill" && trimmed.length < MIN_DISTILL_CHARS) return "too_short"
  return undefined
}

/**
 * Delay before retrying a side stage after a model failure, indexed by the number of failures so far
 * (`JobRow.attempts`); past the end the last value is used. One minute rides out a transient upstream error, ten
 * minutes a short outage; after that the job is marked failed and the backfill command (`side-stage-backfill`) picks it
 * up later.
 */
const SIDE_STAGE_RETRY_DELAYS_SECONDS = [60, 600] as const

// Matches only a 429 status code (`llm status 429`, `HTTP 429`, `Too Many Requests`, "rate limit"), not a 429 that
// merely appears in the text: a bare `\b429\b` would send unrelated failures down the rate limit path, which does not
// consume attempts.
const RATE_LIMITED_REASON = /\bstatus\s*(?:[:=]\s*)?429\b|\bHTTP(?:\/[\d.]+)?\s+429\b|too many requests|rate[\s_-]?limit/iu

/**
 * Turns a missing model result into a failure the worker understands: a 429 takes the rate limit path (no attempts
 * consumed, at least one quota window of waiting), anything else backs off on the schedule above. Swallowing the
 * failure and marking the job done would leave the content without a summary or classification forever.
 */
export function sideStageProviderFailure(stage: SideStagePolicyStage, reason: string, attempts: number): Error {
  const message = `${stage} provider failed: ${reason}`
  if (RATE_LIMITED_REASON.test(reason)) return new ProviderRateLimitError(message, undefined)
  const delay = SIDE_STAGE_RETRY_DELAYS_SECONDS[Math.min(attempts, SIDE_STAGE_RETRY_DELAYS_SECONDS.length - 1)]
  return new DeferredRetryError(message, delay ?? SIDE_STAGE_RETRY_DELAYS_SECONDS[0])
}
