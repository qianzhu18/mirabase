/**
 * Content windowing for `mira.read`.
 *
 * Version content can be up to 2,000,000 characters (`CONTENT_MAX_CHARS`). Clients reject a tool result that large, and
 * a client without a shell cannot read it at all. So one window is returned by default, with the total length, whether
 * it is truncated and where the next window starts.
 *
 * Offsets are in Unicode code points, not UTF-16 code units or UTF-8 bytes: agents and client languages count
 * characters as code points, and slicing by UTF-16 would split surrogate pairs such as emoji.
 */

import { atxHeading } from "@mirabase/evidence"

export const READ_DEFAULT_MAX_CHARS = 16_000
export const READ_MAX_CHARS = 100_000
/**
 * The outline is returned only when the content is windowed, and its size is capped: it is navigation, not a second
 * copy of the content.
 */
export const READ_OUTLINE_MAX_ITEMS = 60
/** Maximum share of the window given up when backtracking to a newline: at least 80% of the window is kept. */
const NEWLINE_BACKTRACK_RATIO = 0.2

export type OutlineItem = {
  readonly level: number
  readonly title: string
  /** Code point offset of the start of the heading line; usable as the next `offset`. */
  readonly offset: number
}

export type ContentWindow = {
  readonly offset: number
  readonly returned_chars: number
  readonly total_chars: number
  readonly truncated: boolean
  /**
   * Start of the next window; present only when more content follows. Not nullable: the Swift generator silently drops
   * nullable fields.
   */
  readonly next_offset?: number
  readonly outline?: readonly OutlineItem[]
}

/** Converts a code point offset to a UTF-16 index, clamped to the end. */
function utf16IndexOf(text: string, codePointOffset: number): number {
  let index = 0
  let seen = 0
  while (index < text.length && seen < codePointOffset) {
    const code = text.charCodeAt(index)
    index += code >= 0xd800 && code <= 0xdbff && index + 1 < text.length ? 2 : 1
    seen += 1
  }
  return index
}

function codePointLength(text: string, from = 0, to = text.length): number {
  let count = 0
  for (let index = from; index < to; count += 1) {
    const code = text.charCodeAt(index)
    index += code >= 0xd800 && code <= 0xdbff && index + 1 < to ? 2 : 1
  }
  return count
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/u

/**
 * Builds the outline from Markdown ATX headings (`#` to `######`); parser output is always Markdown. A `#` line inside
 * a fenced code block (``` or ~~~) is a code comment and is not included.
 */
export function outlineOf(text: string, bounded = true): OutlineItem[] {
  const items: OutlineItem[] = []
  let lineStart = 0
  let codePoints = 0
  let fence: string | undefined
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart)
    const lineEnd = newline === -1 ? text.length : newline
    const line = text.slice(lineStart, lineEnd)
    const marker = FENCE.exec(line)?.[1]
    if (fence !== undefined) {
      if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
        fence = undefined
      }
    } else if (marker !== undefined) {
      fence = marker
    } else {
      // Heading detection is shared with citation locating (`atxHeading`) and is linear; a regex here would backtrack
      // cubically on long whitespace lines.
      const heading = atxHeading(line)
      if (heading !== undefined) items.push({ level: heading.level, title: heading.title.slice(0, 200), offset: codePoints })
    }
    if (newline === -1) break
    codePoints += codePointLength(text, lineStart, newline + 1)
    lineStart = newline + 1
  }
  if (!bounded || items.length <= READ_OUTLINE_MAX_ITEMS) return items
  // When there are too many headings only the shallow levels are kept: the top level stays complete before deeper
  // levels are added.
  for (let depth = 6; depth >= 1; depth -= 1) {
    const shallow = items.filter((item) => item.level <= depth)
    if (shallow.length <= READ_OUTLINE_MAX_ITEMS) return shallow
  }
  const minLevel = Math.min(...items.map((item) => item.level))
  return items.filter((item) => item.level === minLevel).slice(0, READ_OUTLINE_MAX_ITEMS)
}

/**
 * Cuts the window `[offset, offset + maxChars)` in code points. A window that does not reach the end of the text ends
 * at its last newline where possible, so a sentence or table row is not split.
 */
export function windowContent(
  text: string,
  offset: number,
  maxChars: number,
): { readonly text: string; readonly window: ContentWindow } {
  const total = codePointLength(text)
  const start = Math.min(offset, total)
  const startIndex = utf16IndexOf(text, start)
  let endIndex = startIndex + utf16IndexOf(text.slice(startIndex), maxChars)
  const truncated = endIndex < text.length
  if (truncated) {
    const floor = startIndex + Math.floor((endIndex - startIndex) * (1 - NEWLINE_BACKTRACK_RATIO))
    const newline = text.lastIndexOf("\n", endIndex - 1)
    if (newline >= floor) endIndex = newline + 1
  }
  const slice = text.slice(startIndex, endIndex)
  const returned = codePointLength(slice)
  const paged = truncated || start > 0
  return {
    text: slice,
    window: {
      offset: start,
      returned_chars: returned,
      total_chars: total,
      truncated,
      ...(truncated ? { next_offset: start + returned } : {}),
      ...(paged ? { outline: outlineOf(text) } : {}),
    },
  }
}
