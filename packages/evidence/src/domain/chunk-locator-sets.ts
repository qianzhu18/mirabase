import {
  alignToCodePoint, audioSegmentsOf, chunkLocatorColumns, isArrayOf, isOffset, isRecord, pageRangesOf,
  type ChunkLocatorColumns, type TextSpan,
} from "./chunk-locators.js"
import type { EvidenceLocator, NormalizedRegion } from "./locator-types.js"

type OcrLine = {
  readonly page: number
  readonly start: number
  readonly end: number
  readonly box: NormalizedRegion
  readonly rotation_degrees: number
  readonly asset_id?: string
}
type DomBlock = {
  readonly selector: string
  readonly start: number
  readonly end: number
  readonly text_bytes: number
}

export type ChunkLocatorSet = {
  readonly columns: ChunkLocatorColumns
  /**
   * All real locations with their document byte ranges; callers select every location of the same precision from the
   * declared set.
   */
  readonly locations: readonly EvidenceLocator[]
}

const WHOLE_PAGE: NormalizedRegion = { x: 0, y: 0, width: 1, height: 1 }
const overlaps = (start: number, end: number, rangeStart: number, rangeEnd: number): boolean =>
  start < rangeEnd && end > rangeStart
const sourceOrder = (left: TextSpan, right: TextSpan): number => left.start - right.start || left.end - right.end

/**
 * Lines that hold only a Markdown image (UTF-8 byte ranges).
 *
 * Article extraction may insert a cover image as `![](url)` at the top of the text. That line has no DOM text block, so
 * the coverage check would find bytes without a location and drop dom-range for the whole first chunk. An image line
 * has no text to highlight and is exempt.
 */
const IMAGE_ONLY_LINE = /^[ \t]*!\[[^\]\n]*\]\([^()\s]+(?:[ \t]+"[^"\n]*")?\)[ \t]*$/gmu

function imageOnlyLines(content: string): readonly TextSpan[] {
  const lines: TextSpan[] = []
  let cursor = 0
  let bytes = 0
  for (const match of content.matchAll(IMAGE_ONLY_LINE)) {
    bytes += Buffer.byteLength(content.slice(cursor, match.index), "utf8")
    const length = Buffer.byteLength(match[0], "utf8")
    lines.push({ start: bytes, end: bytes + length })
    bytes += length
    cursor = match.index + match[0].length
  }
  return lines
}

/** Empty separators need no box; every non-whitespace byte must have a location. */
function coversText(bytes: Buffer, start: number, end: number, ranges: readonly TextSpan[]): boolean {
  let cursor = start
  for (const range of ranges) {
    if (range.end <= cursor || range.start >= end) continue
    if (range.start > cursor && bytes.subarray(cursor, Math.min(range.start, end)).toString("utf8").trim() !== "") return false
    cursor = Math.max(cursor, Math.min(range.end, end))
  }
  return bytes.subarray(cursor, end).toString("utf8").trim() === ""
}

function isRegion(value: unknown): value is NormalizedRegion {
  if (!isRecord(value)) return false
  const { x, y, width, height } = value
  return typeof x === "number" && Number.isFinite(x) && x >= 0 &&
    typeof y === "number" && Number.isFinite(y) && y >= 0 &&
    typeof width === "number" && Number.isFinite(width) && width > 0 &&
    typeof height === "number" && Number.isFinite(height) && height > 0 &&
    x + width <= 1 && y + height <= 1
}

function isOcrLine(value: unknown): value is OcrLine {
  return isRecord(value) && isOffset(value["page"]) && value["page"] >= 1 &&
    isOffset(value["start"]) && isOffset(value["end"]) && value["end"] > value["start"] &&
    isRegion(value["box"]) && isOffset(value["rotation_degrees"]) && value["rotation_degrees"] < 360 &&
    (value["asset_id"] === undefined || (typeof value["asset_id"] === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value["asset_id"])))
}

function isDomBlock(value: unknown): value is DomBlock {
  return isRecord(value) && typeof value["selector"] === "string" &&
    value["selector"].length > 0 && value["selector"].length <= 512 &&
    isOffset(value["start"]) && isOffset(value["end"]) && value["end"] > value["start"] &&
    isOffset(value["text_bytes"]) && value["text_bytes"] > 0
}

function orientation(value: number): 0 | 90 | 180 | 270 | undefined {
  return value === 0 || value === 90 || value === 180 || value === 270 ? value : undefined
}

/**
 * The complete location sets of a batch of chunks, saved by the index stage in the same transaction as the text.
 * Byte conversion happens once for the batch; here only ranges are intersected. Multiple pages, segments or DOM
 * elements stay separate and are never merged into a cross-page rectangle or a time range spanning a pause.
 */
export function chunkLocatorSets(content: string, spans: readonly TextSpan[], meta: unknown): readonly ChunkLocatorSet[] {
  return createChunkLocatorResolver(content, meta)(spans)
}

/**
 * Reuses the document bytes and location tables across the read path's repeated sentence-level trimming, instead of
 * copying and parsing the full text each time.
 */
export function createChunkLocatorResolver(content: string, meta: unknown): (spans: readonly TextSpan[]) => readonly ChunkLocatorSet[] {
  const bytes = Buffer.from(content, "utf8")
  const validByteRange = (range: TextSpan): boolean => range.end <= bytes.length &&
    (bytes[range.start] === undefined || ((bytes[range.start] ?? 0) & 0xc0) !== 0x80) &&
    (bytes[range.end] === undefined || ((bytes[range.end] ?? 0) & 0xc0) !== 0x80)
  const rawPages = pageRangesOf(meta)
  const pages = rawPages.every((page) => page.end <= content.length &&
    alignToCodePoint(content, page.start) === page.start && alignToCodePoint(content, page.end) === page.end)
    ? [...rawPages].sort(sourceOrder) : []
  const pageColumns = chunkLocatorColumns(content, pages, undefined)
  const rawSegments = audioSegmentsOf(meta)
  const segments = rawSegments.every(validByteRange) ? [...rawSegments].sort(sourceOrder) : []
  const record = isRecord(meta) ? meta : {}
  const ocr = record["ocr_regions"]
  const lines = isRecord(ocr) && isArrayOf(ocr["lines"], isOcrLine) && ocr["lines"].every(validByteRange)
    ? [...ocr["lines"]].sort(sourceOrder) : []
  const dom = record["dom_anchor"]
  const snapshot = isRecord(dom) && typeof dom["snapshot_hash"] === "string" &&
    dom["snapshot_hash"].length > 0 && dom["snapshot_hash"].length <= 256 ? dom["snapshot_hash"] : undefined
  const blocks = snapshot !== undefined && isRecord(dom) && isArrayOf(dom["blocks"], isDomBlock) && dom["blocks"].every(validByteRange)
    ? [...dom["blocks"]].sort(sourceOrder) : []
  const images = blocks.length === 0 ? [] : imageOnlyLines(content)

  return (spans) => chunkLocatorColumns(content, spans, meta).map((column, index) => {
    const locations: EvidenceLocator[] = []
    const span = spans[index]
    if (span === undefined) throw new Error("chunk location cardinality mismatch")
    const intersectsBytes = (range: { readonly start: number; readonly end: number }): boolean =>
      overlaps(column.charStart, column.charEnd, range.start, range.end)
    const chunkBlocks = blocks.filter(intersectsBytes)
    const domCoverage = [...chunkBlocks, ...images.filter(intersectsBytes)].sort(sourceOrder)
    for (const block of coversText(bytes, column.charStart, column.charEnd, domCoverage) ? chunkBlocks : []) {
      if (snapshot === undefined) throw new Error("DOM snapshot identity missing")
      // Markdown and element text do not share offsets: cite the whole element instead of guessing a character mapping.
      locations.push({ type: "dom-range", snapshot_hash: snapshot, selector: block.selector, start: 0, end: block.text_bytes })
    }
    const chunkLines = lines.filter(intersectsBytes)
    if (record["modality"] === "image" && chunkLines.every((line) => orientation(line.rotation_degrees) !== undefined) &&
      coversText(bytes, column.charStart, column.charEnd, chunkLines)) {
      for (const line of chunkLines) {
        const angle = orientation(line.rotation_degrees)
        if (angle !== undefined) locations.push({ type: "image-region", region: { ...line.box }, orientation_degrees: angle,
          ...(line.asset_id === undefined ? {} : { asset_id: line.asset_id }) })
      }
    }
    const spanStart = alignToCodePoint(content, span.start)
    const spanEnd = alignToCodePoint(content, span.end)
    const chunkPages = pages.flatMap((page, pageIndex) => {
      const pageColumn = pageColumns[pageIndex]
      return pageColumn !== undefined && overlaps(spanStart, spanEnd, page.start, page.end)
        ? [{ page: page.page, start: pageColumn.charStart, end: pageColumn.charEnd }] : []
    })
    for (const page of coversText(bytes, column.charStart, column.charEnd, chunkPages) ? chunkPages : []) {
      const regions = chunkLines.filter((line) => line.page === page.page && overlaps(line.start, line.end, page.start, page.end))
      if (regions.length === 0 || regions.some((line) => orientation(line.rotation_degrees) !== 0) ||
        !coversText(bytes, Math.max(column.charStart, page.start), Math.min(column.charEnd, page.end), regions)) {
        // PDF has no rotation field; page-level fallback is the only honest mapping for rotated or incomplete OCR.
        locations.push({ type: "pdf-region", page: page.page, region: { ...WHOLE_PAGE } })
      }
      else for (const line of regions) locations.push({ type: "pdf-region", page: page.page, region: { ...line.box } })
    }
    const chunkSegments = segments.filter(intersectsBytes)
    for (const segment of coversText(bytes, column.charStart, column.charEnd, chunkSegments) ? chunkSegments : []) {
      locations.push({ type: "audio-range", start_ms: Math.floor(segment.start_ms), end_ms: Math.ceil(segment.end_ms) })
    }
    if (column.charEnd > column.charStart) {
      locations.push({ type: "text-offset", start: column.charStart, end: column.charEnd })
    }
    // Several OCR lines or repeated page segments may report the same real location; it is emitted once, in reading
    // order.
    const unique = new Map(locations.map((location) => [JSON.stringify(location), location]))
    return { columns: column, locations: [...unique.values()] }
  })
}
