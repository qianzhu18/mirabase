/**
 * Parses one Markdown ATX heading line (CommonMark: up to 3 leading spaces, 1-6 `#`, at least one space or tab; a
 * closing `#` sequence must be preceded by whitespace, so the `#` in `## C#` is part of the title). Returns undefined
 * when the line is not a heading or the title is empty after removing the closing sequence.
 *
 * Only the opening is matched by regex; the line end is scanned backwards character by character. A single regex with a
 * lazy `.+?` between whitespace groups backtracks cubically on a line with thousands of spaces, and this runs on user
 * text during every retrieval.
 *
 * A line containing a line terminator (`\r`, `\u2028`, `\u2029`) is not a heading.
 */
export type AtxHeading = { readonly level: number; readonly title: string }

const OPENING = /^ {0,3}(#{1,6})[ \t]+/u
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/u

function isBlank(char: string | undefined): boolean {
  return char === " " || char === "\t"
}

export function atxHeading(line: string): AtxHeading | undefined {
  const opening = OPENING.exec(line)
  if (opening === null) return undefined
  const start = opening[0].length
  if (start === line.length || LINE_TERMINATOR.test(line.slice(start))) return undefined
  let end = line.length
  while (end > start && isBlank(line[end - 1])) end -= 1
  // Closing sequence: a run of `#` at the line end, preceded by whitespace or the start of the title.
  let hashes = end
  while (hashes > start && line[hashes - 1] === "#") hashes -= 1
  if (hashes < end && (hashes === start || isBlank(line[hashes - 1]))) end = hashes
  const title = line.slice(start, end).trim()
  return title === "" ? undefined : { level: (opening[1] ?? "").length, title }
}
