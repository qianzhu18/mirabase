/**
 * Deterministic date matching for D4 time validation. The model gives `times[].date` as `YYYY-MM-DD` or `YYYY-MM`,
 * while the quoted text may write `2026-11-08`, `2026/11/8`, `2026年11月8日`, `2026-11` or `2026年11月`. This only answers
 * whether the date appears in the text in some spelling; it does not parse relative times or guess years. Pure
 * functions, no time zone.
 */

const FULL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u
const MONTH = /^(\d{4})-(\d{2})$/u

export type ParsedDate = { readonly year: string; readonly month: string; readonly day?: string }

export function parseJudgeDate(date: string): ParsedDate | undefined {
  const full = FULL_DATE.exec(date)
  if (full?.[1] !== undefined && full[2] !== undefined && full[3] !== undefined) {
    const month = Number(full[2])
    const day = Number(full[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
    return { year: full[1], month: full[2], day: full[3] }
  }
  const monthOnly = MONTH.exec(date)
  if (monthOnly?.[1] !== undefined && monthOnly[2] !== undefined) {
    const month = Number(monthOnly[2])
    if (month < 1 || month > 12) return undefined
    return { year: monthOnly[1], month: monthOnly[2] }
  }
  return undefined
}

function stripZero(part: string): string {
  return part.replace(/^0+(?=\d)/u, "")
}

function spellings(date: ParsedDate): readonly string[] {
  const months = [...new Set([date.month, stripZero(date.month)])]
  if (date.day === undefined) {
    return months.flatMap((month) => [`${date.year}-${month}`, `${date.year}/${month}`, `${date.year}年${month}月`, `${date.year}.${month}`])
  }
  const days = [...new Set([date.day, stripZero(date.day)])]
  return months.flatMap((month) => days.flatMap((day) => [
    `${date.year}-${month}-${day}`, `${date.year}/${month}/${day}`, `${date.year}.${month}.${day}`, `${date.year}年${month}月${day}日`,
  ]))
}

/**
 * True when `spelling` occurs in `text` with no digit directly before or after (`2026-11` does not occur in
 * `2026-110`).
 */
function containsSpelling(text: string, spelling: string): boolean {
  for (let index = text.indexOf(spelling); index !== -1; index = text.indexOf(spelling, index + 1)) {
    const before = text[index - 1]
    const after = text[index + spelling.length]
    const digitBefore = before !== undefined && before >= "0" && before <= "9"
    const digitAfter = after !== undefined && after >= "0" && after <= "9"
    if (!digitBefore && !digitAfter) return true
  }
  return false
}

export function dateAppearsIn(date: ParsedDate, text: string): boolean {
  return spellings(date).some((spelling) => containsSpelling(text, spelling))
}

/**
 * True when `date` equals the entry time, compared as a prefix of the UTC text `YYYY-MM-DD…`: by month for `YYYY-MM`,
 * by day for `YYYY-MM-DD`.
 */
export function dateMatchesEntryTime(date: ParsedDate, entryTimeUtc: string): boolean {
  const prefix = date.day === undefined ? `${date.year}-${date.month}` : `${date.year}-${date.month}-${date.day}`
  return entryTimeUtc.startsWith(prefix)
}
