/** A half-open UTF-16 range in the text, supplied by the caller; the chunking algorithm is not part of this package. */
export type TextSpan = { readonly start: number; readonly end: number }

// The index stage translates chunk ranges in the text into the locator columns of `chunks`.
//
// 1. Unit conversion happens only here. `chunkSpans` gives UTF-16 indices while the wire `TextOffsetLocator` is a UTF-8
//    byte range. Converting once on the write path and storing the result means retrieval never reads the full text to
//    convert.
// 2. Page numbers belong only to PDFs and scans. A pptx slide number looks like a page, but in `chunks.page` it would
//    make `locatorFor` emit a `pdf-region` for a PDF that does not exist. Office slide and sheet positions stay in
//    heading_path.

/**
 * Half-open range (UTF-16 indices) of one page in the text, written to `documents.meta.page_ranges` by the parse stage.
 */
type PageRange = { readonly page: number; readonly start: number; readonly end: number }

/**
 * Modalities that can carry page numbers. `documents.meta.modality` is written by the parser, not reported by the
 * caller.
 */
const PAGED_MODALITIES = new Set(["pdf"])

/**
 * Half-open range of a transcript segment in the text, in UTF-8 bytes (written to `documents.meta.audio_segments` by
 * the parse stage).
 *
 * The unit differs from the UTF-16 of `page_ranges` on purpose: that one is consumed before conversion to bytes, while
 * this one shares the coordinate system of `chunks.char_start/char_end` and the wire `text_range` and is compared with
 * converted byte offsets directly.
 */
type AudioSegment = {
  readonly start: number
  readonly end: number
  readonly start_ms: number
  readonly end_ms: number
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function isOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isPageRange(value: unknown): value is PageRange {
  return isRecord(value) && isOffset(value["page"]) && value["page"] >= 1 &&
    isOffset(value["start"]) && isOffset(value["end"]) && value["end"] > value["start"]
}

function isAudioSegment(value: unknown): value is AudioSegment {
  return isRecord(value) && isOffset(value["start"]) && isOffset(value["end"]) &&
    value["end"] > value["start"] && isTime(value["start_ms"]) && isTime(value["end_ms"]) &&
    value["end_ms"] > value["start_ms"]
}

export function isArrayOf<T>(value: unknown, accepts: (item: unknown) => item is T): value is T[] {
  if (!Array.isArray(value)) return false
  // for-of also visits the holes of a sparse array; every would skip them and let bad metadata fail later on read.
  for (const item of value) if (!accepts(item)) return false
  return true
}

/**
 * Audio, video and subtitles can carry a timeline. Subtitles have no player: their audio-range points at a line of the
 * text with a time prefix.
 */
const TIMED_MODALITIES = new Set(["audio", "video", "subtitle"])

export type ChunkLocatorColumns = {
  /** Half-open range in `documents.content`, in UTF-8 bytes. */
  readonly charStart: number
  readonly charEnd: number
  /** Page number (from 1). Set only for the PDF/scan modality when the chunk really falls on a page. */
  readonly page: number | null
  /**
   * Time range in milliseconds. Set only for audio, video and subtitle modalities when the chunk really falls in a
   * segment.
   */
  readonly startMs: number | null
  readonly endMs: number | null
}

/** A low surrogate cannot be a cut point: cutting there splits a character and the byte count would be wrong. */
export function alignToCodePoint(content: string, index: number): number {
  const clamped = Math.max(0, Math.min(index, content.length))
  const code = content.charCodeAt(clamped)
  return clamped > 0 && code >= 0xdc00 && code <= 0xdfff ? clamped - 1 : clamped
}

/**
 * Maps a batch of UTF-16 indices to UTF-8 byte offsets in one pass over the sorted indices, instead of slicing a prefix
 * per index (quadratic on long documents).
 */
function byteOffsets(content: string, indices: readonly number[]): ReadonlyMap<number, number> {
  const sorted = [...new Set(indices)].sort((left, right) => left - right)
  const offsets = new Map<number, number>()
  let cursor = 0
  let bytes = 0
  for (const index of sorted) {
    bytes += Buffer.byteLength(content.slice(cursor, index), "utf8")
    cursor = index
    offsets.set(index, bytes)
  }
  return offsets
}

function modalityOf(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null) return undefined
  const modality = (meta as Record<string, unknown>)["modality"]
  return typeof modality === "string" ? modality : undefined
}

export function pageRangesOf(meta: unknown): readonly PageRange[] {
  const modality = modalityOf(meta)
  if (modality === undefined || !PAGED_MODALITIES.has(modality)) return []
  const ranges: unknown = (meta as Record<string, unknown>)["page_ranges"]
  return isArrayOf(ranges, isPageRange) ? ranges : []
}

/**
 * Byte ranges of the pages, used when a share freezes a prefix by page. The whole table is validated before conversion;
 * a partial page table or a cut inside a code point is not accepted.
 */
export function pageByteRanges(content: string, meta: unknown): readonly { page: number; byte_start: number; byte_end: number }[] | null {
  const ranges = pageRangesOf(meta)
  if (ranges.length === 0) return null
  const pageCount = (meta as Record<string, unknown>)["pages"]
  if (pageCount !== undefined && pageCount !== ranges.length) return null
  let previousEnd = 0
  for (const [index, range] of ranges.entries()) {
    if (range.page !== index + 1 || range.start < previousEnd || range.end > content.length
      || content.slice(previousEnd, range.start).trim() !== ""
      || alignToCodePoint(content, range.start) !== range.start || alignToCodePoint(content, range.end) !== range.end) return null
    previousEnd = range.end
  }
  if (content.slice(previousEnd).trim() !== "") return null
  const offsets = byteOffsets(content, ranges.flatMap(range => [range.start, range.end]))
  return ranges.map(range => ({ page: range.page, byte_start: offsets.get(range.start)!, byte_end: offsets.get(range.end)! }))
}

/**
 * Transcript segments. As with page numbers, the artifact modality decides, not the presence of an audio_segments key
 * in meta: an ordinary note cannot pose as timed content. For subtitles `audio-range` scrolls to the matching time line
 * of the text; for audio and video it positions playback.
 *
 * One segment that violates the contract voids the whole list: with half a timeline some chunks would point to the
 * wrong place, which is worse than none.
 */
export function audioSegmentsOf(meta: unknown): readonly AudioSegment[] {
  const modality = modalityOf(meta)
  if (modality === undefined || !TIMED_MODALITIES.has(modality)) return []
  const container = (meta as Record<string, unknown>)["audio_segments"]
  if (typeof container !== "object" || container === null) return []
  const segments: unknown = (container as Record<string, unknown>)["segments"]
  return isArrayOf(segments, isAudioSegment) ? segments : []
}

/**
 * One row of locator columns per chunk. `meta` is `documents.meta` as stored.
 *
 * Page number and time range are decided by where the chunk starts: for a chunk that spans pages or segments this
 * states the page or second the citation starts at.
 */
export function chunkLocatorColumns(
  content: string,
  spans: readonly TextSpan[],
  meta: unknown,
): readonly ChunkLocatorColumns[] {
  const aligned = spans.map((span) => ({
    start: alignToCodePoint(content, span.start),
    end: alignToCodePoint(content, span.end),
  }))
  const offsets = byteOffsets(content, aligned.flatMap((span) => [span.start, span.end]))
  const pages = pageRangesOf(meta)
  const segments = audioSegmentsOf(meta)
  return aligned.map((span) => {
    const page = pages.find((range) => range.start <= span.start && range.end > span.start)
    const charStart = offsets.get(span.start) ?? 0
    const segment = segments.find((entry) => entry.start <= charStart && entry.end > charStart)
    return {
      charStart,
      charEnd: offsets.get(span.end) ?? 0,
      page: page?.page ?? null,
      // `chunks.start_ms/end_ms` are int32 while recognition allows fractional milliseconds: rounding outward only
      // widens the range and never cuts speech.
      startMs: segment === undefined ? null : Math.floor(segment.start_ms),
      endMs: segment === undefined ? null : Math.ceil(segment.end_ms),
    }
  })
}
