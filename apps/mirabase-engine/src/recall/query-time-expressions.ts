import { normalizeTemporalExpression } from "../consolidation/temporal-intervals.js"
import type { TimeHint } from "../consolidation/timeparse.js"
import { zonedDate } from "./answer-dates.js"

// English time expressions on the query side, used only by the temporal tier. The write path's `parseTimeAnchors` also
// uses the RULES in `timeparse.ts`, where a new rule would change stored results, so new expressions live here.
//
// Same principle as RULES: a wrong time window is worse than none, so an uncertain expression is not parsed. Intervals
// are calendar-based: weeks start on Monday, matching "last week" in `timeparse.ts`, and day boundaries follow the
// given time zone.

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"] as const
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const
const COUNT_WORDS: Readonly<Record<string, number>> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  "a couple of": 2, "couple of": 2,
}
const MONTH = MONTHS.join("|")
const COUNT = `\\d{1,3}|${Object.keys(COUNT_WORDS).sort((left, right) => right.length - left.length).join("|")}`
const ORDINAL = "(\\d{1,2})(?:st|nd|rd|th)?"
const YEAR = "(?:,?\\s+(?:of\\s+)?(\\d{4}))?"
/**
 * These three months are also ordinary words, so without a year they count only when capitalized: "what I put in may be
 * gone" has no month.
 */
const AMBIGUOUS_MONTHS: ReadonlySet<string> = new Set(["may", "march", "august"])

type CalendarDay = { readonly year: number; readonly month: number; readonly day: number }

function calendarDay(instant: Date, timeZone: string): CalendarDay {
  const [year, month, day] = zonedDate(instant, timeZone).split("-").map(Number)
  return { year: year ?? 0, month: month ?? 0, day: day ?? 0 }
}

function shifted(date: CalendarDay, days: number): CalendarDay {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() }
}

function weekday(date: CalendarDay): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()
}

const dateText = (date: CalendarDay): string =>
  `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`
const monthText = (year: number, month: number): string => `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`

/**
 * Intervals are normalized only by the single implementation in temporal-intervals, which returns undefined for an
 * invalid date.
 */
function hintFor(matched: string, expression: string, timeZone: string): TimeHint | undefined {
  const interval = normalizeTemporalExpression(expression, { timezone: timeZone })
  return interval === undefined ? undefined : {
    matched, from: interval.validFrom, ...(interval.validTo === undefined ? {} : { to: interval.validTo }),
  }
}

function daySpan(matched: string, first: CalendarDay, last: CalendarDay, timeZone: string): TimeHint | undefined {
  const start = normalizeTemporalExpression(dateText(first), { timezone: timeZone })
  const end = normalizeTemporalExpression(dateText(last), { timezone: timeZone })
  return start === undefined || end?.validTo === undefined ? undefined : { matched, from: start.validFrom, to: end.validTo }
}

function count(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = COUNT_WORDS[raw.toLowerCase().replace(/\s+/gu, " ")] ?? Number.parseInt(raw, 10)
  return Number.isInteger(value) && value > 0 ? value : undefined
}

function monthIndex(raw: string | undefined): number | undefined {
  const index = MONTHS.indexOf((raw ?? "").toLowerCase() as (typeof MONTHS)[number])
  return index < 0 ? undefined : index + 1
}

/**
 * A date without a year resolves to its latest occurrence on or before the reference day: the question is about
 * something that happened.
 */
function pastYear(reference: CalendarDay, month: number, day: number): number {
  return month > reference.month || (month === reference.month && day > reference.day) ? reference.year - 1 : reference.year
}

function monthsBack(reference: CalendarDay, months: number): { readonly year: number; readonly month: number } {
  const total = reference.year * 12 + reference.month - 1 - months
  return { year: Math.floor(total / 12), month: total % 12 + 1 }
}

function onDate(match: RegExpMatchArray, month: number | undefined, day: string | undefined, year: string | undefined, reference: CalendarDay, timeZone: string): TimeHint | undefined {
  const dayOfMonth = Number(day)
  if (month === undefined) return undefined
  const resolved = year === undefined ? pastYear(reference, month, dayOfMonth) : Number(year)
  return hintFor(match[0], dateText({ year: resolved, month, day: dayOfMonth }), timeZone)
}

type Rule = {
  readonly pattern: RegExp
  readonly resolve: (match: RegExpMatchArray, reference: CalendarDay, timeZone: string) => TimeHint | undefined
}

// The prefix `(?<![-\w])` blocks ranges such as "20-30 days ago" and digits glued to a word.
const RULES: readonly Rule[] = [
  {
    pattern: new RegExp(`(?<![-\\w])(${COUNT})\\s+days?\\s+ago\\b`, "iu"),
    resolve: (match, reference, timeZone) => {
      const days = count(match[1])
      return days === undefined ? undefined : hintFor(match[0], dateText(shifted(reference, -days)), timeZone)
    },
  },
  {
    pattern: new RegExp(`(?<![-\\w])(${COUNT})\\s+weeks?\\s+ago\\b`, "iu"),
    resolve: (match, reference, timeZone) => {
      const weeks = count(match[1])
      if (weeks === undefined) return undefined
      const monday = shifted(reference, -((weekday(reference) + 6) % 7) - weeks * 7)
      return daySpan(match[0], monday, shifted(monday, 6), timeZone)
    },
  },
  {
    pattern: new RegExp(`(?<![-\\w])(${COUNT})\\s+months?\\s+ago\\b`, "iu"),
    resolve: (match, reference, timeZone) => {
      const months = count(match[1])
      if (months === undefined) return undefined
      const target = monthsBack(reference, months)
      return hintFor(match[0], monthText(target.year, target.month), timeZone)
    },
  },
  {
    // "the last Friday of the month" is a recurring day, not a specific date.
    pattern: new RegExp(`(?<!\\bthe\\s)\\blast\\s+(${WEEKDAYS.join("|")})\\b(?!\\s+(?:of|in)\\b)`, "iu"),
    resolve: (match, reference, timeZone) => {
      const target = WEEKDAYS.indexOf((match[1] ?? "").toLowerCase() as (typeof WEEKDAYS)[number])
      // Strictly before the reference day: on a Tuesday, last Tuesday is the previous week's.
      const back = (weekday(reference) - target + 7) % 7 || 7
      return hintFor(match[0], dateText(shifted(reference, -back)), timeZone)
    },
  },
  {
    // The reference time is the latest data in the store, not the real today, so the reference day itself is inside the
    // window.
    pattern: /\bearlier\s+this\s+month\b/iu,
    resolve: (match, reference, timeZone) => daySpan(match[0], { ...reference, day: 1 }, reference, timeZone),
  },
  {
    pattern: new RegExp(`\\bon\\s+(${MONTH})\\s+${ORDINAL}${YEAR}\\b`, "iu"),
    resolve: (match, reference, timeZone) => onDate(match, monthIndex(match[1]), match[2], match[3], reference, timeZone),
  },
  {
    pattern: new RegExp(`\\bon\\s+(?:the\\s+)?${ORDINAL}\\s+(?:of\\s+)?(${MONTH})${YEAR}\\b`, "iu"),
    resolve: (match, reference, timeZone) => onDate(match, monthIndex(match[2]), match[1], match[3], reference, timeZone),
  },
  {
    pattern: /\bon\s+(\d{4})-(\d{2})-(\d{2})\b/iu,
    resolve: (match, _reference, timeZone) => hintFor(match[0], `${match[1]}-${match[2]}-${match[3]}`, timeZone),
  },
  {
    pattern: new RegExp(`\\bin\\s+(${MONTH})\\s+(last|this)\\s+year\\b`, "iu"),
    resolve: (match, reference, timeZone) => {
      const month = monthIndex(match[1])
      if (month === undefined) return undefined
      return hintFor(match[0], monthText(reference.year - ((match[2] ?? "").toLowerCase() === "last" ? 1 : 0), month), timeZone)
    },
  },
  {
    pattern: new RegExp(`\\bin\\s+(${MONTH})${YEAR}\\b(?![’']s\\b)`, "iu"),
    resolve: (match, reference, timeZone) => {
      const raw = match[1] ?? ""
      const month = monthIndex(raw)
      if (month === undefined) return undefined
      if (match[2] !== undefined) return hintFor(match[0], monthText(Number(match[2]), month), timeZone)
      if (AMBIGUOUS_MONTHS.has(raw.toLowerCase()) && raw[0] !== raw[0]?.toUpperCase()) return undefined
      return hintFor(match[0], monthText(month > reference.month ? reference.year - 1 : reference.year, month), timeZone)
    },
  },
]

/**
 * Parses an English time expression in the question. Rules run from specific to broad and the first match wins. The
 * caller supplies the reference time; in the temporal tier it is the latest time in the tenant's data, not the server's
 * current time.
 */
export function parseQueryTimeExpression(question: string, reference: Date, timeZone: string): TimeHint | undefined {
  const today = calendarDay(reference, timeZone)
  for (const rule of RULES) {
    const match = question.match(rule.pattern)
    if (match === null) continue
    const hint = rule.resolve(match, today, timeZone)
    if (hint !== undefined) return hint
  }
  return undefined
}

/**
 * The time expression is one end of an open interval: "before May 2023" asks for exactly what lies outside the window.
 */
export function isOpenEndedBound(question: string, matched: string): boolean {
  const index = question.indexOf(matched)
  return index > 0 && /\b(?:before|after|since|until|till|prior\s+to|by)\s+$/iu.test(question.slice(0, index))
}

const CHRONOLOGICAL = /\b(?:timeline|chronolog(?:y|ical|ically)|in\s+(?:what\s+|which\s+)?order|first|before|after|when)\b/iu
/** Phrases in which these words do not express order in time. */
const NOT_CHRONOLOGICAL = /\bfirst\s+names?\b|\bafter\s+all\b|\bbefore\s+i\s+forget\b/giu

/**
 * Whether the question asks about order in time. It only decides output order, and a wrong verdict only sorts that
 * answer by time, so it need not be exact.
 */
export function isChronologicalQuestion(question: string): boolean {
  return CHRONOLOGICAL.test(question.replace(NOT_CHRONOLOGICAL, " "))
}

const VALUE_HISTORY = /\b(?:history|previous(?:ly)?|former(?:ly)?|before|used\s+to|in\s+the\s+past|over\s+the\s+years|ever|(?:have|has)\s+\S+\s+\w+ed|how\s+many\b.*\bdid)\b|以前|之前|曾经|过去|历史|变化|变迁/iu

/**
 * Whether the question asks for the values an attribute has had, not its current value. A wrong verdict only adds a
 * timeline card or lists a few old values.
 */
export function isValueHistoryQuestion(question: string): boolean {
  return VALUE_HISTORY.test(question)
}
