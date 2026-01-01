// Deterministic normalization of temporal expressions.
//
// Three rules:
// 1. No timezone guessing. Dates and relative expressions need a timezone to become UTC intervals; a missing or invalid
//    timezone yields undefined, never a silent fallback to UTC.
// 2. An uncertain time is an interval, not a point with a note: `2023-05` becomes [local May 1 00:00, local June 1
//    00:00), and `validTo` is always the exclusive upper bound.
// 3. Relative expressions (yesterday, three days ago) are normalized only against the capture time; without it there is
//    no "yesterday".
//
// The vocabulary is closed: an expression that cannot be parsed yields undefined, and the caller decides whether to
// omit it or ask. No guessed time is ever produced.
export type TemporalInterval = {
  readonly validFrom: string
  readonly validTo?: string
}

export type TemporalContext = {
  readonly timezone?: string
  readonly captureTime?: string
}

type LocalDate = { readonly year: number; readonly month: number; readonly day: number }

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

// UTC offset of a timezone at an instant, in milliseconds. The instant is formatted in the timezone with Intl and the
// result is read back as UTC; the difference is the offset.
function timezoneOffsetMs(instant: Date, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    // `h23` makes midnight "00". `h24` would format midnight as "24" of the same day, and `Date.UTC` would then be off
    // by a whole day.
    hourCycle: "h23",
  })
  const parts = new Map(formatter.formatToParts(instant).map((part) => [part.type, part.value]))
  const asUtc = Date.UTC(
    Number(parts.get("year")),
    Number(parts.get("month")) - 1,
    Number(parts.get("day")),
    Number(parts.get("hour")),
    Number(parts.get("minute")),
    Number(parts.get("second")),
  )
  return asUtc - instant.getTime()
}

// UTC instant of local midnight on (y, m, d) in the timezone. The offset is first taken assuming UTC and then corrected
// once with the offset found, which covers a first estimate taken on the wrong side of a DST boundary.
function localDateStartUtc(date: LocalDate, timezone: string): Date {
  const guess = Date.UTC(date.year, date.month - 1, date.day)
  const offset = timezoneOffsetMs(new Date(guess), timezone)
  const corrected = guess - offset
  const secondOffset = timezoneOffsetMs(new Date(corrected), timezone)
  return new Date(guess - secondOffset)
}

function localDateOf(instant: Date, timezone: string): LocalDate {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
  const parts = new Map(formatter.formatToParts(instant).map((part) => [part.type, part.value]))
  return {
    year: Number(parts.get("year")),
    month: Number(parts.get("month")),
    day: Number(parts.get("day")),
  }
}

function shiftDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

// Calendar month arithmetic; the day is clamped to the length of the target month (one month before March 31 is
// February 28 or 29).
function shiftMonths(date: LocalDate, months: number): LocalDate {
  const total = date.year * 12 + (date.month - 1) + months
  const year = Math.floor(total / 12)
  const month = (total % 12 + 12) % 12 + 1
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { year, month, day: Math.min(date.day, lastDay) }
}

function dayInterval(date: LocalDate, timezone: string): TemporalInterval {
  return {
    validFrom: localDateStartUtc(date, timezone).toISOString(),
    validTo: localDateStartUtc(shiftDays(date, 1), timezone).toISOString(),
  }
}

function monthInterval(year: number, month: number, timezone: string): TemporalInterval {
  const next = shiftMonths({ year, month, day: 1 }, 1)
  return {
    validFrom: localDateStartUtc({ year, month, day: 1 }, timezone).toISOString(),
    validTo: localDateStartUtc(next, timezone).toISOString(),
  }
}

// A JS `Date` silently rolls 2023-02-31 over to 2023-03-03, turning an impossible date into a plausible one, so
// calendar validity is checked explicitly.
function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

const FULL_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})$/
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTH_ONLY_RE = /^(\d{4})-(\d{2})$/
const YEAR_ONLY_RE = /^(\d{4})$/

type RelativeExpression =
  | { readonly kind: "day_offset"; readonly days: number }
  | { readonly kind: "days_ago"; readonly unitDays: number }
  | { readonly kind: "last_week" }
  | { readonly kind: "last_month" }
  | { readonly kind: "last_year" }

const RELATIVE_FIXED = new Map<string, RelativeExpression>([
  ["today", { kind: "day_offset", days: 0 }],
  ["yesterday", { kind: "day_offset", days: -1 }],
  ["tomorrow", { kind: "day_offset", days: 1 }],
  ["last week", { kind: "last_week" }],
  ["last month", { kind: "last_month" }],
  ["last year", { kind: "last_year" }],
  ["今天", { kind: "day_offset", days: 0 }],
  ["昨天", { kind: "day_offset", days: -1 }],
  ["前天", { kind: "day_offset", days: -2 }],
  ["明天", { kind: "day_offset", days: 1 }],
  ["上周", { kind: "last_week" }],
  ["上个月", { kind: "last_month" }],
  ["去年", { kind: "last_year" }],
])

const AGO_EN_RE = /^(\d+)\s+(day|week)s?\s+ago$/
const AGO_CN_RE = /^(\d+)\s*(天|周)前$/

function parseRelative(expression: string): { readonly value: RelativeExpression; readonly count: number } | undefined {
  const fixed = RELATIVE_FIXED.get(expression)
  if (fixed !== undefined) return { value: fixed, count: 1 }
  const en = AGO_EN_RE.exec(expression)
  if (en !== null && en[1] !== undefined && en[2] !== undefined) {
    return { value: { kind: "days_ago", unitDays: en[2] === "week" ? 7 : 1 }, count: Number(en[1]) }
  }
  const cn = AGO_CN_RE.exec(expression)
  if (cn !== null && cn[1] !== undefined && cn[2] !== undefined) {
    return { value: { kind: "days_ago", unitDays: cn[2] === "周" ? 7 : 1 }, count: Number(cn[1]) }
  }
  return undefined
}

// Normalizes a temporal expression deterministically to a UTC interval. Returns undefined when it cannot be parsed, the
// context is insufficient or the timezone is invalid; callers must treat undefined as omitted and must not substitute a
// guess.
export function normalizeTemporalExpression(
  expression: string,
  context: TemporalContext = {},
): TemporalInterval | undefined {
  const trimmed = expression.trim()
  if (trimmed === "") return undefined

  // A full ISO value with an offset is self-describing and needs no timezone.
  const fullIso = FULL_ISO_RE.exec(trimmed)
  if (fullIso !== null) {
    if (!isValidCalendarDate(Number(fullIso[1]), Number(fullIso[2]), Number(fullIso[3]))) return undefined
    const instant = new Date(trimmed)
    if (Number.isNaN(instant.getTime())) return undefined
    return { validFrom: instant.toISOString() }
  }

  const timezone = context.timezone
  if (timezone === undefined || !isValidTimezone(timezone)) return undefined

  const dateOnly = DATE_ONLY_RE.exec(trimmed)
  if (dateOnly !== null) {
    const date = { year: Number(dateOnly[1]), month: Number(dateOnly[2]), day: Number(dateOnly[3]) }
    if (!isValidCalendarDate(date.year, date.month, date.day)) return undefined
    return dayInterval(date, timezone)
  }
  const monthOnly = MONTH_ONLY_RE.exec(trimmed)
  if (monthOnly !== null) {
    const month = Number(monthOnly[2])
    if (month < 1 || month > 12) return undefined
    return monthInterval(Number(monthOnly[1]), month, timezone)
  }
  const yearOnly = YEAR_ONLY_RE.exec(trimmed)
  if (yearOnly !== null) {
    const year = Number(yearOnly[1])
    return {
      validFrom: localDateStartUtc({ year, month: 1, day: 1 }, timezone).toISOString(),
      validTo: localDateStartUtc({ year: year + 1, month: 1, day: 1 }, timezone).toISOString(),
    }
  }

  const relative = parseRelative(trimmed.toLowerCase())
  if (relative === undefined) return undefined
  const captureTime = context.captureTime
  if (captureTime === undefined) return undefined
  const capture = new Date(captureTime)
  if (Number.isNaN(capture.getTime())) return undefined
  const captureDate = localDateOf(capture, timezone)

  switch (relative.value.kind) {
    case "day_offset":
      return dayInterval(shiftDays(captureDate, relative.value.days), timezone)
    case "days_ago":
      return dayInterval(shiftDays(captureDate, -relative.value.unitDays * relative.count), timezone)
    case "last_week": {
      // ISO week: last week is [last Monday, this Monday).
      const daysSinceMonday = (new Date(
        Date.UTC(captureDate.year, captureDate.month - 1, captureDate.day),
      ).getUTCDay() + 6) % 7
      const thisMonday = shiftDays(captureDate, -daysSinceMonday)
      const lastMonday = shiftDays(thisMonday, -7)
      return {
        validFrom: localDateStartUtc(lastMonday, timezone).toISOString(),
        validTo: localDateStartUtc(thisMonday, timezone).toISOString(),
      }
    }
    case "last_month": {
      const previous = shiftMonths({ year: captureDate.year, month: captureDate.month, day: 1 }, -1)
      return monthInterval(previous.year, previous.month, timezone)
    }
    case "last_year":
      return {
        validFrom: localDateStartUtc({ year: captureDate.year - 1, month: 1, day: 1 }, timezone).toISOString(),
        validTo: localDateStartUtc({ year: captureDate.year, month: 1, day: 1 }, timezone).toISOString(),
      }
    default: {
      const unreachable: never = relative.value
      throw new TypeError(`unknown relative expression ${String(unreachable)}`)
    }
  }
}
