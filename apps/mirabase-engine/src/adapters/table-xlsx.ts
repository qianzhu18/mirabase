import { posix } from "node:path"
import type { TableCell, TableGrid } from "@mirabase/document-parsing"
import { MAX_TABLE_CELLS, MAX_TABLE_GRID_BYTES, tableCellStorageBytes, MAX_TABLE_CELL_CHARS, MAX_TABLE_SHEETS, cellAddress, describeSheet, type TableSheet } from "../tables/model.js"
import { readArchiveParts } from "./office.js"
import { childNamed, childrenNamed, elementsNamed, parseIntakeXml, type IntakeXmlDocument } from "./intake-xml.js"
import { BUILTIN_NUMBER_FORMATS, formatTableNumber } from "./table-number-format.js"

export function xlsxTables(bytes: Uint8Array): { grids: TableGrid[]; sheets: TableSheet[]; truncated: boolean; truncatedAtSheet?: number } {
  const parts = readArchiveParts(bytes, (name) => /^xl\/(?:workbook.xml|_rels\/workbook.xml.rels|sharedStrings.xml|styles.xml|worksheets\/[^/]+\.xml)$/u.test(name))
  const xml = (name: string): IntakeXmlDocument => parseIntakeXml(new TextDecoder().decode(parts.get(name) ?? Buffer.from("<empty/>")))
  const workbook = xml("xl/workbook.xml")
  const date1904 = ["1", "true"].includes(elementsNamed(workbook, "workbookPr")[0]?.getAttribute("date1904") ?? "")
  const strings = elementsNamed(xml("xl/sharedStrings.xml"), "si").map((si) => elementsNamed(si, "t").map((text) => text.textContent ?? "").join(""))
  const styles = xml("xl/styles.xml")
  const formats = new Map<number, string>(Object.entries(BUILTIN_NUMBER_FORMATS).map(([id, code]) => [Number(id), code]))
  for (const node of elementsNamed(styles, "numFmt")) formats.set(Number(node.getAttribute("numFmtId")), node.getAttribute("formatCode") ?? "General")
  const cellXfs = elementsNamed(styles, "cellXfs")[0]
  const styleFormats = cellXfs === undefined ? [] : childrenNamed(cellXfs, "xf").map((xf) => formats.get(Number(xf.getAttribute("numFmtId"))) ?? "General")
  const rels = new Map<string, string>()
  for (const rel of elementsNamed(xml("xl/_rels/workbook.xml.rels"), "Relationship")) {
    if (rel.getAttribute("TargetMode") === "External") continue
    const target = rel.getAttribute("Target") ?? ""
    const path = posix.normalize(target.startsWith("/") ? target.slice(1) : `xl/${target}`)
    if (path.startsWith("xl/worksheets/")) rels.set(rel.getAttribute("Id") ?? "", path)
  }
  const declared = elementsNamed(workbook, "sheet").map((sheet) => ({ name: sheet.getAttribute("name") ?? "", path: rels.get(sheet.getAttribute("r:id") ?? ""), hidden: ["hidden", "veryHidden"].includes(sheet.getAttribute("state") ?? "") }))
  // Damaged/missing workbook metadata cannot assign a real name to an orphan worksheet.
  const used = new Set(declared.map((sheet) => sheet.path))
  for (const path of [...parts.keys()].filter((name) => name.startsWith("xl/worksheets/") && !used.has(name)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))) declared.push({ name: /sheet(\d+)\.xml/u.exec(path)?.[1] ?? String(declared.length + 1), path, hidden: false })
  const grids: TableGrid[] = [], sheets: TableSheet[] = []
  let count = 0, gridBytes = 65_536
  for (const [index, description] of declared.slice(0, MAX_TABLE_SHEETS).entries()) {
    if (description.path === undefined || !parts.has(description.path)) throw new Error("workbook worksheet relationship is missing")
    const sheetXml = xml(description.path)
    const merges = elementsNamed(sheetXml, "mergeCell").map((merge) => merge.getAttribute("ref") ?? "").filter((ref) => ref.split(":").every((part) => cellAddress(part) !== undefined))
    const mergeRanges = merges.flatMap((range) => { const [start, end] = range.split(":").map(cellAddress); return start === undefined || end === undefined ? [] : [{ start, end }] })
    const grid: TableGrid = { sheet: description.name, rows: [] }
    gridBytes += Buffer.byteLength(JSON.stringify(grid))
    const hiddenRows: number[] = [], hiddenColumns: number[] = []
    for (const column of elementsNamed(sheetXml, "col")) {
      if (!["1", "true"].includes(column.getAttribute("hidden") ?? "")) continue
      for (let c = Math.max(1, Number(column.getAttribute("min"))); c <= Math.min(16_384, Number(column.getAttribute("max"))); c++) hiddenColumns.push(c)
    }
    let previousRow = 0
    let truncatedAt: TableSheet["truncated_at"]
    for (const row of elementsNamed(sheetXml, "row")) {
      const rowNumber = Number(row.getAttribute("r") ?? previousRow + 1)
      previousRow = rowNumber
      if (![rowNumber].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 1_048_576)) throw new Error("invalid worksheet row")
      if (["1", "true"].includes(row.getAttribute("hidden") ?? "")) hiddenRows.push(rowNumber)
      const cells: TableCell[] = []
      let previousColumn = 0
      for (const node of childrenNamed(row, "c")) {
        const ref = node.getAttribute("r")
        const address = ref === null ? { row: rowNumber, column: previousColumn + 1 } : cellAddress(ref)
        if (address === undefined || address.row !== rowNumber) throw new Error("invalid worksheet cell")
        const column = address.column
        previousColumn = column
        if (mergeRanges.some(({ start, end }) => rowNumber >= start.row && rowNumber <= end.row && column >= start.column && column <= end.column && (rowNumber !== start.row || column !== start.column))) continue
        const kind = node.getAttribute("t")
        const value = childNamed(node, "v")?.textContent ?? ""
        const formula = childNamed(node, "f")?.textContent ?? undefined
        let raw: TableCell[1], display: string, type: TableCell[3]
        if (kind === "s" || kind === "inlineStr" || kind === "str") {
          raw = kind === "s" ? strings[Number(value)] ?? "" : kind === "inlineStr" ? elementsNamed(node, "t").map((t) => t.textContent ?? "").join("") : value
          display = raw; type = "string"
        } else if (kind === "b") { raw = value === "1"; display = raw ? "TRUE" : "FALSE"; type = "boolean" }
        else if (kind === "e") { raw = value; display = value; type = "error" }
        else if (kind === "d") { raw = value; display = value; type = "date" }
        else if (value !== "" && Number.isFinite(Number(value))) {
          raw = Number(value)
          const formatted = formatTableNumber(raw, styleFormats[Number(node.getAttribute("s") ?? 0)] ?? "General", date1904)
          display = formatted.display; type = formatted.type
        } else { raw = formula === undefined ? "" : null; display = ""; type = "number" }
        if (display === "" && formula === undefined) continue
        if (count >= MAX_TABLE_CELLS) { truncatedAt = { row: rowNumber, column, reason: "cells" }; break }
        if ((typeof raw === "string" && raw.length > MAX_TABLE_CELL_CHARS) || display.length > MAX_TABLE_CELL_CHARS || (formula?.length ?? 0) > MAX_TABLE_CELL_CHARS) {
          truncatedAt ??= { row: rowNumber, column, reason: "cell_chars" }
          if (typeof raw === "string") raw = raw.slice(0, MAX_TABLE_CELL_CHARS)
          display = display.slice(0, MAX_TABLE_CELL_CHARS)
        }
        const cell: TableCell = formula === undefined ? [column, raw, display, type] : [column, raw, display, type, formula.slice(0, MAX_TABLE_CELL_CHARS)]
        const cellBytes = tableCellStorageBytes(cell)
        if (gridBytes + cellBytes > MAX_TABLE_GRID_BYTES) { truncatedAt = { row: rowNumber, column, reason: "grid_bytes" }; break }
        gridBytes += cellBytes
        cells.push(cell)
        count++
      }
      if (cells.length > 0) grid.rows.push([rowNumber, cells.sort((a, b) => a[0] - b[0])])
      if (truncatedAt?.reason === "cells" || truncatedAt?.reason === "grid_bytes") break
    }
    grid.rows.sort((a, b) => a[0] - b[0])
    grids.push(grid)
    sheets.push(describeSheet(grid, index, { hidden: description.hidden, merges, hidden_rows: hiddenRows, hidden_columns: hiddenColumns, truncated: truncatedAt !== undefined, ...(truncatedAt === undefined ? {} : { truncated_at: truncatedAt }) }))
    if (truncatedAt?.reason === "cells" || truncatedAt?.reason === "grid_bytes") break
  }
  return { grids, sheets, truncated: declared.length > MAX_TABLE_SHEETS || sheets.some((sheet) => sheet.truncated), ...(declared.length > MAX_TABLE_SHEETS ? { truncatedAtSheet: MAX_TABLE_SHEETS } : {}) }
}
