import { z } from "zod"
import type { RecognizedText } from "../contracts/entry-contract.js"

const Offset = z.number().int().nonnegative().safe()
const Page = z.number().int().min(1).max(2147483647)
const PageRange = z.object({ page: Page, start: Offset, end: Offset })
const OcrLine = PageRange.extend({ order: Offset })

type TextPart = { start: number; page: number | null; text: string }
type Projection = Pick<RecognizedText, "recognized" | "text" | "pages">

/**
 * Projects only the frozen parse result. OCR `start`/`end` are UTF-8 bytes (like `chunks.char_start`/`char_end`) while
 * `page_ranges` are UTF-16 indexes; do not mix them, and do not trust the separate `text` carried on a line.
 */
export function recognizedText(content: string, meta: unknown, status: string): Projection {
  const empty = { recognized: false, text: "", pages: [] }
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return empty
  const record = meta as Record<string, unknown>
  const modality = record["modality"]
  const extractor = record["extractor"]
  if (extractor === "vision" || (modality !== undefined && modality !== "image" && modality !== "pdf")) return empty
  // Existing parsers record only modality and NRC, with no extractor, for empty images and empty scans.
  const recognized = extractor === "native-ocr" || extractor === "pdf-text+native-ocr"
    || (status === "no_recallable_content" && (modality === "image" || modality === "pdf"))
  if (!recognized) return empty
  if (content === "") return { ...empty, recognized: true }

  const ranges = z.array(PageRange).safeParse(record["page_ranges"] ?? [])
  const regions = record["ocr_regions"]
  const parsed = z.object({ lines: z.array(OcrLine) }).safeParse(regions ?? { lines: [] })
  // Corrupt position metadata must not let the text layer or descriptions leak into the OCR output.
  if (!ranges.success || !parsed.success) return { ...empty, recognized: true }
  const bytes = Buffer.from(content, "utf8")
  const lines = parsed.data.lines.toSorted((left, right) => left.start - right.start)
  let previousEnd = 0
  for (const line of lines) {
    if (line.start < previousEnd || line.end < line.start || line.end > bytes.length
      || !utf8Boundary(bytes, line.start) || !utf8Boundary(bytes, line.end)) return { ...empty, recognized: true }
    previousEnd = line.end
  }
  const pageRanges = ranges.data.toSorted((left, right) => left.start - right.start)
  previousEnd = 0
  for (const range of pageRanges) {
    if (range.start < previousEnd || range.end < range.start || range.end > content.length) return { ...empty, recognized: true }
    previousEnd = range.end
  }

  const pdf = modality === "pdf" || extractor === "pdf-text+native-ocr" || pageRanges.length > 0
  const parts: TextPart[] = []
  const byPage = new Map<number | null, TextPart>()
  for (const line of lines) {
    const text = bytes.toString("utf8", line.start, line.end)
    if (text === "") continue
    const page = pdf ? line.page : null
    const existing = byPage.get(page)
    if (existing === undefined) {
      const part = { start: line.start, page, text }
      byPage.set(page, part)
      parts.push(part)
    } else {
      existing.text += `\n${text}`
    }
  }

  if (lines.length === 0 && regions === undefined && pageRanges.length === 0 && extractor === "native-ocr") {
    parts.push({ start: 0, page: null, text: content })
  } else if (pdf && pageRanges.length > 0) {
    // The PDF assembler records `page_ranges` for both text-layer pages and structured OCR pages; plain-text OCR pieces
    // without a page number fall outside those ranges. Strip only the two-byte page separator the assembler adds; do
    // not trim user text.
    let cursor = 0
    for (const range of pageRanges) {
      appendUnpaged(parts, content, cursor, range.start, bytes)
      cursor = range.end
    }
    appendUnpaged(parts, content, cursor, content.length, bytes)
  }

  const pages = parts.toSorted((left, right) => left.start - right.start).map(({ page, text }) => ({ page, text }))
  return { recognized: true, text: pages.map((page) => page.text).join("\n\n"), pages }
}

function utf8Boundary(bytes: Buffer, offset: number): boolean {
  return offset === bytes.length || ((bytes[offset] ?? 0) & 0xc0) !== 0x80
}

function appendUnpaged(parts: TextPart[], content: string, from: number, to: number, bytes: Buffer): void {
  let start = from
  let end = to
  if (start > 0 && content.slice(start, start + 2) === "\n\n") start += 2
  if (end < content.length && content.slice(end - 2, end) === "\n\n") end -= 2
  if (end <= start) return
  const byteStart = Buffer.byteLength(content.slice(0, start), "utf8")
  const byteEnd = Buffer.byteLength(content.slice(0, end), "utf8")
  parts.push({ start: byteStart, page: null, text: bytes.toString("utf8", byteStart, byteEnd) })
}
