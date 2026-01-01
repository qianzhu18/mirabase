import type { TimeHint } from "../consolidation/timeparse.js"
import { parseTimeHintInZone } from "./answer-dates.js"
import { parseQueryIntent, type QueryIntent } from "./evidence-ledger.js"
import { isOpenEndedBound, parseQueryTimeExpression } from "./query-time-expressions.js"
import type { ChunkHit } from "./chunk-hit.js"

/**
 * Fixed boost on the rerank score for hits inside the window. Rerank scores are in 0-1, so this lets a chunk inside the
 * window pass one outside with a small score gap but not a clearly more relevant one. An initial value, not tuned on
 * any evaluation; change it on production feedback, not on fixtures.
 */
export const TEMPORAL_WINDOW_BOOST = 0.2

export type TemporalWindow = {
  readonly from?: string
  readonly to?: string
  readonly boost: number
  /**
   * When an entry has no event time, the write time decides window membership, the same clock as `COALESCE(occurred_at,
   * created_at)` in the candidate filter. Passed only by the developer API evidence read path; the evaluation adapter omits it and uses
   * event time only.
   */
  readonly writeTimeFallback?: true
}

export type QuestionTime = {
  /**
   * Soft time window for the candidate filter. Filtered and unfiltered runs both execute, so the result is not empty
   * when nothing is inside the window.
   */
  readonly hint?: TimeHint
  readonly intent: QueryIntent
}

/**
 * Time parsing for the evaluation tuning's `temporal` feature, shared by recall and search.ts so the two cannot diverge. Relative
 * expressions are resolved against the reference time; the query time expressions are tried first, then the existing
 * time hint rules. Absolute times produce no hint and are taken from the intent's interval.
 */
export function resolveQuestionTime(question: string, reference: Date, timeZone: string): QuestionTime {
  const relative = parseQueryTimeExpression(question, reference, timeZone) ?? parseTimeHintInZone(question, reference, timeZone)
  const intent = parseQueryIntent(question, relative, { timezone: timeZone, captureTime: reference.toISOString() })
  // A point in time without an interval is not a window.
  const window = relative ?? (intent.timeInterval?.to === undefined ? undefined : intent.timeInterval)
  return window === undefined || isOpenEndedBound(question, window.matched) ? { intent } : { hint: window, intent }
}

export function temporalWindowOf(hint: TimeHint, boost: number): TemporalWindow {
  return {
    ...(hint.from === undefined ? {} : { from: hint.from }),
    ...(hint.to === undefined ? {} : { to: hint.to }),
    boost,
  }
}

function within(value: string | undefined, window: TemporalWindow): boolean {
  if (value === undefined) return false
  const time = Date.parse(value)
  if (Number.isNaN(time)) return false
  return (window.from === undefined || time >= Date.parse(window.from)) && (window.to === undefined || time <= Date.parse(window.to))
}

/**
 * Chunks use the entry time; fact projections also use their own effective time, because something mentioned later may
 * have happened inside the window.
 */
export function inTemporalWindow(hit: Pick<ChunkHit, "event_time" | "captured_at" | "projection">, window: TemporalWindow): boolean {
  const entryTime = hit.event_time ?? (window.writeTimeFallback === true ? hit.captured_at : undefined)
  return within(entryTime, window) || (hit.projection?.kind === "fact" && within(hit.projection.valid_from, window))
}

/**
 * Boosts hits inside the window and sorts again. Ties keep input order; the input is returned unchanged when no hit is
 * inside the window.
 */
export function boostWindowHits(hits: readonly ChunkHit[], window: TemporalWindow): { readonly hits: readonly ChunkHit[]; readonly boosted: number } {
  let boosted = 0
  const scored = hits.map((hit) => {
    if (!inTemporalWindow(hit, window)) return hit
    boosted += 1
    return { ...hit, score: hit.score + window.boost }
  })
  return boosted === 0 ? { hits, boosted } : { hits: [...scored].sort((left, right) => right.score - left.score), boosted }
}
