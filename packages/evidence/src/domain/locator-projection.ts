import type { ChunkLocatorFacts, EvidenceLocationSource } from "./locator-facts.js"
import { atxHeading } from "./atx-heading.js"
import { contextTableCellLocator, type EvidenceLocator, type LocatorType } from "./locator-types.js"

const FENCE = /^ {0,3}(?:`{3,}|~{3,})/

/**
 * Region used when the page is known but the layout box is not: the whole page.
 *
 * `PdfRegionLocatorSchema` requires a region with area, and a text-layer PDF yields only a page number. The whole page
 * is the honest upper bound; a made-up small box would put the reader's highlight in the wrong place.
 */
const WHOLE_PAGE = { x: 0, y: 0, width: 1, height: 1 } as const

type HeadingFrame = { readonly level: number; readonly title: string }

/**
 * Markdown heading path of the chunk itself.
 *
 * Only the chunk is examined, never earlier chunks: looking back would mean searching the chunk text in the document,
 * which can silently misplace. Without an ATX heading in the chunk the result is an empty array.
 *
 * Skipped levels (`#` straight to `###`) are not padded: the stack pops by level, and a padded empty title would look
 * like a real level.
 *
 * The path is the section the chunk starts in: it consists only of the headings before the first line of content,
 * because the chunk's locators (`text-offset` start, page, time range) are decided by its start. When a chunk starts in
 * the middle of a section, that section's heading is in the previous chunk and the path is empty. A heading at the end
 * of a chunk with no content after it never enters the path; a chunk with only headings keeps all of them.
 *
 * A `#` line inside a fenced code block (`` ` or ~~~) is a code comment, not a heading; fenced content counts as
 * content.
 * The path is computed at retrieval time, so stored chunks need no re-chunking.
 */
export function headingPath(text: string): readonly string[] {
  const stack: HeadingFrame[] = []
  for (const line of text.split(/\r\n|\r|\n/)) {
    // The opening fence line is content: the code block starts here and its `#` lines cannot be headings.
    if (FENCE.test(line)) break
    const heading = atxHeading(line)
    if (heading === undefined) {
      if (line.trim() !== "") break
      continue
    }
    while ((stack.at(-1)?.level ?? 0) >= heading.level) stack.pop()
    stack.push(heading)
  }
  return stack.map((frame) => frame.title)
}

/**
 * Range within the chunk, in UTF-8 bytes (the wire must work across languages).
 *
 * A heading locator cites the whole chunk, so the range is always [0, byte length of the chunk): the same bytes as
 * `snippet`. The chunk's position in the document is expressed by `text-offset` (`chunks.char_start/char_end`,
 * migration 0040), not here.
 */
export function blockTextRange(text: string): { readonly start: number; readonly end: number } {
  return { start: 0, end: Buffer.byteLength(text, "utf8") }
}

/**
 * Chunk-level fallback, available for any modality, which is why `locator_types` must include heading.
 *
 * A caller that declared a precise type and still receives heading knows the content has no position structure yet; it
 * does not mean the position equals the whole chunk.
 */
function headingLocator(hit: EvidenceLocationSource): EvidenceLocator {
  return {
    type: "heading",
    heading_path: [...headingPath(hit.text)],
    block_id: hit.chunk_id,
    text_range: blockTextRange(hit.text),
  }
}

/** The wire `orientation_degrees` accepts only these four values; recognition allows 0–359. */
const WIRE_ORIENTATIONS = new Set([0, 90, 180, 270])

type UsableRegion = {
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly orientation: 0 | 90 | 180 | 270
}

/**
 * Turns region facts into a region that is safe on the wire. If either check fails, the chunk is treated as having no
 * region and the next level is tried:
 *
 * 1. The box must have area and stay in bounds (the hard constraint of `RegionSchema`); an invalid region would fail
 *    response validation after the query has already run.
 * 2. The orientation must be exactly 0/90/180/270. It is not snapped: a skewed highlight is worse than none.
 */
function usableRegion(region: ChunkLocatorFacts["region"]): UsableRegion | undefined {
  if (region === null || region === undefined) return undefined
  const { box, orientationDegrees } = region
  if (!(box.width > 0 && box.height > 0)) return undefined
  if (box.x < 0 || box.y < 0 || box.x + box.width > 1 || box.y + box.height > 1) return undefined
  if (!WIRE_ORIENTATIONS.has(orientationDegrees)) return undefined
  return { box, orientation: orientationDegrees as 0 | 90 | 180 | 270 }
}

/**
 * Dispatches the locator by content modality.
 *
 * The order is precision: web paragraph > image OCR region > PDF page > audio/video time > document offset >
 * chunk-level heading. Each level requires both that the caller declared the type and that the chunk has that position
 * fact; otherwise the next level is tried, ending at heading. A position is never made up.
 *
 * `pdf-region` and `image-region` also require a matching modality: a value in the `page` column does not make it a PDF
 * page, and a `region` value does not mean the content has an original image (see `ChunkLocatorFacts`).
 */
export function locatorFor(hit: EvidenceLocationSource, declared: ReadonlySet<LocatorType>): EvidenceLocator {
  const facts = hit.locator
  if (facts === undefined) return headingLocator(hit)

  const dom = facts.dom
  if (dom !== null && dom.textBytes > 0 && declared.has("dom-range")) {
    return {
      type: "dom-range",
      snapshot_hash: dom.snapshotHash,
      selector: dom.selector,
      start: 0,
      end: dom.textBytes,
    }
  }
  const region = usableRegion(facts.region)
  if (facts.modality === "image" && region !== undefined && declared.has("image-region")) {
    return { type: "image-region", region: region.box, orientation_degrees: region.orientation }
  }
  if (facts.page !== null && facts.page >= 1 && facts.modality === "pdf" && declared.has("pdf-region")) {
    // A scan uses its real layout box; a text-layer PDF knows only the page and falls back to the whole page.
    return { type: "pdf-region", page: facts.page, region: region?.box ?? WHOLE_PAGE }
  }
  const { startMs, endMs } = facts
  if (startMs !== null && endMs !== null && endMs > startMs && declared.has("audio-range")) {
    // Internal anchors allow fractional milliseconds and the wire is int32: rounding outward only widens the range.
    return { type: "audio-range", start_ms: Math.floor(startMs), end_ms: Math.ceil(endMs) }
  }
  const { charStart, charEnd } = facts
  if (charStart !== null && charEnd !== null && charEnd > charStart && declared.has("text-offset")) {
    return { type: "text-offset", start: charStart, end: charEnd }
  }
  return headingLocator(hit)
}

/** All real regions of the same precision. The primary locator is the first item and does not replace the full set. */
export function locatorsFor(
  source: EvidenceLocationSource,
  declared: ReadonlySet<LocatorType>,
  recordedLocations?: readonly EvidenceLocator[],
): readonly EvidenceLocator[] {
  if (recordedLocations === undefined) return [locatorFor(source, declared)]
  const table = recordedLocations.find((location) => location.type === "table-cell")
  if (table !== undefined && !declared.has("table-cell")) return declared.has("table_cell")
    ? [contextTableCellLocator(table)]
    : [{ ...headingLocator(source), type: "heading", heading_path: table.sheet === null ? [] : [`Sheet ${table.sheet}`] }]
  const precision: readonly LocatorType[] = ["table_cell", "table-cell", "dom-range", "image-region", "pdf_page", "pdf-region", "audio_range", "audio-range", "text_offset", "text-offset", "heading"]
  for (const kind of precision) {
    if (!declared.has(kind)) continue
    const locations = recordedLocations.filter((location) => location.type === kind)
    if (locations.length > 0) return locations
  }
  return [headingLocator(source)]
}
