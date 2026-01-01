import { describe, expect, expectTypeOf, test } from "vitest"
import type { z } from "zod"
import { blockTextRange, chunkLocatorColumns, EvidenceLocatorSchema, locatorFor, type EvidenceLocator } from "../src/index.js"

describe("write/read locator rules", () => {
  test("wire adapter output and domain locator types agree", () => {
    expectTypeOf<z.output<typeof EvidenceLocatorSchema>>().toEqualTypeOf<EvidenceLocator>()
  })
  test("full byte ranges of Chinese and emoji text are recovered exactly, and no UTF-16 offsets are emitted", () => {
    const text = "甲🌱乙\n知识"
    const [column] = chunkLocatorColumns(text, [{ start: 1, end: 4 }], {})
    expect(column).toBeDefined()
    if (column === undefined) throw new Error("missing locator")
    expect(column.charStart).toBe(3)
    expect(column.charEnd).toBe(10)
    const snippet = Buffer.from(text).subarray(column.charStart, column.charEnd).toString("utf8")
    expect(snippet).toBe("🌱乙")
    expect(blockTextRange(snippet)).toEqual({ start: 0, end: 7 })
    const source = { chunk_id: "chk_emoji", text: snippet, locator: { ...column, modality: "text", dom: null, region: null } }
    expect(locatorFor(source, new Set(["heading", "text-offset"]))).toEqual({ type: "text-offset", start: 3, end: 10 })
    expect(locatorFor(source, new Set(["heading"]))).toEqual({ type: "heading", block_id: "chk_emoji", heading_path: [], text_range: { start: 0, end: 7 } })
  })

  test.each([
    { type: "text-offset", start: 4, end: 4 },
    { type: "audio-range", start_ms: 2000, end_ms: 1999 },
    { type: "pdf-region", page: 0, region: { x: 0, y: 0, width: 1, height: 1 } },
    { type: "pdf-region", page: 1, region: { x: 0.8, y: 0, width: 0.3, height: 1 } },
    { type: "image-region", region: { x: 0, y: 0, width: 1, height: 1 }, orientation_degrees: 45 },
    { type: "dom-range", snapshot_hash: "snap", selector: "p", start: 0, end: 0 },
  ])("rejects an invalid wire location: %j", (locator) => {
    expect(EvidenceLocatorSchema.safeParse(locator).success).toBe(false)
  })

  test.each([undefined, null, "0", -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "malformed parser offsets reject the whole metadata array: %s", (invalid) => {
      const content = "中文🌱"
      const spans = [{ start: 0, end: content.length }]
      const pages = [{ page: 1, start: 0, end: 2 }, { page: 2, start: invalid, end: 10 }]
      expect(chunkLocatorColumns(content, spans, { modality: "pdf", page_ranges: pages })[0]?.page).toBeNull()
      const segments = [{ start: 0, end: 3, start_ms: 0, end_ms: 100 }, { start: invalid, end: 10, start_ms: 100, end_ms: 200 }]
      expect(chunkLocatorColumns(content, spans, { modality: "audio", audio_segments: { segments } })[0]?.startMs).toBeNull()
    },
  )

  test("sparse parser arrays are rejected before location lookup", () => {
    const ranges = new Array<unknown>(2)
    ranges[1] = { page: 1, start: 0, end: 3 }
    const columns = chunkLocatorColumns("abc", [{ start: 0, end: 3 }], { modality: "pdf", page_ranges: ranges })
    expect(columns[0]?.page).toBeNull()
  })
})


test.each([
  { row: 1048577 }, { column: 16385 }, { a1: "A9" }, { column_letter: "C" },
  { range: { start: "D4", end: "A1" } }, { range: { start: "XFE1", end: "XFE2" } },
])("table locator rejects inconsistent or out-of-sheet coordinates: %j", change => {
  expect(EvidenceLocatorSchema.safeParse({ type: "table-cell", sheet: null, row: 2, column: 2, column_letter: "B", column_name: null, a1: "B2", header_row: null, ...change }).success).toBe(false)
})
