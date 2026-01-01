import type { TableCell } from "@mirabase/document-parsing"

/**
 * Fixed-point decimals and cell readers for table aggregation.
 *
 * Sums avoid binary floating point: `0.1 + 0.2` is `0.3`. A number is an integer `digits` and a `scale`, with value
 * `digits × 10^-scale`. Addition and comparison align scales first. Division is used only for averages and rounds half
 * away from zero at the given number of places.
 */
export type Decimal = { readonly digits: bigint; readonly scale: number }

const PLAIN_DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/u

/**
 * Parses only plain notation such as `-12` and `3.50`. Exponents, thousands separators and units are rejected;
 * `cellNumber` strips those first.
 */
export function parseDecimal(text: string): Decimal | undefined {
  const match = PLAIN_DECIMAL.exec(text)
  if (match === null) return undefined
  const fraction = match[3] ?? ""
  const digits = BigInt(`${match[2] ?? "0"}${fraction}`)
  return { digits: match[1] === "-" ? -digits : digits, scale: fraction.length }
}

function rescale(value: Decimal, scale: number): bigint {
  return value.digits * 10n ** BigInt(scale - value.scale)
}

export function addDecimal(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale)
  return { digits: rescale(a, scale) + rescale(b, scale), scale }
}

export function compareDecimal(a: Decimal, b: Decimal): number {
  const scale = Math.max(a.scale, b.scale)
  const left = rescale(a, scale), right = rescale(b, scale)
  return left < right ? -1 : left > right ? 1 : 0
}

export function formatDecimal(value: Decimal): string {
  const negative = value.digits < 0n
  const text = (negative ? -value.digits : value.digits).toString().padStart(value.scale + 1, "0")
  const whole = value.scale === 0 ? text : `${text.slice(0, -value.scale)}.${text.slice(-value.scale)}`
  return negative ? `-${whole}` : whole
}

/**
 * Returns `total ÷ count` to `places` decimal places, rounding half away from zero. `exact` tells whether anything was
 * rounded off at that precision. An exact result drops trailing zeros but never below `total.scale`: `1320 ÷ 20` is
 * `66`, `3.00 ÷ 2` is `1.50`.
 */
export function divideDecimal(total: Decimal, count: number, places: number): { readonly value: Decimal; readonly exact: boolean } {
  if (!Number.isInteger(count) || count <= 0) throw new Error("divideDecimal: count must be a positive integer")
  const scale = Math.max(places, total.scale)
  const numerator = rescale(total, scale)
  const divisor = BigInt(count)
  const negative = numerator < 0n
  const magnitude = negative ? -numerator : numerator
  let quotient = magnitude / divisor
  const remainder = magnitude % divisor
  if (remainder * 2n >= divisor) quotient += 1n
  let value: Decimal = { digits: negative ? -quotient : quotient, scale }
  const exact = remainder === 0n
  if (exact) while (value.scale > total.scale && value.digits % 10n === 0n) value = { digits: value.digits / 10n, scale: value.scale - 1 }
  return { value, exact }
}

/**
 * Result of reading a cell as a number. `other` means the cell has content that cannot safely be taken as one number.
 */
export type CellNumber =
  | { readonly kind: "empty" }
  | { readonly kind: "number"; readonly value: Decimal; readonly unit: string; readonly currency: string }
  | { readonly kind: "other" }

/**
 * Maximum characters examined when reading a cell as a number or date. A longer cell is treated as other content
 * without being scanned, so the cost of reading a cell depends on this cap and not on the cell length.
 */
export const MAX_SCALAR_CELL_CHARS = 64

const CURRENCY_SYMBOLS = new Set([..."$¥€£₩₹₽฿₫"])
const CURRENCY_CODES = new Set(["usd", "sgd", "cny", "rmb", "eur", "gbp", "jpy", "hkd", "myr", "twd", "krw", "aud", "cad", "idr", "thb", "vnd", "inr", "php"])
/**
 * An integer with a leading zero (`007`, a postal code) is an identifier, not a number, as in the CSV parser. Thousands
 * separators are either all present or all absent.
 */
const WHOLE_PART = /^(?:0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)$/u
/**
 * Suffixes that are multipliers, not units: `1.2万` is not 1.2. `m` means both meter and million, so it is always
 * rejected.
 */
const MULTIPLIER_UNITS = new Set(["万", "亿", "千", "百", "十", "千万", "百万", "k", "w", "m", "mn", "mm", "b", "bn", "million", "billion", "thousand", "e"])
const MAX_UNIT_LETTERS = 8

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/u
/** Folds a cell for comparison: NFKC, trim, lower case. Printable ASCII skips NFKC, the most expensive step here. */
function foldCell(display: string): string {
  return (PRINTABLE_ASCII.test(display) ? display : display.normalize("NFKC")).trim().toLowerCase()
}

const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/u.test(char)
const isDigit = (char: string | undefined): boolean => char !== undefined && char >= "0" && char <= "9"
const isAsciiLetter = (char: string | undefined): boolean => char !== undefined && char >= "a" && char <= "z"
const isSign = (char: string | undefined): boolean => char === "-" || char === "+" || char === "−"

/**
 * Reads a number written as `[(] [sign] [currency] [sign] digits [unit] [)]` with optional whitespace between parts.
 * Parentheses are accounting notation for a negative. Currency precedes the digits (`$`, `s$`, `usd`); a unit of at
 * most 8 letters follows.
 *
 * Do not replace this single-pass scanner with a regular expression: optional parts separated by `\s*` backtrack
 * polynomially on cells such as `(` followed by hundreds of spaces.
 */
function textNumber(display: string): CellNumber {
  // Checks the raw length before normalizing: NFKC can expand one character into more than ten.
  if (display.length > MAX_SCALAR_CELL_CHARS * 4) return display.trim() === "" ? { kind: "empty" } : { kind: "other" }
  const text = foldCell(display)
  if (text === "") return { kind: "empty" }
  if (text.length > MAX_SCALAR_CELL_CHARS) return { kind: "other" }
  let at = 0
  const skipSpace = (): void => { while (isSpace(text[at])) at += 1 }
  const sign = (): string => { const char = text[at]; if (!isSign(char)) return ""; at += 1; return char ?? "" }

  const open = text[at] === "("
  if (open) at += 1
  skipSpace()
  const signBefore = sign()
  skipSpace()
  // Currency: up to three letters plus a currency symbol (`s$`, `hk$`), or a code of exactly three letters.
  let currency = ""
  let letters = at
  while (isAsciiLetter(text[letters])) letters += 1
  const run = text.slice(at, letters)
  const symbol = text[letters]
  if (run.length <= 3 && symbol !== undefined && CURRENCY_SYMBOLS.has(symbol)) { currency = `${run}${symbol}`; at = letters + 1 }
  else if (CURRENCY_CODES.has(run)) { currency = run; at = letters }
  skipSpace()
  const signAfter = sign()
  skipSpace()

  const wholeStart = at
  while (isDigit(text[at]) || text[at] === ",") at += 1
  const whole = text.slice(wholeStart, at)
  if (!WHOLE_PART.test(whole)) return { kind: "other" }
  let fraction = ""
  if (text[at] === "." && isDigit(text[at + 1])) {
    const fractionStart = at + 1
    at = fractionStart
    while (isDigit(text[at])) at += 1
    fraction = text.slice(fractionStart, at)
  }
  skipSpace()

  // Unit: a run of letters, counted by code point so that a supplementary-plane character counts once.
  let unit = ""
  let unitLetters = 0
  for (const char of text.slice(at)) {
    if (!/\p{L}/u.test(char)) break
    unit += char
    unitLetters += 1
    if (unitLetters > MAX_UNIT_LETTERS) return { kind: "other" }
  }
  at += unit.length
  skipSpace()
  const close = text[at] === ")"
  if (close) at += 1
  if (at !== text.length) return { kind: "other" }

  if (open !== close) return { kind: "other" }
  if (signBefore !== "" && signAfter !== "") return { kind: "other" }
  const signed = signBefore === "" ? signAfter : signBefore
  if (open && signed !== "") return { kind: "other" }
  if (MULTIPLIER_UNITS.has(unit)) return { kind: "other" }
  const magnitude = parseDecimal(`${whole.replaceAll(",", "")}${fraction === "" ? "" : `.${fraction}`}`)
  if (magnitude === undefined) return { kind: "other" }
  const negative = open || signed === "-" || signed === "−"
  return { kind: "number", value: negative ? { digits: -magnitude.digits, scale: magnitude.scale } : magnitude, unit, currency }
}

/**
 * Significant digits a binary float represents reliably. Stored numbers are rounded to this precision, so
 * `0.30000000000000004` reads back as `0.3`.
 */
const STORED_SIGNIFICANT_DIGITS = 15

/**
 * Reads a cell as a number.
 *
 * A text cell is read as written: `1,234.50`, `$5`, `88 台`, `(12)`, `−3`. A number cell whose display text is a plain
 * decimal equal to the stored number uses the display text, which keeps every digit of integers above 2^53. When the
 * display text is formatted (thousands separators, currency, fixed places), the value is the stored number rounded to
 * 15 significant digits: a format may display 1234.5 as 1,235.
 *
 * A number cell whose display text does not read as a number is not a number: exponents (`1e3`, `1E+21`), durations and
 * times (`1:30`), percentages and fractions. Dates, booleans, error values and formulas without a computed value are
 * not numbers either.
 */
export function cellNumber(cell: TableCell | undefined): CellNumber {
  if (cell === undefined) return { kind: "empty" }
  const [, raw, display, type, formula] = cell
  if (type === "string") return textNumber(display)
  if (type !== "number") return { kind: "other" }
  if (typeof raw === "number" && Number.isFinite(raw) && display.length <= MAX_SCALAR_CELL_CHARS) {
    const exact = parseDecimal(display)
    if (exact !== undefined && Number(display) === raw) return { kind: "number", value: exact, unit: "", currency: "" }
  }
  const shown = textNumber(display)
  if (shown.kind === "empty") return formula === undefined ? { kind: "empty" } : { kind: "other" }
  if (shown.kind === "other") return { kind: "other" }
  if (typeof raw !== "number" || !Number.isFinite(raw)) return { kind: "other" }
  const plain = parseDecimal(display.trim())
  if (plain !== undefined && Number(display.trim()) === raw) return { kind: "number", value: plain, unit: "", currency: "" }
  const stored = parseDecimal(String(Number(raw.toPrecision(STORED_SIGNIFICANT_DIGITS))))
  if (stored === undefined) return { kind: "other" }
  return { kind: "number", value: stored, unit: shown.unit, currency: shown.currency }
}

/** Year, month and day read from a cell. Month-only forms (`2026-10`, `2026年10月`) have no `day`. */
export type CellDate = { readonly year: number; readonly month: number; readonly day?: number }

const DATE_FORMS: readonly RegExp[] = [
  /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ t].*)?$/u,
  /^(\d{4})年(\d{1,2})月(\d{1,2})[日号]?$/u,
  /^(\d{4})[-/](\d{1,2})$/u,
  /^(\d{4})年(\d{1,2})月$/u,
]

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** Accepts years 1900 to 2100 and calendar-valid months and days. February allows 29 without a leap-year check. */
export function validDate(year: number, month: number, day?: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12) return false
  return day === undefined || (day >= 1 && day <= (DAYS_IN_MONTH[month - 1] ?? 0))
}

/**
 * Reads only year-first forms: `2026-10-03`, `2026/10/3`, `2026.10.03`, `2026年10月3日`, optionally followed by a time.
 * Forms such as `03/10/2026` with ambiguous day and month order are rejected: misreading half the rows is worse than
 * not computing.
 */
export function cellDate(cell: TableCell | undefined): CellDate | undefined {
  if (cell === undefined || (cell[3] !== "string" && cell[3] !== "date")) return undefined
  if (cell[2].length > MAX_SCALAR_CELL_CHARS) return undefined
  const text = foldCell(cell[2])
  for (const form of DATE_FORMS) {
    const match = form.exec(text)
    if (match === null) continue
    const year = Number(match[1]), month = Number(match[2])
    const day = match[3] === undefined ? undefined : Number(match[3])
    if (!validDate(year, month, day)) return undefined
    return day === undefined ? { year, month } : { year, month, day }
  }
  return undefined
}
