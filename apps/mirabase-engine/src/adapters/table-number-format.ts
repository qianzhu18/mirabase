/** Excel's built-ins used by general numeric/date exports; custom codes come from styles.xml. */
export const BUILTIN_NUMBER_FORMATS: Readonly<Record<number, string>> = {
  0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00",
  5: '"$"#,##0;("$"#,##0)', 6: '"$"#,##0;[Red]("$"#,##0)',
  7: '"$"#,##0.00;("$"#,##0.00)', 8: '"$"#,##0.00;[Red]("$"#,##0.00)',
  14: "mm-dd-yy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM",
  20: "h:mm", 21: "h:mm:ss", 22: "m/d/yy h:mm", 37: "#,##0 ;(#,##0)", 38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;[Red](#,##0.00)", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0", 49: "@",
}
/**
 * Excel's own format codes are at most 255 characters. A longer one can only come from a hand-crafted file and is
 * treated as no format, not parsed. The regexes below (`"[^"]*"`, `\[[^\]]*\]`, and `h[^ymd]*$` looking back per token)
 * are quadratic on long format codes, and one code is applied to every cell.
 */
export const MAX_FORMAT_CODE_CHARS = 255
const literalFree = (code: string): string => code.replace(/"[^"]*"|\\.|\[[^\]]*\]/gu, "")
export function isDateFormat(code: string): boolean { return code.length <= MAX_FORMAT_CODE_CHARS && ( /[ymdhs]/iu.test(literalFree(code)) || /\[[hms]+\]/iu.test(code)) }

function dateDisplay(value: number, code: string, date1904: boolean): string {
  const days = Math.floor(value)
  const fraction = Math.round((value - days) * 86_400_000)
  // Excel retains the fictitious leap day. JavaScript Date must never normalize it to March 1.
  const phantom = !date1904 && days === 60
  const epoch = Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 31)
  const date = new Date(epoch + (days - (!date1904 && days >= 60 ? 1 : 0)) * 86_400_000 + fraction)
  if (!Number.isFinite(date.getTime())) return String(value)
  const year = phantom ? 1900 : date.getUTCFullYear(), month = phantom ? 2 : date.getUTCMonth() + 1, day = phantom ? 29 : date.getUTCDate()
  const hour = date.getUTCHours(), minute = date.getUTCMinutes(), second = date.getUTCSeconds()
  const twelve = /AM\/PM/iu.test(code)
  const pad = (number: number, length: number) => String(number).padStart(length, "0")
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
  return code.replace(/\[\$[^\]]*\]|\[(?:Red|Black|Blue|Green|White|Yellow|Magenta|Cyan)\]/giu, "")
    .replace(/"([^"]*)"|\\(.)|AM\/PM|\[h\]|y{2,4}|m{1,4}|d{1,4}|h{1,2}|s{1,2}/giu, (token, quoted: string | undefined, escaped: string | undefined, offset: number) => {
      if (quoted !== undefined) return quoted
      if (escaped !== undefined) return escaped
      const lower = token.toLowerCase()
      if (lower === "am/pm") return hour < 12 ? "AM" : "PM"
      if (lower === "[h]") return String(Math.floor(value * 24))
      if (lower[0] === "y") return lower.length === 2 ? pad(year % 100, 2) : pad(year, 4)
      if (lower[0] === "d") return pad(day, Math.min(lower.length, 2))
      if (lower[0] === "h") return pad(twelve ? hour % 12 || 12 : hour, lower.length)
      if (lower[0] === "s") return pad(second, lower.length)
      const minutes = /h[^ymd]*$/iu.test(code.slice(0, offset)) || /^:s/iu.test(code.slice(offset + token.length))
      if (minutes) return pad(minute, lower.length)
      if (lower.length >= 3) return lower.length === 3 ? months[month - 1] ?? "" : date.toLocaleString("en-US", { month: "long", timeZone: "UTC" })
      return pad(month, lower.length)
    })
}

export function formatTableNumber(value: number, format: string, date1904: boolean): { display: string; type: "number" | "date" } {
  if (format.length > MAX_FORMAT_CODE_CHARS) return { display: String(value), type: "number" }
  const sections = format.split(";")
  const code = (value < 0 ? sections[1] : value === 0 ? sections[2] : undefined) ?? sections[0] ?? "General"
  if (isDateFormat(code)) return { display: dateDisplay(value, code, date1904), type: "date" }
  if (code === "General" || code === "@") return { display: String(value), type: "number" }
  const unquoted = literalFree(code)
  const percent = unquoted.includes("%")
  const decimals = /\.([0#]+)/u.exec(unquoted)?.[1] ?? ""
  const absolute = value < 0 && sections[1] !== undefined
  const number = (absolute ? Math.abs(value) : value) * (percent ? 100 : 1)
  let display = /[Ee][+-]0/u.test(unquoted)
    ? number.toExponential(decimals.length).toUpperCase()
    : number.toLocaleString("en-US", { useGrouping: /[0#],[0#]/u.test(unquoted), minimumFractionDigits: decimals.replaceAll("#", "").length, maximumFractionDigits: decimals.length })
  const literals = (value: string): string => value.replace(/"([^"]*)"|\\(.)|\[\$([^\]-]*)(?:-[^\]]*)?\]|\[[^\]]*\]|_.|\*./gu, (_token, quoted: string | undefined, escaped: string | undefined, currency: string | undefined) => quoted ?? escaped ?? currency ?? "")
  const first = code.search(/[0#?]/u)
  const last = Math.max(code.lastIndexOf("0"), code.lastIndexOf("#"), code.lastIndexOf("?"))
  if (first >= 0) display = `${literals(code.slice(0, first))}${display}${literals(code.slice(last + 1))}`
  return { display, type: "number" }
}
