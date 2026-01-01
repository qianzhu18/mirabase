import { describe, expect, test } from "vitest"

import { createParserAdaptersFromEnv } from "./parsers.js"

// PDF parsing must keep page structure, so that a `pdf-region` locator can say which page a passage is on.

/**
 * Builds a minimal parsable multi-page PDF: one line of ASCII text per page, pure ASCII so offsets equal character
 * counts.
 */
function buildPdf(pageTexts: readonly string[]): Uint8Array {
  const objects = new Map<number, string>()
  const pageObject = (index: number): number => 3 + index * 2
  const contentObject = (index: number): number => 4 + index * 2
  const fontObject = 3 + pageTexts.length * 2
  objects.set(1, "<< /Type /Catalog /Pages 2 0 R >>")
  objects.set(
    2,
    `<< /Type /Pages /Kids [${pageTexts.map((_unused, index) => `${pageObject(index)} 0 R`).join(" ")}]`
      + ` /Count ${pageTexts.length} >>`,
  )
  for (const [index, text] of pageTexts.entries()) {
    objects.set(
      pageObject(index),
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]`
        + ` /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject(index)} 0 R >>`,
    )
    const stream = `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`
    objects.set(contentObject(index), `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  objects.set(fontObject, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

  let pdf = "%PDF-1.4\n"
  const offsets = new Map<number, number>()
  for (let number = 1; number <= fontObject; number += 1) {
    offsets.set(number, pdf.length)
    pdf += `${number} 0 obj\n${objects.get(number) ?? ""}\nendobj\n`
  }
  const xrefAt = pdf.length
  pdf += `xref\n0 ${fontObject + 1}\n0000000000 65535 f \n`
  for (let number = 1; number <= fontObject; number += 1) {
    pdf += `${String(offsets.get(number) ?? 0).padStart(10, "0")} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${fontObject + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

type PageRange = { readonly page: number; readonly start: number; readonly end: number }

const PAGE_TEXTS = ["ALPHA page one marker", "BRAVO page two marker", "CHARLIE page three marker"] as const

describe("parsePdf page structure", () => {
  test("three-page PDF: the text holds every page and meta records each page's range in the text", async () => {
    const parsers = createParserAdaptersFromEnv({})
    const parsed = await parsers.parsePdf({
      bytes: buildPdf([...PAGE_TEXTS]),
      filename: "three-pages.pdf",
      mime: "application/pdf",
    })

    for (const text of PAGE_TEXTS) expect(parsed.content).toContain(text)
    // The total page count field is still used by the reader and cards.
    expect(parsed.meta?.["pages"]).toBe(3)

    const ranges = parsed.meta?.["page_ranges"] as readonly PageRange[] | undefined
    expect(ranges).toBeDefined()
    expect(ranges?.map((range) => range.page)).toEqual([1, 2, 3])
    for (const [index, range] of (ranges ?? []).entries()) {
      expect(parsed.content.slice(range.start, range.end)).toContain(PAGE_TEXTS[index] as string)
      // A page's range must not include another page's text, or the page number would be wrong.
      for (const [other, text] of PAGE_TEXTS.entries()) {
        if (other === index) continue
        expect(parsed.content.slice(range.start, range.end)).not.toContain(text)
      }
    }
  })

  test("ranges are contiguous, cover the whole text and stay in bounds", async () => {
    const parsers = createParserAdaptersFromEnv({})
    const parsed = await parsers.parsePdf({
      bytes: buildPdf([...PAGE_TEXTS]),
      filename: "three-pages.pdf",
      mime: "application/pdf",
    })
    const ranges = (parsed.meta?.["page_ranges"] ?? []) as readonly PageRange[]
    let previousEnd = -1
    for (const range of ranges) {
      expect(range.start).toBeGreaterThan(previousEnd)
      expect(range.end).toBeGreaterThan(range.start)
      expect(range.end).toBeLessThanOrEqual(parsed.content.length)
      previousEnd = range.end
    }
    expect(ranges.at(-1)?.end).toBe(parsed.content.length)
  })

  test("parse output is already clean: the stage-parse cleanup is an identity transform on it", async () => {
    const parsers = createParserAdaptersFromEnv({})
    const parsed = await parsers.parsePdf({
      bytes: buildPdf([...PAGE_TEXTS]),
      filename: "three-pages.pdf",
      mime: "application/pdf",
    })
    const cleaned = parsed.content
      .replaceAll("\r\n", "\n")
      .replaceAll(String.fromCharCode(0), "")
      .replace(/\n{4,}/g, "\n\n\n")
      .trim()
    expect(cleaned).toBe(parsed.content)
  })
})
