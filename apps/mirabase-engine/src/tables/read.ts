import { z } from "zod"
import type { TableCell, TableGrid } from "@mirabase/document-parsing"
import { EngineError } from "../engine-error.js"
import { MAX_TABLE_READ_CELLS, TableColumnSchema, TableSheetSchema, a1, cellAddress, type TableSheet } from "./model.js"

export const TableReadInputSchema = z.object({ sheet: z.union([z.string().max(255), z.number().int().nonnegative()]).optional(), range: z.string().max(32).optional(), row: z.number().int().positive().optional(), cell: z.string().max(16).optional() }).strict()
  .refine((input) => [input.range, input.row, input.cell].filter((value) => value !== undefined).length <= 1, "Use only one of range, row, cell")
export type TableReadInput = z.infer<typeof TableReadInputSchema>
export const TableReadResponseSchema = z.object({
  sheets: z.array(TableSheetSchema.pick({ name: true, index: true, hidden: true })),
  sheet: z.string().nullable(), header_row: z.number().int().positive().nullable(), columns: z.array(TableColumnSchema),
  rows: z.array(z.object({ row: z.number().int().positive(), cells: z.array(z.object({ column: z.number().int().positive(), a1: z.string(), display: z.string(), raw: z.union([z.string(), z.number(), z.boolean(), z.null()]), type: z.enum(["string", "number", "boolean", "date", "error"]), formula: z.string().optional(), merge: z.string().regex(/^[A-Z]+[1-9][0-9]*:[A-Z]+[1-9][0-9]*$/u).optional() }).strict()) }).strict()),
  row_count: z.number().int().nonnegative(), column_count: z.number().int().nonnegative(), next_range: z.string().optional(),
}).strict()
export type TableReadResponse = z.infer<typeof TableReadResponseSchema>
const invalid = (message: string): never => { throw new EngineError("validation_error", 400, message, "range") }

export function readTableWindow(sheet: TableSheet, grid: TableGrid, rawInput: TableReadInput = {}, sheets: readonly Pick<TableSheet, "name" | "index" | "hidden">[] = [sheet]): TableReadResponse {
  const parsed = TableReadInputSchema.safeParse(rawInput)
  if (!parsed.success) invalid("Invalid table selector")
  const input = parsed.data!
  const range = input.cell ?? input.range ?? (input.row === undefined ? `A1:${a1(Math.max(1, Math.min(200, sheet.row_count)), Math.max(1, sheet.column_count))}` : `A${input.row}:${a1(input.row, Math.max(1, sheet.column_count))}`)
  const ends = range.split(":")
  if (ends.length > 2) invalid("Invalid A1 range")
  const start = cellAddress(ends[0] ?? ""), end = cellAddress(ends[1] ?? ends[0] ?? "")
  if (start === undefined || end === undefined || start.row > end.row || start.column > end.column) return invalid("Invalid A1 range")
  const width = end.column - start.column + 1
  if (width > MAX_TABLE_READ_CELLS) invalid("Select at most 5000 columns per range")
  const lastRow = Math.min(end.row, start.row + Math.floor(MAX_TABLE_READ_CELLS / width) - 1)
  const continuationEnd = input.range === undefined && input.cell === undefined && input.row === undefined ? Math.max(end.row, sheet.row_count) : end.row
  const indexed = new Map(grid.rows.map(([row, cells]) => [row, new Map(cells.map((cell) => [cell[0], cell]))]))
  const merges = sheet.merges.flatMap((range) => {
    const parts = range.split(":"), [from, to] = parts.map(cellAddress)
    if (parts.length !== 2 || from === undefined || to === undefined || from.row > to.row || from.column > to.column) return []
    return [{ range: `${a1(from.row, from.column)}:${a1(to.row, to.column)}`, from, to }]
  })
  const rows: TableReadResponse["rows"] = []
  for (let row = start.row; row <= lastRow; row++) {
    const cells: TableReadResponse["rows"][number]["cells"] = []
    for (let column = start.column; column <= end.column; column++) {
      const merge = merges.find(({ from, to }) => row >= from.row && row <= to.row && column >= from.column && column <= to.column)
      const cell: TableCell | undefined = merge === undefined ? indexed.get(row)?.get(column) : indexed.get(merge.from.row)?.get(merge.from.column)
      if (cell === undefined) continue
      cells.push({ column, a1: a1(row, column), raw: cell[1], display: cell[2], type: cell[3], ...(cell[4] === undefined ? {} : { formula: cell[4] }), ...(merge === undefined ? {} : { merge: merge.range }) })
    }
    if (cells.length > 0) rows.push({ row, cells })
  }
  return { sheets: sheets.map(({ name, index, hidden }) => ({ name, index, hidden })), sheet: sheet.name, header_row: sheet.header_row, columns: sheet.columns.filter((column) => column.index >= start.column && column.index <= end.column), rows,
    row_count: sheet.row_count, column_count: sheet.column_count, ...(lastRow < continuationEnd ? { next_range: `${a1(lastRow + 1, start.column)}:${a1(continuationEnd, end.column)}` } : {}) }
}
