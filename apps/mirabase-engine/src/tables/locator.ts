import type { TableCell, TableGrid, TableRow } from "@mirabase/document-parsing"
import type { TableCellLocator, TableWindow } from "@mirabase/evidence"
import { a1, cellAddress, columnLetter, markdownHeader, markdownRow, type TableSheet } from "./model.js"

const normalize = (value: string): string => value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "")
export function tableRangeLocator(sheet: TableSheet, window: TableWindow): TableCellLocator {
  return { type: "table-cell", sheet: sheet.name, row: window.row_start, column: window.col_start, column_letter: columnLetter(window.col_start),
    column_name: sheet.header_row === null ? null : sheet.columns.find((column) => column.index === window.col_start)?.name ?? null,
    a1: a1(window.row_start, window.col_start), range: { start: a1(window.row_start, window.col_start), end: a1(window.row_end, window.col_end) }, header_row: sheet.header_row }
}

export function narrowTableLocator(query: string, sheet: TableSheet, grid: TableGrid, window: TableWindow): TableCellLocator {
  const broad = tableRangeLocator(sheet, window)
  const select = (row: number, column: number, range?: TableCellLocator["range"]): TableCellLocator => ({
    type: "table-cell", sheet: sheet.name, row, column, column_letter: columnLetter(column), column_name: sheet.header_row === null ? null : sheet.columns.find((item) => item.index === column)?.name ?? null,
    a1: a1(row, column), header_row: sheet.header_row, ...(range === undefined ? {} : { range }),
  })
  // An explicit address only narrows a window containing it; never invent evidence outside the hit.
  const inWindow = (row: number, column: number) => row >= window.row_start && row <= window.row_end && column >= window.col_start && column <= window.col_end
  const inEvidence = (row: number, column: number) => inWindow(row, column) || sheet.merges.some((range) => {
    const [start, end] = range.split(":").map(cellAddress)
    return start !== undefined && end !== undefined && inWindow(start.row, start.column) &&
      row >= start.row && row <= end.row && column >= start.column && column <= end.column
  })
  for (const match of query.matchAll(/(?:(?:'([^']+)'|([^\s!]+))!)?(\$?[A-Za-z]{1,3}\$?[1-9]\d*)/gu)) {
    const namedSheet = match[1] ?? match[2]
    const address = cellAddress(match[3] ?? "")
    if (address !== undefined && (namedSheet === undefined || normalize(namedSheet) === normalize(sheet.name ?? "")) && inEvidence(address.row, address.column)) return select(address.row, address.column)
  }
  const normalized = normalize(query)
  const namedColumn = sheet.header_row === null ? undefined : [...sheet.columns].sort((a, b) => b.name.length - a.name.length).find((column) => normalized.includes(normalize(column.name)))
  const requestedRow = /(?:第\s*(\d+)\s*行|\brow\s+(\d+)\b|行\s*(\d+))/iu.exec(query)
  if (requestedRow !== null) {
    const row = Number(requestedRow[1] ?? requestedRow[2] ?? requestedRow[3])
    const cells = grid.rows.find((item) => item[0] === row)?.[1] ?? []
    if (inEvidence(row, namedColumn?.index ?? window.col_start)) return select(row, namedColumn?.index ?? cells[0]?.[0] ?? window.col_start,
      namedColumn === undefined ? { start: a1(row, window.col_start), end: a1(row, window.col_end) } : undefined)
  }
  const words = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(query)].filter((word) => word.isWordLike && word.segment.trim().length > 0).map((word) => normalize(word.segment))
  let best: { row: TableRow; cell: TableCell; score: number } | undefined
  for (const row of grid.rows) {
    if (row[0] < window.row_start || row[0] > window.row_end || row[0] === sheet.header_row) continue
    for (const cell of row[1]) {
      const values = [normalize(cell[2]), normalize(String(cell[1] ?? ""))].filter(Boolean)
      const score = Math.max(0, ...values.map((value) => (normalized.includes(value) ? value.length + 2 : 0) + words.filter((word) => value.includes(word)).length))
      if (score > (best?.score ?? 0)) best = { row, cell, score }
    }
  }
  return best === undefined ? broad : select(best.row[0], namedColumn?.index ?? best.cell[0])
}

export function tableSnippet(sheet: TableSheet, grid: TableGrid, locator: TableCellLocator, maxRows = 3): string {
  const from = cellAddress(locator.range?.start ?? locator.a1)?.row ?? locator.row
  const to = cellAddress(locator.range?.end ?? locator.a1)?.row ?? locator.row
  const rows = grid.rows.filter((row) => row[0] >= from && row[0] <= to && row[0] !== sheet.header_row).slice(0, maxRows)
  if (rows.length === 0 && locator.row !== sheet.header_row) rows.push([locator.row, []])
  const mergedRows: TableRow[] = rows.map(([number, cells]) => {
    const displayed = new Map(cells.map((cell) => [cell[0], cell]))
    for (const range of sheet.merges) {
      const [start, end] = range.split(":").map(cellAddress)
      if (start === undefined || end === undefined || number < start.row || number > end.row) continue
      const anchor = grid.rows.find((row) => row[0] === start.row)?.[1].find((cell) => cell[0] === start.column)
      if (anchor === undefined) continue
      for (let column = start.column; column <= Math.min(end.column, sheet.column_count); column++) {
        displayed.set(column, [column, anchor[1], anchor[2], anchor[3]])
      }
    }
    return [number, [...displayed.values()]]
  })
  return [markdownHeader(sheet), ...mergedRows.map((row) => markdownRow(sheet, row))].join("\n")
}

/**
 * Renders a whole sheet, header plus every data row, with the whole sheet as its range. Used only by the developer API
 * context route (`wholeSheetFits` in `table-evidence.ts`): aggregation questions cannot be answered from the few
 * matching rows.
 *
 * The output is compact comma-separated text: one header line, then one line per row with the original row number
 * first. Returns undefined when the sheet is truncated or `fits` rejects the snippet; the caller then narrows to the
 * matching rows.
 */
export function wholeSheetSnippet(sheet: TableSheet, grid: TableGrid, fits: (snippet: string) => boolean): { readonly locator: TableCellLocator; readonly snippet: string } | undefined {
  if (sheet.truncated) return undefined
  const data = grid.rows.filter((row) => row[0] !== sheet.header_row)
  const first = data[0]?.[0]
  const last = data[data.length - 1]?.[0]
  if (first === undefined || last === undefined) return undefined
  const locator = tableRangeLocator(sheet, { sheet: sheet.name, sheet_index: sheet.index, row_start: first, row_end: last, col_start: 1, col_end: Math.max(1, sheet.column_count) })
  const csv = (value: string): string => (/[",\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value)
  const header = ["row", ...sheet.columns.map((column) => csv(column.name))].join(",")
  const lines = data.map(([number, cells]) => {
    const values = new Map(cells.map((cell) => [cell[0], cell[2]]))
    return [String(number), ...sheet.columns.map((column) => csv(values.get(column.index) ?? ""))].join(",")
  })
  const snippet = [`${data.length} rows, complete table:`, header, ...lines].join("\n")
  return fits(snippet) ? { locator, snippet } : undefined
}
