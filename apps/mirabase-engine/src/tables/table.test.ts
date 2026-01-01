import { expect, test } from "vitest"
import { parseTextFile } from "../adapters/parsers.js"
import { tableChunks } from "./chunks.js"
import { narrowTableLocator, tableSnippet, wholeSheetSnippet } from "./locator.js"
import { readTableWindow } from "./read.js"
import { TableMetadataSchema } from "./model.js"
import { EvidenceLocatorSchema, locatorsFor } from "@mirabase/evidence"

function sales() {
  const parsed = parseTextFile({ filename: "sales.csv", mime: "text/csv", bytes: Buffer.from("地区,销售额,备注\n北京,1234,热销\n上海,456,待补") })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  const grid = parsed.tableGrids![0]!
  return { parsed, sheet, grid, window: { sheet: null, sheet_index: 0, row_start: 2, row_end: 3, col_start: 1, col_end: 3 } }
}
test.each([
  ["B3", "B3", undefined], ["销售!B3", "B3", undefined], ["第 3 行的销售额", "B3", undefined],
  ["row 3 销售额", "B3", undefined], ["行 3 销售额", "B3", undefined], ["北京的销售额是多少", "B2", undefined],
  ["第 3 行", "A3", { start: "A3", end: "C3" }], ["不相关", "A2", { start: "A2", end: "C3" }],
])("deterministic narrowing: %s", (query, a1, range) => {
  const { sheet, grid, window } = sales()
  if (query.includes("!")) { sheet.name = "销售"; grid.sheet = "销售" }
  const locator = narrowTableLocator(query, sheet, grid, { ...window, sheet: sheet.name })
  expect(locator.a1).toBe(a1)
  expect(locator.range).toEqual(range)
  expect(EvidenceLocatorSchema.parse(locator)).toEqual(locator)
  expect(tableSnippet(sheet, grid, locator).split("\n").length).toBeLessThanOrEqual(5)
})
test("undeclared table cells fall back to a sheet heading even if text-offset is accepted", () => {
  const { sheet, grid, window } = sales()
  sheet.name = "销售"
  const locator = narrowTableLocator("北京", sheet, grid, window)
  expect(locatorsFor({ text: "body", chunk_id: "c" }, new Set(["heading", "text-offset"]), [locator, { type: "text-offset", start: 0, end: 10 }])).toEqual([{ type: "heading", heading_path: ["Sheet 销售"], block_id: "c", text_range: { start: 0, end: 4 } }])
})
test("table windows repeat headers, preserve complete rows and original row ranges", () => {
  const { parsed } = sales()
  const chunks = tableChunks(parsed.content, parsed.meta, 35)!
  expect(chunks).toHaveLength(2)
  expect(chunks.map((chunk) => chunk.table.row_start)).toEqual([2, 3])
  expect(chunks[1]?.text).toBe("| 行 | 地区 | 销售额 | 备注 |\n| --- | --- | --- | --- |\n| 3 | 上海 | 456 | 待补 |")
  expect(tableChunks("普通文本", {})).toBeUndefined()
})
test("grid reads select rows/cells/ranges with 5000-cell pagination", () => {
  const { sheet, grid } = sales()
  expect(readTableWindow(sheet, grid, { cell: "B2" }).rows).toEqual([{ row: 2, cells: [{ column: 2, a1: "B2", raw: 1234, display: "1234", type: "number" }] }])
  expect(readTableWindow(sheet, grid, { row: 3 }).rows).toHaveLength(1)
  expect(readTableWindow(sheet, grid, { range: "B2:C3" }).rows[0]?.cells.map((cell) => cell.a1)).toEqual(["B2", "C2"])
  const rows = Array.from({ length: 3000 }, (_, i): [number, [number, number, string, "number"][]] => [i + 1, [[1, i, String(i), "number"], [2, i, String(i), "number"], [3, i, String(i), "number"]]])
  const page = readTableWindow({ ...sheet, row_count: 3000 }, { sheet: null, rows }, { range: "A1:C3000" })
  expect(page.rows.reduce((n, row) => n + row.cells.length, 0)).toBeLessThanOrEqual(5000)
  expect(page.next_range).toBe("A1667:C3000")
  expect(() => readTableWindow(sheet, grid, { range: "C3:A1" })).toThrow("Invalid A1 range")
})

test("the default 200-row page links to the rest of the original sheet", () => {
  const { sheet, grid } = sales()
  expect(readTableWindow({ ...sheet, row_count: 3000 }, grid).next_range).toBe("A201:C3000")
})

test.each(["B2:C3", "$b$2:$c$3"])("merged cells expose canonical A1 ranges on their anchor and covered cells: %s", (merge) => {
  const { sheet, grid } = sales()
  const merged = { ...sheet, merges: [merge] }
  expect(readTableWindow(merged, grid, { cell: "B2" }).rows[0]?.cells[0]).toMatchObject({ a1: "B2", raw: 1234, merge: "B2:C3" })
  const result = readTableWindow(merged, grid, { cell: "C3" })
  expect(result.rows[0]?.cells).toEqual([{ column: 3, a1: "C3", raw: 1234, display: "1234", type: "number", merge: "B2:C3" }])
})


test("an explicit merged address resolves through its indexed anchor and renders the requested row", () => {
  const { sheet, grid, window } = sales()
  sheet.merges = ["B2:B5"]
  const locator = narrowTableLocator("B5", sheet, grid, window)
  expect(locator.a1).toBe("B5")
  expect(tableSnippet(sheet, grid, locator)).toBe("| 行 | 地区 | 销售额 | 备注 |\n| --- | --- | --- | --- |\n| 5 |  | 1234 |  |")
})


test.each(["csv", "tsv"])("%s grid reads expose a single unnamed sheet for the switcher", format => {
  const parsed = parseTextFile({ filename: `sales.${format}`, mime: "text/plain", bytes: Buffer.from("地区,金额\n北京,1234") })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  expect(readTableWindow(sheet, parsed.tableGrids![0]!, { cell: "B2" }).sheets).toEqual([{ name: null, index: 0, hidden: false }])
})

test("a small sheet is given whole, with every data row and a range over the whole sheet", () => {
  const rows = Array.from({ length: 60 }, (_, index) => `2026-10-${String((index % 30) + 1).padStart(2, "0")},新加坡,${20 + index}`)
  const parsed = parseTextFile({ filename: "orders.csv", mime: "text/csv", bytes: Buffer.from(["date,region,units", ...rows].join("\n")) })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]!
  const grid = parsed.tableGrids![0]!
  const whole = wholeSheetSnippet(sheet, grid, () => true)!
  const lines = whole.snippet.split("\n")
  expect(lines).toHaveLength(62)
  expect(lines[0]).toBe("60 rows, complete table:")
  expect(lines[1]).toBe("row,date,region,units")
  expect(lines[2]).toBe("2,2026-10-01,新加坡,20")
  expect(whole.locator.range).toEqual({ start: "A2", end: "C61" })
  expect(EvidenceLocatorSchema.parse(whole.locator)).toEqual(whole.locator)
  expect(tableSnippet(sheet, grid, whole.locator).split("\n")).toHaveLength(5)
})

test("a sheet over the limit is not given whole", () => {
  const { sheet, grid } = sales()
  expect(wholeSheetSnippet(sheet, grid, (snippet) => snippet.length <= 20)).toBeUndefined()
  expect(wholeSheetSnippet(sheet, grid, () => true)?.snippet).toBe("2 rows, complete table:\nrow,地区,销售额,备注\n2,北京,1234,热销\n3,上海,456,待补")
})
