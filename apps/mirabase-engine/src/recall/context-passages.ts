import { contextTableCellLocator, headingPath, type EvidenceLocator } from "@mirabase/evidence"
import type { ChunkHit } from "./chunk-hit.js"
import { contextSourceIndex } from "./context-source-index.js"

export type ContextPassage = {
  readonly hit: ChunkHit
  readonly text: string
  readonly start?: number
  readonly end?: number
  readonly chunkIds?: readonly string[]
  /**
   * On a passage merged from several chunks (`deduplicateContext`): where the best-scored chunk's own passage starts,
   * as an offset in the source like `start`. The merged passage is ranked by that chunk's score, so when it has to be
   * trimmed, per-source packing keeps the part that starts there (`packContext`). Absent on an unmerged passage.
   */
  readonly anchorStart?: number
}

/**
 * Chunking may rewrite paragraph whitespace; this goes back to the verbatim source by the recorded range and takes
 * whole sentences only.
 */
export function contextPassages(hits: readonly ChunkHit[]): ContextPassage[] {
  return hits.map((hit) => {
    // A table parser's evidence unit is already header plus matched rows. It may span source ranges and must not be
    // replaced by a slice of the whole table.
    if (hit.evidence?.locators.some((locator) => locator.type === "table_cell" || locator.type === "table-cell") === true) return { hit, text: hit.text }
    const content = hit.context?.content
    const from = hit.locator?.charStart
    const to = hit.locator?.charEnd
    if (content === undefined || from == null || to == null) return { hit, text: hit.text }
    const index = contextSourceIndex(hit.context!)
    const bytes = index.bytes
    if (from < 0 || to > bytes.length || to <= from || (bytes[from]! & 0xc0) === 0x80 || (bytes[to]! & 0xc0) === 0x80) return { hit, text: hit.text }
    const start = index.utf16AtByte(from)
    const end = index.utf16AtByte(to)
    const ranges = index.sentences
    // Half sentences at the chunk edges are not cut off but extended to the full sentence; a sentence too large to fit
    // is omitted whole.
    const first = ranges.find((part) => part.end > start)
    const last = ranges.findLast((part) => part.start < end)
    const spanStart = first?.start ?? start
    const spanEnd = last?.end ?? end
    return { hit, text: content.slice(spanStart, spanEnd), start: spanStart, end: spanEnd }
  })
}

const SENTENCES = new Intl.Segmenter("und", { granularity: "sentence" })

/**
 * The first sentence of a passage, used to match a returned item back to its hit. Packing trims only at sentence
 * boundaries, so if any part of a hit is returned, this sentence is in it.
 */
export function firstSentence(text: string): string {
  const first = [...SENTENCES.segment(text)][0]?.segment.trim()
  return first === undefined || first === "" ? text.trim() : first
}

/** Recomputes locators after trimming; the whole chunk's PDF pages and audio timeline no longer apply. */
export function contextLocations(passage: ContextPassage, text: string): EvidenceLocator[] {
  const { hit, start } = passage
  const content = hit.context?.content
  const table = hit.evidence?.locators.flatMap((locator) => locator.type === "table_cell" ? [locator]
    : locator.type === "table-cell" ? [contextTableCellLocator(locator)] : []) ?? []
  const locations: EvidenceLocator[] = [...table]
  if (content !== undefined && start !== undefined) {
    const end = start + text.length
    const index = contextSourceIndex(hit.context!)
    const recorded = index.locate([{ start, end }])[0]?.locations ?? []
    for (const locator of recorded) {
      if (locator.type === "pdf-region") locations.push({ ...locator, type: "pdf_page" })
      else if (locator.type === "audio-range") locations.push({ ...locator, type: "audio_range" })
      else if (locator.type !== "text-offset") locations.push(locator)
    }
    locations.push({ type: "text_offset", start: index.codePointAt(start), end: index.codePointAt(end) })
  }
  if (locations.length === 0) locations.push({ type: "heading", heading_path: [...headingPath(text)], block_id: hit.chunk_id,
    text_range: { start: 0, end: Buffer.byteLength(text) } })
  return locations
}
