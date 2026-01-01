import type { Diarization, OcrBox, OcrLine, RawAsr } from './recognition.js'

export const MAX_POSITIONAL_META_ENTRIES = 2000

/** Where one OCR line lands in the text. `start`/`end` are a half-open UTF-8 byte range. */
export type OcrRegionLine = {
  readonly page: number
  readonly order: number
  readonly start: number
  readonly end: number
  readonly box: OcrBox
  /** Omitted when the provider did not report it; never fill an unknown with 0 or 1. */
  readonly confidence?: number
  readonly rotation_degrees: number
}

/** Half-open range of one page in the text, in UTF-16 indices (the contract of `ingest/chunk-locators.ts`). */
export type OcrPageRange = { readonly page: number; readonly start: number; readonly end: number }

/**
 * One piece of the assembled text. An OCR run may consist of several: a scanned PDF is sliced by page with one host
 * command call per slice, and some slices return structured output while others return only plain text.
 */
export type OcrBlock =
  | { readonly kind: "lines"; readonly lines: readonly OcrLine[] }
  /**
   * `page`: the page this whole text belongs to (a page with an intact text layer in a mixed PDF, or a single-page OCR
   * slice). Only then is it recorded in page_ranges; a multi-page plain-text fallback cannot say where each page is and
   * omits it.
   */
  | { readonly kind: "text"; readonly text: string; readonly page?: number }

export type OcrAssembly = {
  readonly content: string
  readonly lines: readonly OcrRegionLine[]
  readonly pageRanges: readonly OcrPageRange[]
  /** Present only above `MAX_POSITIONAL_META_ENTRIES`: the original number of lines. */
  readonly truncatedFrom?: number
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8")
}

/**
 * Sorts by `order` within a page and by page number across pages.
 *
 * `order` is the reading order within a page by contract. The sort is stable, so lines with equal `order` keep the
 * order the command gave.
 */
function inReadingOrder(lines: readonly OcrLine[]): readonly OcrLine[] {
  return [...lines]
    .map((line, index) => ({ line, index }))
    .sort((left, right) => {
      const page = (left.line.page ?? 0) - (right.line.page ?? 0)
      if (page !== 0) return page
      const order = left.line.order - right.line.order
      return order === 0 ? left.index - right.index : order
    })
    .map((entry) => entry.line)
}

/**
 * Assembles the text block by block and records the byte range of each line and the UTF-16 range of each page.
 *
 * Blocks are joined by `\n\n` and lines within a block by `\n`. Separators belong to no line: counting them in a range
 * would make client highlights include a line break.
 *
 * With `paged` false (images) the page number is always 1 and no page_ranges are produced: an image is one page.
 */
export function assembleOcr(blocks: readonly OcrBlock[], options: { readonly paged: boolean }): OcrAssembly {
  const lines: OcrRegionLine[] = []
  const pageSpans = new Map<number, { start: number; end: number }>()
  let content = ""
  let bytes = 0
  let units = 0

  for (const block of blocks) {
    if (content !== "") {
      content += "\n\n"
      bytes += 2
      units += 2
    }
    if (block.kind === "text") {
      const startUnit = units
      content += block.text
      bytes += byteLength(block.text)
      units += block.text.length
      if (options.paged && block.page !== undefined) {
        const span = pageSpans.get(block.page)
        pageSpans.set(block.page, { start: span?.start ?? startUnit, end: units })
      }
      continue
    }
    for (const [index, line] of inReadingOrder(block.lines).entries()) {
      if (index > 0) {
        content += "\n"
        bytes += 1
        units += 1
      }
      const start = bytes
      const startUnit = units
      content += line.text
      bytes += byteLength(line.text)
      units += line.text.length
      // Images have no pages; PDF page numbers were verified by `toPagedBlock`, so a value is present here.
      const page = options.paged ? (line.page ?? 1) : 1
      lines.push({
        page,
        order: line.order,
        start,
        end: bytes,
        box: line.box,
        ...(line.confidence === undefined ? {} : { confidence: line.confidence }),
        rotation_degrees: line.rotation_degrees,
      })
      const span = pageSpans.get(page)
      pageSpans.set(page, { start: span?.start ?? startUnit, end: units })
    }
  }

  const pageRanges = options.paged
    ? [...pageSpans.entries()]
        .map(([page, span]) => ({ page, start: span.start, end: span.end }))
        .sort((left, right) => left.page - right.page)
    : []
  return {
    content,
    lines: lines.slice(0, MAX_POSITIONAL_META_ENTRIES),
    pageRanges,
    ...(lines.length > MAX_POSITIONAL_META_ENTRIES ? { truncatedFrom: lines.length } : {}),
  }
}

/**
 * Turns the structured output of one PDF slice into a block, checking the page number of every line.
 *
 * A missing page number or one outside the slice makes the whole slice unusable (the caller falls back to plain text).
 * Substituting the slice's first page would be a guess, and a wrong page number is worse than none: `locatorFor` would
 * emit a `pdf-region` that sends the client to the wrong page.
 */
export function toPagedBlock(
  lines: readonly OcrLine[],
  slice: { readonly from: number; readonly to: number },
): { readonly kind: "lines"; readonly lines: readonly OcrLine[] } | { readonly kind: "invalid"; readonly reason: string } {
  const missing = lines.find((line) => line.page === undefined)
  if (missing !== undefined) {
    return { kind: "invalid", reason: "structured output has no page number (every line of a PDF must report its page); treated as plain text" }
  }
  const outside = lines.find((line) => (line.page ?? 0) < slice.from || (line.page ?? 0) > slice.to)
  if (outside !== undefined) {
    return {
      kind: "invalid",
      reason: `structured output page ${String(outside.page)} is outside this slice (pages ${slice.from}-${slice.to}); treated as plain text`,
    }
  }
  return { kind: "lines", lines }
}

/** Where one transcript segment lands in the text. `start`/`end` are a half-open UTF-8 byte range. */
export type AudioSegment = {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly start_ms: number
  readonly end_ms: number
  readonly speaker?: string
}

export type AudioAssembly = {
  readonly diarization?: Diarization
  readonly content: string
  readonly segments: readonly AudioSegment[]
  readonly language?: string
  /** Present only above `MAX_POSITIONAL_META_ENTRIES`: the number of segments before merging. */
  readonly mergedFrom?: number
}

/**
 * Above the limit, adjacent segments are merged into coarser ranges instead of truncating the tail.
 *
 * Truncation would leave the later chunks of a long recording without any time code. Merging only coarsens: every
 * sentence still falls in some range, the time range is the union, and the client lands at most a few sentences early.
 * The speaker is kept only when all merged segments agree.
 */
function mergeSegments(segments: readonly AudioSegment[]): readonly AudioSegment[] {
  if (segments.length <= MAX_POSITIONAL_META_ENTRIES) return segments
  const size = Math.ceil(segments.length / MAX_POSITIONAL_META_ENTRIES)
  const merged: AudioSegment[] = []
  for (let from = 0; from < segments.length; from += size) {
    const group = segments.slice(from, from + size)
    const first = group[0]
    const last = group.at(-1)
    if (first === undefined || last === undefined) continue
    const speaker = group.every((segment) => segment.speaker !== undefined && segment.speaker === first.speaker)
      ? first.speaker
      : undefined
    merged.push({
      id: group.length === 1 ? first.id : `${first.id}..${last.id}`,
      start: first.start,
      end: last.end,
      start_ms: Math.min(...group.map((segment) => segment.start_ms)),
      end_ms: Math.max(...group.map((segment) => segment.end_ms)),
      ...(speaker === undefined ? {} : { speaker }),
    })
  }
  return merged
}

/**
 * Joins segments into the text and records the byte range of each segment.
 *
 * No `# Audio Xms-Yms` heading lines are inserted into the text: downstream could only recover that structure by regex,
 * chunking would split it, and the heading locator would take it for a real heading. The timeline goes in
 * `documents.meta.audio_segments`; the text holds only the transcript.
 *
 * `words` is accepted and dropped: `RawAsrSchema` validates it, but nothing consumes it and storing it would inflate
 * meta by an order of magnitude.
 */
export function assembleAudio(raw: RawAsr): AudioAssembly {
  const segments: AudioSegment[] = []
  let content = ""
  let bytes = 0
  for (const [index, segment] of raw.segments.entries()) {
    if (index > 0) {
      content += "\n"
      bytes += 1
    }
    const start = bytes
    content += segment.text
    bytes += byteLength(segment.text)
    segments.push({
      id: segment.id,
      start,
      end: bytes,
      start_ms: segment.start_ms,
      end_ms: segment.end_ms,
      ...(segment.speaker === undefined ? {} : { speaker: segment.speaker }),
    })
  }
  return {
    content,
    segments: mergeSegments(segments),
    ...(raw.diarization === undefined ? {} : { diarization: raw.diarization }),
    ...(raw.language === undefined ? {} : { language: raw.language }),
    ...(segments.length > MAX_POSITIONAL_META_ENTRIES ? { mergedFrom: segments.length } : {}),
  }
}

/** Shape of `documents.meta.ocr_regions`. */
export function ocrRegionsMeta(assembly: OcrAssembly): Record<string, unknown> {
  return {
    lines: assembly.lines,
    ...(assembly.truncatedFrom === undefined ? {} : { truncated_from: assembly.truncatedFrom }),
  }
}

/** Shape of `documents.meta.audio_segments`. */
export function audioSegmentsMeta(assembly: AudioAssembly): Record<string, unknown> {
  return {
    ...(assembly.language === undefined ? {} : { language: assembly.language }),
    segments: assembly.segments,
    ...(assembly.diarization === undefined ? {} : { diarization: assembly.diarization }),
    ...(assembly.mergedFrom === undefined ? {} : { merged_from: assembly.mergedFrom }),
  }
}
