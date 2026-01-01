import { decodeTextBytes, type FilePayload, type TableCell, type TableGrid, type TableRow } from "@mirabase/document-parsing"
import { MAX_TABLE_CELL_CHARS, MAX_TABLE_CELLS, MAX_TABLE_GRID_BYTES, tableCellStorageBytes, MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, describeSheet, type TableSheet } from "../tables/model.js"

export function delimitedFormat(file: Pick<FilePayload, "filename" | "mime">): "csv" | "tsv" | undefined {
  const mime = file.mime.split(";", 1)[0]?.trim().toLowerCase()
  if (/\.tsv$/iu.test(file.filename) || mime === "text/tab-separated-values") return "tsv"
  if (/\.csv$/iu.test(file.filename) || mime === "text/csv") return "csv"
  return undefined
}

/** Logical records, so quoted newlines do not advance the spreadsheet row number. */
function* records(text: string, delimiter: string): Generator<string[]> {
  let cells: string[] = [], value = "", quoted = false, touched = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i] ?? ""
    touched = true
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { value += '"'; i++ }
      else if (quoted || value === "") quoted = !quoted
      else value += char
    } else if (!quoted && char === delimiter) { cells.push(value); value = "" }
    else if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && text[i + 1] === "\n") i++
      cells.push(value); yield cells; cells = []; value = ""; touched = false
    } else value += char
  }
  if (touched) { cells.push(value); yield cells }
}

function sniff(text: string, preferred: string): string {
  let best = preferred, bestScore = -1
  for (const separator of [...new Set([preferred, ",", ";", "\t", "|"])]) {
    const widths: number[] = []
    for (const record of records(text, separator)) {
      if (record.some((cell) => cell.trim() !== "")) widths.push(record.length)
      if (widths.length >= 50) break
    }
    const counts = new Map<number, number>()
    for (const width of widths) if (width > 1) counts.set(width, (counts.get(width) ?? 0) + 1)
    const modal = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]
    const score = modal === undefined ? 0 : modal[1] / Math.max(widths.length, 1) * 1000 + Math.min(modal[0], 100) / 100
    if (score > bestScore) { best = separator; bestScore = score }
  }
  return best
}

export function csvTable(file: FilePayload, format: "csv" | "tsv"): { grid: TableGrid; sheet: TableSheet; metadata: Record<string, unknown> } {
  const decoded = decodeTextBytes(file)
  const text = decoded.text.replace(/^\ufeff/u, "")
  const grid: TableGrid = { sheet: null, rows: [] }
  let row = 0, count = 0, gridBytes = 65_536
  let truncated: TableSheet["truncated_at"]
  for (const values of records(text, sniff(text, format === "tsv" ? "\t" : ","))) {
    row++
    if (row > MAX_TABLE_ROWS) { truncated = { row, column: 1, reason: "cells" }; break }
    const cells: TableRow[1] = []
    for (const [offset, original] of values.entries()) {
      if (original === "") continue
      if (count >= MAX_TABLE_CELLS || offset >= MAX_TABLE_COLUMNS) { truncated = { row, column: offset + 1, reason: "cells" }; break }
      let value = original.replace(/\r\n?/gu, "\n")
      if (value.length > MAX_TABLE_CELL_CHARS) { value = value.slice(0, MAX_TABLE_CELL_CHARS); truncated ??= { row, column: offset + 1, reason: "cell_chars" } }
      // Leading zeros carry meaning (identifiers); only unambiguous numeric literals become numbers.
      const numeric = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(value) && Number.isFinite(Number(value))
      const cell: TableCell = [offset + 1, numeric ? Number(value) : value, value, numeric ? "number" : "string"]
      const cellBytes = tableCellStorageBytes(cell)
      if (gridBytes + cellBytes > MAX_TABLE_GRID_BYTES) { truncated = { row, column: offset + 1, reason: "grid_bytes" }; break }
      gridBytes += cellBytes
      cells.push(cell); count++
    }
    if (cells.length > 0) grid.rows.push([row, cells])
    if (truncated?.reason === "cells" || truncated?.reason === "grid_bytes") break
  }
  return { grid, sheet: describeSheet(grid, 0, { truncated: truncated !== undefined, ...(truncated === undefined ? {} : { truncated_at: truncated }) }),
    metadata: { encoding: decoded.encoding, encoding_source: decoded.source, ...(decoded.notes.length === 0 ? {} : { downgrades: decoded.notes }) } }
}
