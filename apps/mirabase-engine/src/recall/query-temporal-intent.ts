import { normalizeTemporalExpression, type TemporalContext } from "../consolidation/temporal-intervals.js"
import type { TimeHint } from "../consolidation/timeparse.js"
import { parseTimeHintInZone } from "./answer-dates.js"

export type TemporalMode = "current" | "as_of" | "range" | "unspecified"

const CURRENT_WORDS = /现在|目前|如今|仍然|\b(?:now|currently|still)\b|\bmy\s+current\b/i
const STILL = /还(?:在|住|用|是|喜欢|做|当)/u

/**
 * Splits by sentence and checks whether “吗” follows the first “还…” form. A single regex doing the same scans to the
 * sentence end from every “还在” when no “吗” follows, which is quadratic on a long run.
 */
function asksIfStill(query: string): boolean {
  return query.split(/[？?。\n]/u).some((sentence) => {
    const still = STILL.exec(sentence)
    return still !== null && sentence.indexOf("吗", still.index + still[0].length) >= 0
  })
}
const PAST_STATE = /住|居住|地址|状态|担任|任职|喜欢|偏好|拥有|在哪|\b(?:live|lived|living|address|prefer|preferred|possess|possessed)\b|\bmy\s+(?:job|role)\b/i
const BACK_THEN = /那时|当时|\b(?:back then|at that time|as of)\b/i
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]

function queryExpression(query: string): { readonly expression: string; readonly matched: string } | undefined {
  const cn = /(\d{4})\s*年(?:\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*[日号])?)?/.exec(query)
  if (cn !== null) return {
    matched: cn[0],
    expression: [cn[1], ...(cn[2] === undefined ? [] : [cn[2].padStart(2, "0")]), ...(cn[3] === undefined ? [] : [cn[3].padStart(2, "0")])].join("-"),
  }
  const day = new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "i").exec(query)
  if (day !== null) return {
    matched: day[0],
    expression: `${day[3]}-${String(MONTHS.indexOf(day[1]?.toLowerCase() ?? "") + 1).padStart(2, "0")}-${day[2]?.padStart(2, "0")}`,
  }
  const month = new RegExp(`\\b(${MONTHS.join("|")})\\s+(\\d{4})\\b`, "i").exec(query)
  if (month !== null) return {
    matched: month[0],
    expression: `${month[2]}-${String(MONTHS.indexOf(month[1]?.toLowerCase() ?? "") + 1).padStart(2, "0")}`,
  }
  const iso = /\b\d{4}-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?)?\b/i.exec(query)
  if (iso !== null) return { matched: iso[0], expression: iso[0] }
  const year = /\b(?:in|during|as of|year)\s+(\d{4})\b/i.exec(query)
  if (year?.[1] !== undefined) return { matched: year[0], expression: year[1] }
  return undefined
}

/**
 * The query uses the caller's reference time zone; interval normalization stays with the single implementation in
 * consolidation.
 */
export function queryTemporalIntent(
  query: string,
  hint?: TimeHint,
  context: TemporalContext = {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    captureTime: new Date().toISOString(),
  },
): { readonly temporalMode: TemporalMode; readonly timeInterval?: TimeHint } {
  const expression = queryExpression(query)
  const relative = hint ?? parseTimeHintInZone(query, context.captureTime === undefined ? new Date() : new Date(context.captureTime), context.timezone ?? "UTC")
  const normalized = expression === undefined
    ? relative === undefined ? undefined : normalizeTemporalExpression(relative.matched, context)
    : normalizeTemporalExpression(expression.expression, context)
  const interval = hint ?? (normalized === undefined
    ? expression === undefined ? relative : undefined
    : { from: normalized.validFrom, ...(normalized.validTo === undefined ? {} : { to: normalized.validTo }), matched: expression?.matched ?? relative?.matched ?? "" })
  // An explicit scope is the caller's constraint; "now" in the question cannot remove it. Month, year, week and
  // explicit-day hints keep half-open intervals; only a datetime with its own offset (no `to`) is an instant.
  const temporalMode: TemporalMode = hint?.matched === "scope.time_range" ? "range"
    : BACK_THEN.test(query) ? "as_of"
    : interval !== undefined ? PAST_STATE.test(query) ? "as_of" : "range"
    : (CURRENT_WORDS.test(query) || asksIfStill(query)) ? "current" : "unspecified"
  return { temporalMode, ...(interval === undefined ? {} : { timeInterval: interval }) }
}
