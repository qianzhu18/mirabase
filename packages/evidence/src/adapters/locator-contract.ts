import { z } from "zod"

/** Normalized [0,1] rectangle; it must have area and stay in bounds. */
const RegionSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0).max(1),
    height: z.number().min(0).max(1),
  })
  .strict()
  .refine((region) => region.width > 0 && region.height > 0, { message: "region must have area" })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    message: "region must stay inside normalized bounds",
  })

/** Chunk-level heading locator. text_range is relative to the chunk text; its semantics are frozen. */
export const HeadingLocatorSchema = z
  .object({
    type: z.literal("heading"),
    heading_path: z.array(z.string()),
    block_id: z.string().optional(),
    text_range: z
      .object({ start: z.number().int().min(0), end: z.number().int().min(0) })
      .strict()
      .optional(),
  })
  .strict()

const TextOffsetLocatorSchema = z
  .object({ type: z.literal("text-offset"), start: z.number().int().min(0), end: z.number().int().min(0) })
  .strict()
  .refine((locator) => locator.end > locator.start, { message: "text-offset range must be non-empty" })

const PdfRegionLocatorSchema = z
  .object({ type: z.literal("pdf-region"), page: z.number().int().min(1), region: RegionSchema })
  .strict()

const ImageRegionLocatorSchema = z
  .object({
    type: z.literal("image-region"),
    asset_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u).optional(),
    region: RegionSchema,
    orientation_degrees: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  })
  .strict()

// The internal audio-range anchor (citation-resolver.ts) allows fractional milliseconds while the wire is int32. The
// projection must round explicitly; this schema rejects fractions.
const AudioRangeLocatorSchema = z
  .object({ type: z.literal("audio-range"), start_ms: z.number().int().min(0), end_ms: z.number().int().min(0) })
  .strict()
  .refine((locator) => locator.end_ms > locator.start_ms, { message: "audio range must be non-empty" })

const DomRangeLocatorSchema = z
  .object({
    type: z.literal("dom-range"),
    snapshot_hash: z.string().min(1).max(256),
    selector: z.string().min(1).max(512),
    start: z.number().int().min(0),
    end: z.number().int().min(0),
  })
  .strict()
  .refine((locator) => locator.end > locator.start, { message: "dom range must be non-empty" })

/**
 * An evidence locator is the wire projection of a canonical anchor (it mirrors the EvidenceLocator union on the
 * TypeSpec side).
 *
 * Wired types: heading (chunk-level fallback available for any modality), text-offset (offset in the document),
 * pdf-region (per PDF page; the region is the whole page when the page is known but the box is not), dom-range (web
 * paragraph anchor on the preloaded HTML snapshot), audio-range (transcript timeline from `chunks.start_ms/end_ms`),
 * image-region (OCR box and rotation). Dispatch is in `locatorFor` in `recall-evidence.ts`.
 *
 * Each type appears only for callers that declared it in locator_types; content without position structure falls back
 * to heading. text_range/start/end are always UTF-8 byte ranges; heading_path is for display only and plays no part in
 * locating.
 */
function tableAddress(value: string): { row: number; column: number } | undefined {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(value)
  if (match === null) return undefined
  let column = 0
  for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64
  const row = Number(match[2])
  return row <= 1_048_576 && column <= 16_384 ? { row, column } : undefined
}

export const TableCellLocatorSchema = z.object({
  type: z.literal("table-cell"), sheet: z.string().nullable(), row: z.number().int().min(1).max(1_048_576), column: z.number().int().min(1).max(16_384),
  column_letter: z.string().regex(/^[A-Z]+$/u), column_name: z.string().nullable(), a1: z.string().regex(/^[A-Z]+[1-9]\d*$/u),
  range: z.object({ start: z.string().regex(/^[A-Z]+[1-9]\d*$/u), end: z.string().regex(/^[A-Z]+[1-9]\d*$/u) }).strict().optional(),
  header_row: z.number().int().min(1).max(1_048_576).nullable(),
}).strict().refine((locator) => {
  const address = tableAddress(locator.a1)
  if (address?.row !== locator.row || address.column !== locator.column || locator.a1 !== `${locator.column_letter}${locator.row}`) return false
  if (locator.range === undefined) return true
  const start = tableAddress(locator.range.start), end = tableAddress(locator.range.end)
  return start !== undefined && end !== undefined && start.row <= locator.row && end.row >= locator.row &&
    start.column <= locator.column && end.column >= locator.column
}, { message: "table coordinates and range must agree and stay within worksheet bounds" })

export const EvidenceLocatorSchema = z.discriminatedUnion("type", [
  HeadingLocatorSchema,
  TextOffsetLocatorSchema,
  PdfRegionLocatorSchema,
  ImageRegionLocatorSchema,
  AudioRangeLocatorSchema,
  DomRangeLocatorSchema,
  z.object({ type: z.literal("pdf_page"), page: z.number().int().min(1), region: RegionSchema }).strict(),
  z.object({ type: z.literal("audio_range"), start_ms: z.number().int().nonnegative(), end_ms: z.number().int().nonnegative() })
    .strict().refine((value) => value.end_ms > value.start_ms),
  z.object({ type: z.literal("text_offset"), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })
    .strict().refine((value) => value.end > value.start),
  z.object({
    type: z.literal("table_cell"), sheet: z.string(), row: z.number().int().positive(), column: z.number().int().positive(),
    column_name: z.string(), a1: z.string().regex(/^[A-Z]+[1-9][0-9]*$/u),
    range: z.string().regex(/^[A-Z]+[1-9][0-9]*:[A-Z]+[1-9][0-9]*$/u).optional(), header_row: z.number().int().positive().optional(),
  }).strict(),
  TableCellLocatorSchema,
])

