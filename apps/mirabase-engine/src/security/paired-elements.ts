/**
 * Linear scanning of paired elements (`<title …>…</title>`), replacing patterns such as
 * `/<title\b[^>]*>([\s\S]*?)<\/title\s*>/`.
 *
 * Such a pattern is quadratic on input without a closing tag: every `<title>` scans to the end of the text for
 * `</title>`, fails, and the next one starts over. Office XML parts are compressed, so a small .docx can hold megabytes
 * of one element; page snapshots, SVG, imported bookmarks and chat logs are user-supplied too. Truncating at the last
 * closer (`closed-spans.ts`) does not work for paired elements.
 *
 * Opener, `>` and closer are found with `indexOf`, and each character is examined a constant number of times. Two
 * things keep it linear:
 * - Once no closing tag of a name exists from some position on, the name is exhausted: later openers are skipped
 *   instead of scanning to the end again.
 * - The position of the last `>` found for an opening tag is remembered: a run of `<div<div<div…>` shares one `>` and
 *   is not rescanned.
 *
 * The semantics match the replaced patterns exactly (`paired-elements.test.ts` runs a differential test against them),
 * with one intended difference: names compare case-insensitively in ASCII only. With `iu` a regex treats `ſ` (U+017F)
 * as `s` and `K` (U+212A) as `k`, so `<ſcript>` would count as `<script>`; browsers do not, and neither does this.
 */

export type PairedElementOptions = {
  readonly names: readonly string[]
  /** HTML is case-insensitive (ASCII); XML is case-sensitive. */
  readonly ignoreCase: boolean
  /**
   * Shape of the opener. `"tag"`: `<name\b[^>]*>`, the body starts after `>`. `"name"`: `<name\b`, the body starts
   * right after the name (as in `<(script|style)\b[\s\S]*?<\/\1\s*>`).
   */
  readonly opener: "tag" | "name"
  /** The closer is `</name>`; when true, `</name\s*>`. */
  readonly closerSpace: boolean
  /**
   * The closer may be any of `names` (as in `<\/(?:article|div)>`). By default it must match the opener's name
   * (backreference `\1`).
   */
  readonly anyCloser?: boolean
  /**
   * Extra condition on the opening tag (`"tag"` shape, including `<` and `>`), such as a class containing `message`. On
   * rejection the search continues after the tag's `>`. A regex would retry from the next character and accept a
   * `<div …>` nested inside an attribute; this does not, because re-testing the same attributes for every nested opener
   * is quadratic. Valid HTML has no unescaped `<div` inside an attribute.
   */
  readonly accept?: (tag: string) => boolean
}

export type PairedElement = {
  /** Match range `[start, end)`, equal to the regex `index` and `index + match[0].length`. */
  readonly start: number
  readonly end: number
  readonly name: string
  readonly tag: string
  /** Range of the body (the `[\s\S]*?` part of the regex). */
  readonly bodyStart: number
  readonly bodyEnd: number
}

const GT = 0x3e

function isWordChar(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f
}

/** The character set of regex `\s`. */
export function isRegexSpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x20 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff
}

export function nameAt(text: string, at: number, name: string, ignoreCase: boolean): boolean {
  if (at + name.length > text.length) return false
  for (let index = 0; index < name.length; index += 1) {
    let code = text.charCodeAt(at + index)
    if (ignoreCase && code >= 0x41 && code <= 0x5a) code += 0x20
    if (code !== name.charCodeAt(index)) return false
  }
  return true
}

/** `nameAt` plus the regex `\b`: no word character may follow the name. */
export function tagNameAt(text: string, at: number, name: string, ignoreCase: boolean): boolean {
  return nameAt(text, at, name, ignoreCase) && !isWordChar(text.charCodeAt(at + name.length))
}

/**
 * Finds the first closing tag `</name>` (`</name\s*>` with `closerSpace`) from `from`, for any of `names`. When one
 * name is a prefix of another (`frame`, `frameset`) both are tried, matching regex backtracking.
 */
export function findCloser(
  text: string, from: number, names: readonly string[], ignoreCase: boolean, closerSpace: boolean,
): { readonly start: number; readonly end: number } | undefined {
  for (let at = text.indexOf("</", from); at >= 0; at = text.indexOf("</", at + 2)) {
    for (const name of names) {
      if (!nameAt(text, at + 2, name, ignoreCase)) continue
      let cursor = at + 2 + name.length
      if (closerSpace) while (cursor < text.length && isRegexSpace(text.charCodeAt(cursor))) cursor += 1
      if (text.charCodeAt(cursor) === GT) return { start: at, end: cursor + 1 }
    }
  }
  return undefined
}

/**
 * Returns a finder for the first `>` at or after `from` that remembers its last result. As long as `from` never moves
 * backwards, the text is scanned once.
 */
export function nextCloseBracket(text: string): (from: number) => number {
  let searchedFrom = -1
  let found = -1
  return (from) => {
    if (searchedFrom >= 0 && from >= searchedFrom && (found < 0 || from <= found)) return found
    searchedFrom = from
    found = text.indexOf(">", from)
    return found
  }
}

/** Yields all non-overlapping paired elements from left to right, the same matches as the regex with `g`. */
export function* pairedElements(text: string, options: PairedElementOptions): Generator<PairedElement> {
  const { names, ignoreCase, opener, closerSpace } = options
  const anyCloser = options.anyCloser === true
  const exhausted = new Set<string>()
  const gtAfter = nextCloseBracket(text)
  let cursor = 0
  while (cursor < text.length && exhausted.size < names.length) {
    const lt = text.indexOf("<", cursor)
    if (lt < 0) return
    cursor = lt + 1
    // Names that are prefixes of each other are tried in listed order (like regex alternation); `\b` keeps `frame` from
    // matching `frameset`.
    const name = names.find((candidate) => !exhausted.has(candidate) && tagNameAt(text, lt + 1, candidate, ignoreCase))
    if (name === undefined) continue
    const nameEnd = lt + 1 + name.length
    let bodyStart = nameEnd
    let tag = text.slice(lt, nameEnd)
    if (opener === "tag") {
      const gt = gtAfter(nameEnd)
      // No `>` remains: opener and closer both need one, so no further match is possible.
      if (gt < 0) return
      bodyStart = gt + 1
      tag = text.slice(lt, bodyStart)
      if (options.accept !== undefined && !options.accept(tag)) {
        cursor = bodyStart
        continue
      }
    }
    const closer = findCloser(text, bodyStart, anyCloser ? names : [name], ignoreCase, closerSpace)
    if (closer === undefined) {
      // No closer of this name exists from here on; later openers start further right and have none either.
      if (anyCloser) return
      exhausted.add(name)
      continue
    }
    yield { start: lt, end: closer.end, name: text.slice(lt + 1, nameEnd), tag, bodyStart, bodyEnd: closer.start }
    cursor = closer.end
  }
}

export function firstPairedElement(text: string, options: PairedElementOptions): PairedElement | undefined {
  for (const element of pairedElements(text, options)) return element
  return undefined
}

/** Equivalent to `text.replace(pattern, replacement)` with a `g` pattern. */
export function replacePairedElements(text: string, options: PairedElementOptions, replacement: (element: PairedElement) => string): string {
  let output = ""
  let cursor = 0
  for (const element of pairedElements(text, options)) {
    output += text.slice(cursor, element.start) + replacement(element)
    cursor = element.end
  }
  return cursor === 0 ? text : output + text.slice(cursor)
}

/**
 * Returns the body of the first `<name …>…</name>` in XML (OOXML parts; names are case-sensitive and the closer has no
 * whitespace).
 */
export function firstXmlElementBody(xml: string, name: string): string | undefined {
  const element = firstPairedElement(xml, { names: [name], ignoreCase: false, opener: "tag", closerSpace: false })
  return element === undefined ? undefined : xml.slice(element.bodyStart, element.bodyEnd)
}
