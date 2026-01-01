/** Type names shared by location facts and the client's accepted set; independent of any validation library. */
export const LOCATOR_TYPES = [
  "heading", "text-offset", "pdf-region", "image-region", "audio-range", "dom-range",
  "pdf_page", "audio_range", "text_offset", "table_cell", "table-cell",
] as const
export type LocatorType = (typeof LOCATOR_TYPES)[number]

export type NormalizedRegion = { x: number; y: number; width: number; height: number }
export type HeadingLocator = {
  type: "heading"
  heading_path: string[]
  block_id?: string | undefined
  text_range?: { start: number; end: number } | undefined
}
export type EvidenceLocator =
  | HeadingLocator
  | TableCellLocator
  | { type: "text-offset"; start: number; end: number }
  | { type: "pdf-region"; page: number; region: NormalizedRegion }
  | { type: "image-region"; region: NormalizedRegion; orientation_degrees: 0 | 90 | 180 | 270; asset_id?: string | undefined }
  | { type: "audio-range"; start_ms: number; end_ms: number }
  | { type: "dom-range"; snapshot_hash: string; selector: string; start: number; end: number }
  | { type: "pdf_page"; page: number; region: NormalizedRegion }
  | { type: "audio_range"; start_ms: number; end_ms: number }
  /** Adds a code-point shape; the UTF-8 byte semantics of text-offset are unchanged. */
  | { type: "text_offset"; start: number; end: number }
  | { type: "table_cell"; sheet: string; row: number; column: number; column_name: string; a1: string; range?: string | undefined; header_row?: number | undefined }

export type TableCellLocator = {
  type: "table-cell"; sheet: string | null; row: number; column: number; column_letter: string;
  column_name: string | null; a1: string; range?: { start: string; end: string } | undefined; header_row: number | null
}
export type TableWindow = { sheet: string | null; sheet_index: number; row_start: number; row_end: number; col_start: number; col_end: number }

/** Project parser coordinates into the existing context wire shape. */
export function contextTableCellLocator(locator: TableCellLocator): Extract<EvidenceLocator, { type: "table_cell" }> {
  return { type: "table_cell", sheet: locator.sheet ?? "", row: locator.row, column: locator.column,
    column_name: locator.column_name ?? locator.column_letter, a1: locator.a1,
    ...(locator.range === undefined ? {} : { range: `${locator.range.start}:${locator.range.end}` }),
    ...(locator.header_row === null ? {} : { header_row: locator.header_row }) }
}
