import { describe, expect, test } from "vitest"

import { chunkSpans } from "@mirabase/chunking"
import { chunkLocatorColumns } from "../src/index.js"

describe("chunkLocatorColumns", () => {
  test("ranges convert to UTF-8 bytes and slice back to exactly the chunk", () => {
    const content = `${"引用必须能准确回到原文。".repeat(30)}\n\n${"第二段落在这里。".repeat(30)}`
    const spans = chunkSpans(content)
    const columns = chunkLocatorColumns(content, spans, {})
    const bytes = Buffer.from(content, "utf8")
    expect(columns).toHaveLength(spans.length)
    for (const [index, column] of columns.entries()) {
      const span = spans[index]
      expect(column.charEnd).toBeGreaterThan(column.charStart)
      const sliced = bytes.subarray(column.charStart, column.charEnd).toString("utf8")
      expect(sliced.replace(/\s+/gu, "")).toBe((span?.text ?? "").replace(/\s+/gu, ""))
    }
  })

  test("PDF: the page number is decided by the page the chunk starts on", () => {
    const pageOne = "第一页的正文。".repeat(100)
    // The second page is long enough: the overlap tail makes its first chunk start at the end of page one (page 1);
    // later chunks start on page two.
    const pageTwo = "第二页的正文。".repeat(250)
    const content = `${pageOne}\n\n${pageTwo}`
    const meta = {
      modality: "pdf",
      pages: 2,
      page_ranges: [
        { page: 1, start: 0, end: pageOne.length },
        { page: 2, start: pageOne.length + 2, end: content.length },
      ],
    }
    const spans = chunkSpans(content)
    const columns = chunkLocatorColumns(content, spans, meta)
    expect(columns.some((column) => column.page === 1)).toBe(true)
    expect(columns.some((column) => column.page === 2)).toBe(true)
    for (const [index, column] of columns.entries()) {
      const start = spans[index]?.start ?? 0
      expect(column.page).toBe(start < pageOne.length ? 1 : 2)
    }
  })

  test("a pptx slide number is not written as a page number", () => {
    const content = `# Slide 1\n\n${"幻灯片正文。".repeat(30)}\n\n# Slide 2\n\n${"第二张的正文。".repeat(30)}`
    const meta = {
      modality: "office",
      office_format: "pptx",
      // Even when slide numbers are forced into page_ranges, they are ignored unless the modality is pdf.
      page_ranges: [{ page: 1, start: 0, end: 40 }, { page: 2, start: 40, end: content.length }],
    }
    const columns = chunkLocatorColumns(content, chunkSpans(content), meta)
    expect(columns.every((column) => column.page === null)).toBe(true)
    expect(columns.every((column) => column.charEnd > column.charStart)).toBe(true)
  })

  test("without position structure only offsets are set and no page number is made up", () => {
    const content = "普通笔记正文。".repeat(50)
    const columns = chunkLocatorColumns(content, chunkSpans(content), { modality: "text" })
    expect(columns.every((column) => column.page === null)).toBe(true)
    expect(columns.every((column) => column.charStart >= 0)).toBe(true)
  })

  test("a malformed meta does not throw and falls back to offsets only", () => {
    const content = "内容。".repeat(50)
    const spans = chunkSpans(content)
    for (const meta of [undefined, null, "nonsense", { modality: "pdf", page_ranges: "bad" }, { modality: "pdf", page_ranges: [{ page: 0, start: 5, end: 1 }] }]) {
      const columns = chunkLocatorColumns(content, spans, meta)
      expect(columns.every((column) => column.page === null)).toBe(true)
    }
  })
})
