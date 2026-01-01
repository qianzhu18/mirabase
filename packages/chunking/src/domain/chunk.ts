// Paragraph-preserving chunker: packs paragraphs up to TARGET chars and carries a short tail overlap so answers
// spanning a boundary stay retrievable.
//
// Overlap tails and the split points of oversized paragraphs snap to sentence or word boundaries, so no chunk starts
// mid-word.
//
// Each chunk also carries its range in the document text (`chunkSpans`). Ranges come from construction, never from
// searching the chunk text in the document: a silently misplaced locator is worse than none. Every accumulated part,
// tail included, is a verbatim slice of an original paragraph, so starts and ends are exact.

import { snapEnd, snapStart } from "@mirabase/text-boundaries"
import { citationSectionRanges } from "./citation-sections.js"

export const CHUNK_TARGET_CHARS = 600
const TARGET = CHUNK_TARGET_CHARS
const OVERLAP = 80
const HARD_MAX = 900
/**
 * Separator used to join paragraphs. It may differ in length from the separator in the source, so index mapping handles
 * it separately.
 */
const JOIN = "\n\n"
/**
 * A tail that would start inside a URL backs up to the URL start as long as the tail stays within this length;
 * otherwise the URL is skipped.
 */
const MAX_URL_TAIL = OVERLAP * 3

// Break candidates in priority order: newline, sentence end, ellipsis, period, semicolon, comma. The first one found in
// the second half of the window wins.
const BREAKS = ["\n", "。", "！", "？", "…", ". ", "；", "; ", "，"] as const
// Closing quotes and brackets right after sentence-ending punctuation belong to that sentence; the break goes after
// them.
const CLOSERS = new Set(["”", "’", "」", "』", "）", ")", "】", "》", "〉"])
// A URL ends at whitespace or CJK punctuation; trailing ASCII punctuation is not part of it.
const URL = /https?:\/\/[^\s<>"'“”‘’「」『』（）【】《》，。！？；：、]+/gu
const URL_TRAILING_PUNCTUATION = /(?<![.,;:!?)\]])[.,;:!?)\]]+$/u
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]|$)/
const FENCE = /^ {0,3}(`{3,}|~{3,})/

/**
 * A chunk and its half-open range (UTF-16 indices) in the input text.
 *
 * The range covers all source text the chunk draws from, including the overlap tail, so slicing by the range yields
 * everything in `text`.
 *
 * Invariant: `start` is the index of the first character of the chunk text and `end` is one past the last; with all
 * whitespace removed, `content.slice(start, end)` equals `text`.
 */
export type ChunkSpan = {
  readonly text: string
  readonly start: number
  readonly end: number
}

/**
 * An accumulated part: the verbatim slice `[srcStart, srcEnd)` of the text, trimmed. The only rewrite turns a lone `\r`
 * into `\n`, which keeps the length, so indices still map one to one.
 */
type Part = {
  readonly text: string
  readonly srcStart: number
  readonly srcEnd: number
}

type Slice = {
  readonly text: string
  readonly start: number
  readonly end: number
}

type Range = { readonly start: number; readonly end: number }

function trimmedSlice(text: string, from: number, to: number): Slice {
  let start = from
  let end = to
  while (start < end && /\s/u.test(text[start] ?? "")) start += 1
  while (end > start && /\s/u.test(text[end - 1] ?? "")) end -= 1
  return { text: text.slice(start, end), start, end }
}

function partOf(content: string, from: number, to: number): Part {
  const slice = trimmedSlice(content, from, to)
  return { text: slice.text.replace(/\r(?!\n)/g, "\n"), srcStart: slice.start, srcEnd: slice.end }
}

function textOf(parts: readonly Part[]): string {
  return parts.map((part) => part.text).join(JOIN)
}

function spanOf(parts: readonly Part[]): ChunkSpan {
  return { text: textOf(parts), start: parts[0]?.srcStart ?? 0, end: parts.at(-1)?.srcEnd ?? 0 }
}

function toSource(parts: readonly Part[], index: number, edge: "start" | "end"): number {
  let cursor = 0
  for (const [position, part] of parts.entries()) {
    const partEnd = cursor + part.text.length
    if (index <= partEnd) return part.srcStart + Math.max(0, index - cursor)
    const separatorEnd = partEnd + JOIN.length
    if (index < separatorEnd) {
      return edge === "start" ? parts[position + 1]?.srcStart ?? part.srcEnd : part.srcEnd
    }
    cursor = separatorEnd
  }
  return parts.at(-1)?.srcEnd ?? 0
}

/** Verbatim slices of the source range `[from, to)` within these parts, trimmed, with empty parts dropped. */
function subParts(parts: readonly Part[], from: number, to: number): Part[] {
  const out: Part[] = []
  for (const part of parts) {
    const start = Math.max(from, part.srcStart)
    const end = Math.min(to, part.srcEnd)
    if (end <= start) continue
    const slice = trimmedSlice(part.text, start - part.srcStart, end - part.srcStart)
    if (slice.text === "") continue
    out.push({ text: slice.text, srcStart: part.srcStart + slice.start, srcEnd: part.srcStart + slice.end })
  }
  return out
}

function splitParagraphs(content: string): readonly Part[] {
  const parts: Part[] = []
  // A lone `\r` is also a line break, so blank lines still separate paragraphs when upstream did not normalize it.
  const separator = /(?:\r\n|\r|\n){2,}/g
  let from = 0
  for (let match = separator.exec(content); match !== null; match = separator.exec(content)) {
    parts.push(partOf(content, from, match.index))
    from = match.index + match[0].length
  }
  parts.push(partOf(content, from, content.length))
  return parts.filter((part) => part.text.length > 0)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Keeps a cut out of a surrogate pair: an index on a low surrogate moves back to the start of the character. */
function alignToCodePoint(text: string, index: number): number {
  return index > 0 && index < text.length && isLowSurrogate(text.charCodeAt(index)) &&
      isHighSurrogate(text.charCodeAt(index - 1))
    ? index - 1
    : index
}

function urlRanges(text: string): readonly Range[] {
  const ranges: Range[] = []
  for (const match of text.matchAll(URL)) {
    const trimmed = match[0].replace(URL_TRAILING_PUNCTUATION, "")
    if (trimmed.length > "https://".length) ranges.push({ start: match.index, end: match.index + trimmed.length })
  }
  return ranges
}

function urlAround(urls: readonly Range[], index: number): Range | undefined {
  return urls.find((url) => url.start < index && index < url.end)
}

/**
 * Scans the text line by line and records the positions of two kinds of `#` lines:
 * - `headings`: ATX headings outside fenced code blocks. An overlap tail starts at the heading line so the next chunk's
 *   heading path names its section.
 * - `fencedHashes`: code comments inside a fence that look like headings (`# step 1`). A chunk never starts on such a
 *   line: the chunk text does not include the opening fence, so the comment would be taken for the chunk's heading.
 */
type LineMarks = { readonly headings: ReadonlySet<number>; readonly fencedHashes: ReadonlySet<number> }

function lineMarks(content: string): LineMarks {
  const headings = new Set<number>()
  const fencedHashes = new Set<number>()
  let fence: { readonly char: string; readonly length: number } | undefined
  const lineBreak = /\r\n|\r|\n/g
  let lineStart = 0
  for (;;) {
    const match = lineBreak.exec(content)
    const lineEnd = match === null ? content.length : match.index
    const line = content.slice(lineStart, lineEnd)
    const marker = FENCE.exec(line)?.[1]
    if (fence !== undefined) {
      if (marker?.[0] === fence.char && marker.length >= fence.length && line.trim() === marker) fence = undefined
      else if (ATX_HEADING.test(line)) fencedHashes.add(lineStart + line.indexOf("#"))
    } else if (marker !== undefined) {
      fence = { char: marker[0] ?? "`", length: marker.length }
    } else if (ATX_HEADING.test(line)) {
      headings.add(lineStart + line.indexOf("#"))
    }
    if (match === null) break
    lineStart = match.index + match[0].length
  }
  return { headings, fencedHashes }
}

function startsAtFencedHash(parts: readonly Part[], text: string, index: number, marks: LineMarks): boolean {
  const offset = text.slice(index).search(/\S/u)
  return offset >= 0 && text[index + offset] === "#" && marks.fencedHashes.has(toSource(parts, index + offset, "start"))
}

/**
 * Overlap tail: a verbatim slice of about OVERLAP characters from the end of the previous chunk.
 *
 * The start snaps to a sentence or word boundary, stays out of URLs, moves to the heading line when the tail contains a
 * section heading, and is aligned to a code point.
 */
function tailParts(parts: readonly Part[], marks: LineMarks): Part[] {
  const text = textOf(parts)
  let start = snapStart(text, text.length - OVERLAP, OVERLAP)
  const url = urlAround(urlRanges(text), start)
  if (url !== undefined) start = text.length - url.start <= MAX_URL_TAIL ? url.start : url.end
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "#" && marks.headings.has(toSource(parts, index, "start"))) {
      start = index
      break
    }
  }
  // The previous chunk already holds the tail, so moving the start past a leading fenced comment line loses nothing.
  while (start < text.length && startsAtFencedHash(parts, text, start, marks)) {
    const newline = text.indexOf("\n", start)
    start = newline === -1 ? text.length : newline + 1
  }
  start = alignToCodePoint(text, start)
  const last = parts.at(-1)
  if (last === undefined) return []
  return subParts(parts, toSource(parts, start, "start"), last.srcEnd)
}

/**
 * The first non-whitespace character in these parts not yet covered by an emitted chunk, or Infinity when all are
 * covered.
 */
function firstFresh(parts: readonly Part[], emittedUpTo: number): number {
  for (const part of parts) {
    if (part.srcEnd <= emittedUpTo) continue
    const from = Math.max(part.srcStart, emittedUpTo) - part.srcStart
    const offset = part.text.slice(from).search(/\S/u)
    if (offset >= 0) return part.srcStart + from + offset
  }
  return Number.POSITIVE_INFINITY
}

export function chunkSpans(content: string): readonly ChunkSpan[] {
  const marks = lineMarks(content)
  const omitted = citationSectionRanges(content, marks.headings)
  if (omitted.length === 0) return contiguousChunkSpans(content, marks)
  const chunks: ChunkSpan[] = []
  let from = 0
  // Each kept range is chunked on its own, so no chunk range spans an excluded citation section.
  const append = (to: number): void => {
    for (const span of contiguousChunkSpans(content.slice(from, to))) {
      chunks.push({ text: span.text, start: span.start + from, end: span.end + from })
    }
  }
  for (const range of omitted) {
    append(range.start)
    from = range.end
  }
  append(content.length)
  return chunks
}

function contiguousChunkSpans(content: string, marks = lineMarks(content)): readonly ChunkSpan[] {
  const chunks: ChunkSpan[] = []
  let current: Part[] = []
  let emittedUpTo = 0

  const emit = (parts: readonly Part[]): void => {
    if (parts.length === 0) return
    chunks.push(spanOf(parts))
    emittedUpTo = Math.max(emittedUpTo, parts.at(-1)?.srcEnd ?? 0)
  }

  // Splits the accumulation when it exceeds the hard limit: earlier slices are emitted and the last one stays
  // accumulated, so the chunk after an oversized paragraph still overlaps and no slice fully covered by its neighbors
  // is emitted.
  const settle = (): void => {
    const text = textOf(current)
    if (text.length <= HARD_MAX) return
    const slices = sliceOversized(text, (index) => startsAtFencedHash(current, text, index, marks))
    const toParts = (slice: Slice): Part[] =>
      subParts(current, toSource(current, slice.start, "start"), toSource(current, slice.end, "end"))
    for (const slice of slices.slice(0, -1)) emit(toParts(slice))
    const last = slices.at(-1)
    current = last === undefined ? [] : toParts(last)
  }

  for (const paragraph of splitParagraphs(content)) {
    const candidate = current.length === 0
      ? paragraph.text.length
      : textOf(current).length + JOIN.length + paragraph.text.length
    if (candidate <= TARGET) {
      current = [...current, paragraph]
      continue
    }
    if (current.length > 0) {
      const tail = tailParts(current, marks)
      // When all not-yet-emitted content lies inside the tail (a leading heading, a short paragraph), the next chunk
      // carries it; emitting it alone would add a chunk fully covered by its neighbor.
      if ((tail[0]?.srcStart ?? Number.POSITIVE_INFINITY) > firstFresh(current, emittedUpTo)) emit(current)
      current = [...tail, paragraph]
    } else {
      current = [paragraph]
    }
    settle()
  }
  if (firstFresh(current, emittedUpTo) !== Number.POSITIVE_INFINITY) emit(current)
  return chunks.filter((chunk) => chunk.text.trim().length > 0)
}

/** Chunks as plain text, the same texts as `chunkSpans`, for callers that do not need ranges. */
export function chunkText(content: string): string[] {
  return chunkSpans(content).map((chunk) => chunk.text)
}

// Advances a cursor instead of copying the rest of the text each round. Break and advance points snap to boundaries,
// and the step is at least 1 so the loop always progresses.
function sliceOversized(text: string, fencedHashAt: (index: number) => boolean): readonly Slice[] {
  if (text.length <= HARD_MAX) return [{ text, start: 0, end: text.length }]
  const urls = urlRanges(text)
  const slices: Slice[] = []
  let start = 0
  while (text.length - start > HARD_MAX) {
    const breakAt = findBreak(text, start, urls)
    slices.push(trimmedSlice(text, start, breakAt))
    const window = text.slice(start, start + HARD_MAX)
    const advance = Math.max(breakAt - start - OVERLAP, 1)
    // Snapping only moves forward (never past breakAt), so the overlap can only shrink.
    let next = start + Math.max(Math.min(snapStart(window, advance, OVERLAP), breakAt - start), 1)
    const url = urlAround(urls, next)
    if (url !== undefined) {
      next = url.start > start && breakAt - url.start <= MAX_URL_TAIL ? url.start : Math.min(url.end, breakAt)
    }
    // The next slice must not start on a fenced `#` comment line: take one more previous line, which only lengthens the
    // overlap.
    for (let guard = 0; guard < 8 && fencedHashAt(next); guard += 1) {
      const previousLine = text.lastIndexOf("\n", next - 2) + 1
      if (previousLine <= start) break
      next = previousLine
    }
    next = alignToCodePoint(text, next)
    if (next <= start) next = start + (isHighSurrogate(text.charCodeAt(start)) ? 2 : 1)
    start = next
  }
  const tail = trimmedSlice(text, start, text.length)
  if (tail.text !== "") slices.push(tail)
  return slices
}

function findBreak(text: string, start: number, urls: readonly Range[]): number {
  const window = text.slice(start, start + HARD_MAX)
  for (const pattern of BREAKS) {
    const index = window.lastIndexOf(pattern)
    if (index > HARD_MAX / 2) {
      let breakAt = index + pattern.length
      while (breakAt < window.length && CLOSERS.has(window[breakAt] ?? "")) breakAt += 1
      return start + breakAt
    }
  }
  // A long run without punctuation falls back to a word boundary, then to a hard cut at the window end. The search
  // starts at length - 1 because snapEnd treats length itself as an end that needs no snapping.
  const atWord = snapEnd(window, window.length - 1, OVERLAP)
  let cut = start + (atWord > HARD_MAX / 2 ? atWord : window.length)
  // A hard cut never lands inside a URL: it moves before the URL when possible, otherwise the whole URL goes into this
  // slice.
  const url = urlAround(urls, cut)
  if (url !== undefined) {
    if (url.start - start > HARD_MAX / 2) cut = url.start
    else if (url.end - start <= HARD_MAX) cut = url.end
  }
  return alignToCodePoint(text, cut)
}
