import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"

/**
 * Read interface of the model usage ledger.
 *
 * `llm_usage_events` is append-only (migration 0068). `ingest/stage-distill.ts` writes a row per model reply and
 * `ingest/stage-parse.ts` writes a `transcribe` row with the media duration per transcribed audio or video (migration
 * 0069). Consumers page through it per tenant with a lifecycle credential; this module returns the rows in order, each
 * exactly once.
 *
 * Rows become visible after 120 seconds. A row's `created_at` is the `now()` of its transaction start, but it commits
 * later. With keyset paging, a reader that has advanced its cursor past T2 would never see a row with `created_at` T1 <
 * T2 that commits afterwards, and that call would never be billed. The rows are single autocommit INSERTs, so the gap
 * is normally milliseconds; 120 seconds is headroom for load spikes.
 *
 * The cursor is opaque: `base64url("<UTC time in microseconds>|<id>")`. The time text comes from `to_char` in
 * PostgreSQL and goes back into `::timestamptz` unchanged. It must never pass through a JS `Date`: the driver parses
 * timestamptz at millisecond precision, which would skip or replay rows within one millisecond. The id is the second
 * sort key because `created_at` is not unique.
 */
export const LLM_USAGE_VISIBILITY_DELAY_SECONDS = 120
export const LLM_USAGE_PAGE_DEFAULT = 100
export const LLM_USAGE_PAGE_MAX = 500

export type LlmUsageEvent = {
  readonly id: string
  readonly stage: string
  readonly jobId: string
  readonly modelCalls: number
  readonly promptChars: number
  readonly completionChars: number
  readonly estimatedTokens: number
  /**
   * Duration of the media sent for transcription, in milliseconds. Non-zero only for `transcribe` rows (migration
   * 0069).
   */
  readonly mediaMs: number
  /** UTC with microsecond precision, as text produced by PostgreSQL. */
  readonly createdAt: string
}

export type LlmUsageEventPage = {
  readonly tenantId: string
  /** Ordered by (created_at, id), oldest first. */
  readonly events: readonly LlmUsageEvent[]
  /** Position after the last row. An empty page returns `after` unchanged, or null when no `after` was given. */
  readonly nextCursor: string | null
}

/**
 * SQL for a time column as UTC text with microseconds. Formatted in SQL only: a JS Date would drop the microseconds.
 */
export function utcTimestampText(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

export const CREATED_AT_TEXT = utcTimestampText("created_at")
const CURSOR_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/
const CURSOR_ALPHABET = /^[A-Za-z0-9_-]{1,512}$/
export const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const

type UsageRow = {
  readonly id: string
  readonly stage: string
  readonly job_id: string
  readonly model_calls: number
  readonly prompt_chars: number
  readonly completion_chars: number
  readonly estimated_tokens: number
  readonly media_ms: number
  readonly created_at: string
}

function invalidCursor(): EngineError {
  return new EngineError("validation_error", 422, "after is not a cursor this service issued", "after")
}

export function encodeUsageCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, "utf8").toString("base64url")
}

/**
 * Checks that the timestamp exists on the calendar. Validation only; PostgreSQL parses the value. Rejects input such as
 * `2026-02-30`, which would make `::timestamptz` throw, as a forged cursor (422).
 */
function isCalendarTimestamp(match: RegExpExecArray): boolean {
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number, number, number, number, number, number,
  ]
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const days = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]!
  return day >= 1 && day <= days
}

/**
 * Decodes a cursor issued by this service. Anything else is a 422; never restart silently from the beginning, which
 * would make the caller replay the whole ledger.
 */
export function decodeUsageCursor(cursor: string): { readonly createdAt: string; readonly id: string } {
  if (!CURSOR_ALPHABET.test(cursor)) throw invalidCursor()
  const text = Buffer.from(cursor, "base64url").toString("utf8")
  // Node replaces invalid UTF-8 bytes and drops surplus trailing bits when decoding, so the text must encode back to
  // the identical string.
  if (Buffer.from(text, "utf8").toString("base64url") !== cursor) throw invalidCursor()
  const separator = text.indexOf("|")
  if (separator <= 0) throw invalidCursor()
  const createdAt = text.slice(0, separator)
  const id = text.slice(separator + 1)
  if (id === "" || id.length > 256 || CONTROL_CHARACTER.test(id)) throw invalidCursor()
  const match = CURSOR_TIMESTAMP.exec(createdAt)
  if (match === null || !isCalendarTimestamp(match)) throw invalidCursor()
  return { createdAt, id }
}

/**
 * Reads one page. `queryable` must already be bound to this tenant (`withEngineTenant`): RLS and the explicit
 * `tenant = $1` both apply.
 */
export async function listTenantLlmUsageEvents(
  queryable: Queryable,
  input: { readonly tenantId: string; readonly after?: string; readonly limit: number },
): Promise<LlmUsageEventPage> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > LLM_USAGE_PAGE_MAX) {
    throw new EngineError("validation_error", 422, `limit must be an integer between 1 and ${LLM_USAGE_PAGE_MAX}`, "limit")
  }
  const position = input.after === undefined ? undefined : decodeUsageCursor(input.after)
  const params: unknown[] = [input.tenantId, LLM_USAGE_VISIBILITY_DELAY_SECONDS]
  const keyset = position === undefined
    ? ""
    : `\n        AND (created_at, id) > ($${params.push(position.createdAt)}::timestamptz, $${params.push(position.id)})`
  const result = await queryable.query<UsageRow>(
    `SELECT id, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens, media_ms,
            ${CREATED_AT_TEXT} AS created_at
       FROM llm_usage_events
      WHERE tenant = $1
        AND created_at <= now() - make_interval(secs => $2)${keyset}
      ORDER BY created_at, id
      LIMIT $${params.push(input.limit)}`,
    params,
  )
  const last = result.rows.at(-1)
  return {
    tenantId: input.tenantId,
    events: result.rows.map((row) => ({
      id: row.id,
      stage: row.stage,
      jobId: row.job_id,
      modelCalls: row.model_calls,
      promptChars: row.prompt_chars,
      completionChars: row.completion_chars,
      estimatedTokens: row.estimated_tokens,
      mediaMs: row.media_ms,
      createdAt: row.created_at,
    })),
    nextCursor: last === undefined ? (input.after ?? null) : encodeUsageCursor(last.created_at, last.id),
  }
}
