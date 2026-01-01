// YAML front matter: from a first line `---` to the next `---` or `...` line. It is metadata, not the first line of the
// text.
const FRONT_MATTER = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/u
const FRONT_MATTER_TITLE = /^title[ \t]*:/u

/**
 * Value of `title:` in the front matter. Lines are matched by their prefix and trimmed by hand: a lazy regex with
 * whitespace on both sides backtracks cubically on a line with thousands of spaces.
 */
function declaredTitle(block: string): string | undefined {
  for (const line of block.split(/[\n\r\u2028\u2029]/u)) {
    const key = FRONT_MATTER_TITLE.exec(line)
    if (key === null || key[0].length === line.length) continue
    let start = key[0].length, end = line.length
    while (start < end && (line[start] === " " || line[start] === "\t")) start += 1
    while (end > start && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1
    return line.slice(start, end)
  }
  return undefined
}
// Markdown thematic breaks and setext underlines (`---`, `***`, `===`, `- - -`) are not titles.
const THEMATIC_BREAK = /^(?:[-*_=][ \t]*){3,}$/u
const MAX_TITLE_CHARS = 80

function clipTitle(line: string): string {
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS)}…` : line
}

function unquote(value: string): string {
  const quoted = /^(["'])(.*)\1$/u.exec(value)
  return (quoted?.[2] ?? value).trim()
}

export function firstLineTitle(content: string): string | undefined {
  const text = content.replace(/\r\n?/gu, "\n")
  let body = text
  const frontMatter = FRONT_MATTER.exec(text)
  if (frontMatter !== null) {
    const declared = declaredTitle(frontMatter[1] ?? "")
    const title = declared === undefined ? "" : unquote(declared)
    if (title !== "") return clipTitle(title)
    body = text.slice(frontMatter[0].length)
  }
  const line = body
    .split("\n")
    .map((candidate) => candidate.replace(/^#+\s*/, "").trim())
    .find((candidate) => candidate.length > 0 && !THEMATIC_BREAK.test(candidate))
  if (line === undefined) return undefined
  return clipTitle(line)
}

/** Built with `String.fromCodePoint` because a literal NUL byte in the source would be invisible. */
const NUL = String.fromCodePoint(0)

/**
 * Normalizes document text. `cleanContent` on the write path (ingest/stage-parse.ts) uses this same function, so after
 * the parser has applied it the write path is the identity, and parsed position structure (PDF page ranges, web
 * paragraph anchors) is not shifted by later cleaning.
 */
export function normalizeDocumentText(value: string): string {
  // A lone \r is a classic Mac line break (also produced by some OCR and export tools); unfolded, the chunker would see
  // a single line. Fold \r\n before \r: the other order turns one CRLF into two line breaks.
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll(NUL, "").replace(/\n{4,}/g, "\n\n\n").trim()
}

/** Half-open range (UTF-16 indices) of one page in the text. */
export type PageRange = {
  readonly page: number
  readonly start: number
  readonly end: number
}

/**
 * Joins per-page text into the document text and records each page's range. An empty page takes neither a range nor a
 * separator: it has nothing to locate.
 */
export function joinPages(pageTexts: readonly string[]): {
  readonly content: string
  readonly ranges: readonly PageRange[]
} {
  const ranges: PageRange[] = []
  let content = ""
  for (const [index, pageText] of pageTexts.entries()) {
    if (pageText === "") continue
    const start = content === "" ? 0 : content.length + 2
    content = content === "" ? pageText : `${content}\n\n${pageText}`
    ranges.push({ page: index + 1, start, end: content.length })
  }
  return { content, ranges }
}

