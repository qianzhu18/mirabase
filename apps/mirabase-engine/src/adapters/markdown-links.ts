/**
 * Linear-time replacement of Markdown links and images (`[text](url)`, `![alt](url)`), used instead of regexes such as
 * `/\[([^\]]*)\]\([^)]*\)/g`.
 *
 * Those regexes are quadratic on a long run of unclosed `[`: each `[` scans to the end of the text for `]`. Here the
 * `]`, `(` and `)` that a start needs depend only on the characters after it, and when one start fails, every start
 * between it and that `]` fails the same way, so the scan skips ahead. Once no `)` remains there can be no further
 * match.
 *
 * The output is identical to the regexes; `markdown-links.test.ts` checks this differentially.
 */

const CLOSE_BRACKET = 0x5d
const OPEN_PAREN = 0x28
const BANG = 0x21
const BACKSLASH = 0x5c

function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029
}

export type MarkdownLinkOptions = {
  /**
   * `"plain"`: `[text](url)` where the text contains no `]` (regex `\[([^\]]*)\]\([^)]*\)`); an image starting with
   * `![` also matches as a link from its `[`. `"images"`: only `![alt](url)` (`!\[[^\]]*\]\([^)]*\)`). `"escaped"`:
   * both images and links; `\]` in the text does not close it, and a start directly preceded by `\` does not count
   * (`(?<!\\)!?\[((?:\\.|[^\]\\])*)\]\([^)]*\)`).
   */
  readonly kind: "plain" | "images" | "escaped"
}

/** A link match: `[start, end)` spans the whole link and `label` is the raw text inside the brackets. */
type LinkMatch = { readonly start: number; readonly end: number; readonly label: string }

/**
 * Reads the label starting at `open` (the position of `[`) and returns the position of the closing `]`. Without a
 * closing bracket it returns the stop position encoded as `-1 - position`.
 */
function labelEnd(text: string, open: number, escapes: boolean): number {
  if (!escapes) {
    const close = text.indexOf("]", open + 1)
    return close < 0 ? -1 - text.length : close
  }
  let cursor = open + 1
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor)
    if (code === CLOSE_BRACKET) return cursor
    if (code === BACKSLASH) {
      // `\\.` consumes the next character, but `.` does not match a line terminator: a backslash followed by a newline
      // or the end of the text ends the label there, and it is not `]`.
      const next = text.charCodeAt(cursor + 1)
      if (cursor + 1 >= text.length || isLineTerminator(next)) return -1 - cursor
      cursor += 2
      continue
    }
    cursor += 1
  }
  return -1 - cursor
}

function* markdownLinks(text: string, options: MarkdownLinkOptions): Generator<LinkMatch> {
  const escapes = options.kind === "escaped"
  let cursor = 0
  while (cursor < text.length) {
    const bracket = text.indexOf("[", cursor)
    if (bracket < 0) return
    let start = bracket
    if (options.kind === "images") {
      if (bracket === 0 || text.charCodeAt(bracket - 1) !== BANG) { cursor = bracket + 1; continue }
      start = bracket - 1
    } else if (escapes) {
      // `!?` is greedy, so an adjacent `!` is part of the match; `(?<!\\)` looks at the character before the match
      // start.
      if (bracket > 0 && text.charCodeAt(bracket - 1) === BANG && bracket - 1 >= cursor && !(bracket >= 2 && text.charCodeAt(bracket - 2) === BACKSLASH)) start = bracket - 1
      else if (bracket > 0 && text.charCodeAt(bracket - 1) === BACKSLASH) { cursor = bracket + 1; continue }
    }
    const end = labelEnd(text, bracket, escapes)
    if (end < 0) {
      // Unclosed label: every `[` between here and the stop position stops at the same place. Without escapes no `]`
      // remains, so no further match is possible.
      if (!escapes) return
      cursor = -1 - end + 1
      continue
    }
    if (text.charCodeAt(end + 1) !== OPEN_PAREN) {
      // Every `[` between this `[` and the `]` shares the same `]` and fails the same way.
      cursor = end + 1
      continue
    }
    const close = text.indexOf(")", end + 2)
    // Later starts need a `)` even further on: without one there is no further match.
    if (close < 0) return
    yield { start, end: close + 1, label: text.slice(bracket + 1, end) }
    cursor = close + 1
  }
}

/** Equivalent to `text.replace(regex, …)`: `replacement` receives the raw label (`$1` of the regex). */
export function replaceMarkdownLinks(text: string, options: MarkdownLinkOptions, replacement: (label: string) => string): string {
  let output = ""
  let cursor = 0
  for (const link of markdownLinks(text, options)) {
    output += text.slice(cursor, link.start) + replacement(link.label)
    cursor = link.end
  }
  return cursor === 0 ? text : output + text.slice(cursor)
}
