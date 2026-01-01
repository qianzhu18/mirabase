/**
 * Message-level time anchors for conversation text, computed at read time.
 *
 * A conversation entry has one `occurred_at` (its earliest message), but every message line carries its own stamp
 * (`[YYYY-MM-DD (ddd) HH:mm] role: …`, `conversations/transcript.ts`). A relative date in a message ("yesterday",
 * "上周三") is relative to that message's own stamp, not to the entry. This module reads the stamps already in the text
 * and writes the resolved calendar date next to each relative expression, so the reader does not have to do date
 * arithmetic against the right line.
 *
 * Deterministic, no model, no storage: the stamps are part of the stored text, so the same function works for
 * published chunks, fresh (not yet indexed) text and any later re-render. Times are UTC, as the stamps are.
 *
 * The word list below is a declared time vocabulary (linguistic, English and Chinese), not question patterns. It is
 * deliberately conservative: an expression whose reading is ambiguous without context ("on Friday", bare "周五",
 * "this Friday") is left alone, because a wrong date is worse than none. The original wording is always kept; the date
 * is added in parentheses after it.
 */

const DAY_MS = 86_400_000
const WEEKDAYS_EN = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const
const WEEKDAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
/** `周日` / `星期天` = 0 … `周六` = 6, matching `Date.getUTCDay()`. */
const WEEKDAYS_ZH: Readonly<Record<string, number>> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 }
const CJK_NUMBERS: Readonly<Record<string, number>> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

/** Same stamp format as `foldRepeatedTurnStamps` (`context-router/compact-render.ts`); only at the start of a line. */
const TURN_STAMP = /^\[(\d{4})-(\d{2})-(\d{2}) \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) (\d{2}):(\d{2})\] /u

type Resolved = { readonly label: string }

type DateRule = {
  readonly pattern: RegExp
  readonly resolve: (match: RegExpExecArray, anchor: Date) => Resolved | undefined
}

function utcDay(anchor: Date, offsetDays: number): Date {
  return new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate()) + offsetDays * DAY_MS)
}

function dayLabel(day: Date): string {
  return `${day.toISOString().slice(0, 10)} ${WEEKDAY_ABBR[day.getUTCDay()] ?? ""}`.trim()
}

function day(anchor: Date, offsetDays: number): Resolved {
  return { label: dayLabel(utcDay(anchor, offsetDays)) }
}

/** Monday of the week `offsetWeeks` away from the anchor's week (weeks start on Monday). */
function weekStart(anchor: Date, offsetWeeks: number): Date {
  const weekday = (anchor.getUTCDay() + 6) % 7
  return utcDay(anchor, -weekday + offsetWeeks * 7)
}

function week(anchor: Date, offsetWeeks: number): Resolved {
  const monday = weekStart(anchor, offsetWeeks)
  const sunday = new Date(monday.getTime() + 6 * DAY_MS)
  return { label: `${monday.toISOString().slice(0, 10)} – ${sunday.toISOString().slice(0, 10)}` }
}

function month(anchor: Date, offsetMonths: number): Resolved {
  const first = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + offsetMonths, 1))
  return { label: first.toISOString().slice(0, 7) }
}

function year(anchor: Date, offsetYears: number): Resolved {
  return { label: String(anchor.getUTCFullYear() + offsetYears) }
}

/** The most recent `weekday` strictly before the anchor's day ("last Monday" said on a Friday is that week's Monday). */
function previousWeekday(anchor: Date, weekday: number): Resolved {
  const back = ((anchor.getUTCDay() - weekday + 7) % 7) || 7
  return day(anchor, -back)
}

/** `weekday` in the calendar week `offsetWeeks` away (Chinese `上周三` / `这周三` / `下周三` count calendar weeks). */
function weekdayOfWeek(anchor: Date, offsetWeeks: number, weekday: number): Resolved {
  const monday = weekStart(anchor, offsetWeeks)
  return { label: dayLabel(new Date(monday.getTime() + ((weekday + 6) % 7) * DAY_MS)) }
}

function count(raw: string): number | undefined {
  const numeric = Number.parseInt(raw, 10)
  if (Number.isFinite(numeric) && numeric > 0 && numeric < 400) return numeric
  let total = 0
  for (const char of raw) {
    const digit = CJK_NUMBERS[char]
    if (digit === undefined) return undefined
    total = digit === 10 && total > 0 ? total * 10 : total + digit
  }
  return total > 0 ? total : undefined
}

const EN_NUMBERS: Readonly<Record<string, number>> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }

// Order matters: longer expressions first, so "the day before yesterday" wins over "yesterday". Each rule is applied to
// the remaining text only (matched spans are not matched twice). Chinese lookbehinds follow the adjacency guards of
// `consolidation/timeparse.ts` (`目前天气`, `马上周报` are not dates).
const RULES: readonly DateRule[] = [
  { pattern: /\bthe day before yesterday\b/giu, resolve: (_m, a) => day(a, -2) },
  { pattern: /\bthe day after tomorrow\b/giu, resolve: (_m, a) => day(a, 2) },
  { pattern: /\byesterday\b/giu, resolve: (_m, a) => day(a, -1) },
  { pattern: /\blast night\b/giu, resolve: (_m, a) => day(a, -1) },
  { pattern: /\btomorrow\b/giu, resolve: (_m, a) => day(a, 1) },
  { pattern: /\b(today|this morning|this afternoon|this evening|tonight)\b/giu, resolve: (_m, a) => day(a, 0) },
  {
    pattern: /\blast (sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/giu,
    resolve: (m, a) => previousWeekday(a, WEEKDAYS_EN.indexOf((m[1] ?? "").toLowerCase() as typeof WEEKDAYS_EN[number])),
  },
  {
    pattern: /\b(\d{1,3}|an?|one|two|three|four|five|six|seven|eight|nine|ten) (day|week|month|year)s? ago\b/giu,
    resolve: (m, a) => {
      const raw = (m[1] ?? "").toLowerCase()
      const n = EN_NUMBERS[raw] ?? count(raw)
      if (n === undefined) return undefined
      const unit = (m[2] ?? "").toLowerCase()
      return unit === "day" ? day(a, -n) : unit === "week" ? day(a, -7 * n) : unit === "month" ? month(a, -n) : year(a, -n)
    },
  },
  { pattern: /\blast week(?!end|ly)\b/giu, resolve: (_m, a) => week(a, -1) },
  { pattern: /\bnext week(?!end|ly)\b/giu, resolve: (_m, a) => week(a, 1) },
  { pattern: /\blast month\b/giu, resolve: (_m, a) => month(a, -1) },
  { pattern: /\bnext month\b/giu, resolve: (_m, a) => month(a, 1) },
  { pattern: /\blast year\b/giu, resolve: (_m, a) => year(a, -1) },
  { pattern: /大前天/gu, resolve: (_m, a) => day(a, -3) },
  { pattern: /(?<![目当之以此先眼睡面生年婚赛餐临午饭])前天/gu, resolve: (_m, a) => day(a, -2) },
  { pattern: /昨(?:天|晚|日)/gu, resolve: (_m, a) => day(a, -1) },
  { pattern: /(?<![明])明天/gu, resolve: (_m, a) => day(a, 1) },
  { pattern: /(?<![然之落以背最])后天/gu, resolve: (_m, a) => day(a, 2) },
  { pattern: /今(?:天|早|晚|日)/gu, resolve: (_m, a) => day(a, 0) },
  {
    pattern: /(?<![早晚路马网线身桌台手墙楼车街])(上上|上|这|本|下)(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/gu,
    resolve: (m, a) => {
      const prefix = m[1] ?? ""
      const offset = prefix === "上上" ? -2 : prefix === "上" ? -1 : prefix === "下" ? 1 : 0
      const weekday = WEEKDAYS_ZH[m[2] ?? ""]
      return weekday === undefined ? undefined : weekdayOfWeek(a, offset, weekday)
    },
  },
  {
    pattern: /([0-9]{1,3}|[一两二三四五六七八九十]{1,3})\s*(?:个)?(天|周|星期|月|年)(?:以)?前/gu,
    resolve: (m, a) => {
      const n = count(m[1] ?? "")
      if (n === undefined) return undefined
      const unit = m[2] ?? ""
      return unit === "天" ? day(a, -n) : unit === "周" || unit === "星期" ? day(a, -7 * n) : unit === "月" ? month(a, -n) : year(a, -n)
    },
  },
  { pattern: /(?<![早晚路马网线身桌台手墙楼车街])上(?:个)?(?:周|星期|礼拜)(?![一二三四五六日天末])/gu, resolve: (_m, a) => week(a, -1) },
  { pattern: /下(?:个)?(?:周|星期|礼拜)(?![一二三四五六日天末])/gu, resolve: (_m, a) => week(a, 1) },
  { pattern: /上个月/gu, resolve: (_m, a) => month(a, -1) },
  { pattern: /下个月/gu, resolve: (_m, a) => month(a, 1) },
  { pattern: /(?<![过失回不])去年/gu, resolve: (_m, a) => year(a, -1) },
  { pattern: /前年/gu, resolve: (_m, a) => year(a, -2) },
]

/** Already annotated by this module (re-rendering the same text must not stack annotations). */
const ANNOTATION = /^ \(= [^)]*\)/u

function stampDate(line: string): Date | undefined {
  const match = TURN_STAMP.exec(line)
  if (match === null) return undefined
  const [, y, mo, d, h, mi] = match
  const parsed = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)))
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

function annotateLine(line: string, anchor: Date): string {
  type Hit = { readonly start: number; readonly end: number; readonly label: string }
  const hits: Hit[] = []
  const overlaps = (start: number, end: number): boolean => hits.some((hit) => start < hit.end && end > hit.start)
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0
    for (let match = rule.pattern.exec(line); match !== null; match = rule.pattern.exec(line)) {
      const start = match.index
      const end = start + match[0].length
      if (overlaps(start, end) || ANNOTATION.test(line.slice(end))) continue
      const resolved = rule.resolve(match, anchor)
      if (resolved !== undefined) hits.push({ start, end, label: resolved.label })
    }
  }
  if (hits.length === 0) return line
  let out = ""
  let cursor = 0
  for (const hit of hits.toSorted((left, right) => left.start - right.start)) {
    out += `${line.slice(cursor, hit.end)} (= ${hit.label})`
    cursor = hit.end
  }
  return out + line.slice(cursor)
}

/**
 * Writes the calendar date after each relative time expression in stamped conversation text, resolved against the
 * stamp of the message it appears in. Lines before the first stamp, and text with no stamps, are returned unchanged.
 */
export function annotateRelativeDates(text: string): string {
  if (!text.includes("] ")) return text
  let anchor: Date | undefined
  let changed = false
  const lines = text.split("\n").map((line) => {
    const stamp = TURN_STAMP.exec(line)
    const stamped = stampDate(line)
    if (stamped !== undefined) anchor = stamped
    if (anchor === undefined) return line
    const head = stamp === null ? "" : stamp[0]
    const body = line.slice(head.length)
    const annotated = annotateLine(body, anchor)
    if (annotated === body) return line
    changed = true
    return head + annotated
  })
  return changed ? lines.join("\n") : text
}

/** The stamp of the first message in the text, as ISO; undefined when the text has no message stamp. */
export function firstTurnTime(text: string): string | undefined {
  for (const line of text.split("\n", 400)) {
    const stamped = stampDate(line)
    if (stamped !== undefined) return stamped.toISOString()
  }
  return undefined
}
