import { z } from "zod"
import type { TableCell, TableGrid, TableRow } from "@mirabase/document-parsing"

export const MAX_TABLE_SHEETS = 200
export const MAX_TABLE_CELLS = 1_000_000
// Shared-string references can expand many times beyond the archive size. Bound serialized
// sidecars too, before allocating/serializing the complete grid. Reserve row/container syntax.
export const MAX_TABLE_GRID_BYTES = 64 * 1024 * 1024
export const tableCellStorageBytes = (cell: TableCell): number => Buffer.byteLength(JSON.stringify(cell), "utf8") + 32
export const MAX_TABLE_CELL_CHARS = 32_000
export const MAX_TABLE_READ_CELLS = 5_000
export const MAX_TABLE_COLUMNS = 16_384
export const MAX_TABLE_ROWS = 1_048_576

export const TableColumnSchema = z.object({ index: z.number().int().positive(), letter: z.string(), name: z.string() }).strict()
export const TableSheetSchema = z.object({
  name: z.string().nullable(), index: z.number().int().nonnegative(), hidden: z.boolean(), header_row: z.number().int().positive().nullable(),
  row_count: z.number().int().nonnegative(), column_count: z.number().int().nonnegative(), columns: z.array(TableColumnSchema),
  merges: z.array(z.string()), truncated: z.boolean(), hidden_rows: z.array(z.number().int().positive()).optional(), hidden_columns: z.array(z.number().int().positive()).optional(),
  truncated_at: z.object({ row: z.number().int().positive(), column: z.number().int().positive(), reason: z.enum(["cells", "cell_chars", "body", "grid_bytes"]) }).optional(),
  grid_ref: z.string().optional(), grid_hash: z.string().optional(),
}).strict()
export const TableMetadataSchema = z.object({ format: z.enum(["csv", "tsv", "xlsx"]), sheets: z.array(TableSheetSchema), truncated: z.boolean(), truncated_at_sheet: z.number().int().nonnegative().optional() }).strict()
export type TableSheet = z.infer<typeof TableSheetSchema>
export type TableMetadata = z.infer<typeof TableMetadataSchema>
export const PublicTableMetadataSchema = TableMetadataSchema.extend({ sheets: z.array(TableSheetSchema.omit({ grid_ref: true, grid_hash: true })) })
export function publicTableMetadata(value: unknown): z.infer<typeof PublicTableMetadataSchema> | undefined {
  const parsed = TableMetadataSchema.safeParse(value)
  if (!parsed.success) return undefined
  return { ...parsed.data, sheets: parsed.data.sheets.map(({ grid_ref: _ref, grid_hash: _hash, ...sheet }) => sheet) }
}
export const TableGridSchema = z.object({ sheet: z.string().nullable(), rows: z.array(z.tuple([z.number().int().positive(), z.array(z.tuple([
  z.number().int().positive(), z.union([z.string(), z.number(), z.boolean(), z.null()]), z.string(), z.enum(["string", "number", "boolean", "date", "error"]), z.string().optional(),
]))])) }).strict()

export function columnLetter(column: number): string {
  let result = ""
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result
  return result
}
export function cellAddress(value: string): { row: number; column: number } | undefined {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/u.exec(value)
  if (match === null) return undefined
  let column = 0
  for (const char of (match[1] ?? "").toUpperCase()) column = column * 26 + char.charCodeAt(0) - 64
  const row = Number(match[2])
  return column <= MAX_TABLE_COLUMNS && row <= MAX_TABLE_ROWS ? { row, column } : undefined
}
export const a1 = (row: number, column: number): string => `${columnLetter(column)}${row}`
export const escapeCell = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r\n?|\n/gu, "<br>").replace(/\u0000/gu, "")
export const markdownHeader = (sheet: TableSheet): string => `| 行 | ${sheet.columns.map((column) => escapeCell(column.name)).join(" | ")} |\n| --- | ${sheet.columns.map(() => "---").join(" | ")} |`
export function markdownRow(sheet: TableSheet, row: TableRow): string {
  const cells = new Map(row[1].map((cell) => [cell[0], cell[2]]))
  return `| ${row[0]} | ${sheet.columns.map((column) => escapeCell(cells.get(column.index) ?? "")).join(" | ")} |`
}

/**
 * What a text cell looks like when it is a value rather than a label. Delimited files carry no cell types: only bare
 * numeric literals become numbers there, so a CSV of dates, amounts with currency signs or percentages, e-mail
 * addresses and links is all `string` and the type-change test alone never finds its header.
 */
const VALUE_SHAPES: readonly RegExp[] = [
  /^\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u, // 2026-10-03, 2026/10, 2026-10-03T08:00Z
  /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/u, // 03/10/2026
  /^\d{4}年\d{1,2}月(?:\d{1,2}日)?$/u,
  /^[-+(]?[$€£¥₹]?\s?\d[\d,  ]*(?:\.\d+)?\)?\s?(?:%|[kKmMbB]|[A-Za-z]{1,3}|[\p{Script=Han}]{1,2})?$/u, // $1,200 · 85% · 42ms · 3.5k · 12元
  // The domain's dots are outside the label class: `[^\s@]+\.[^\s@]+` let both runs take the dots, which is quadratic on
  // a 32,000-character cell of dots (half a second per cell, on every first-row cell of an uploaded sheet).
  /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/u,
  /^https?:\/\/\S+$/iu,
]
/** No date, amount, address or link is longer; a longer cell is text, and the shapes are never tried on it. */
const VALUE_MAX_CHARS = 2_048
const looksLikeValue = (text: string): boolean => {
  if (text.length > VALUE_MAX_CHARS * 2) return false
  const trimmed = text.normalize("NFKC").trim()
  return trimmed !== "" && trimmed.length <= VALUE_MAX_CHARS && VALUE_SHAPES.some((shape) => shape.test(trimmed))
}

/**
 * A textual first row is a header when at least one column below it holds only values of a recognizable shape (dates,
 * amounts, percentages, addresses) while its first-row cell is a label. Every first-row cell must be text that is not
 * itself value-shaped, and every column with data must have a first-row cell: a title line above the table still
 * yields no header.
 */
function labelsAboveValues(grid: TableGrid, lastColumn: number): boolean {
  const first = grid.rows[0]
  const data = grid.rows.slice(1, 51)
  if (first === undefined || data.length === 0 || first[1].length < 2) return false
  if (first[1].some((cell) => cell[3] !== "string" || looksLikeValue(cell[2]))) return false
  const labelled = new Set(first[1].map((cell) => cell[0]))
  for (let column = 1; column <= lastColumn; column++) if (!labelled.has(column) && data.some((row) => row[1].some((cell) => cell[0] === column))) return false
  return first[1].some((label) => {
    const cells = data.flatMap((row) => row[1].filter((cell) => cell[0] === label[0]))
    return cells.length > 0 && cells.every((cell) => cell[3] === "number" || cell[3] === "date" || (cell[3] === "string" && looksLikeValue(cell[2])))
  })
}

/** Words that name a column. A first row of an all-text table needs at least one to be read as a header. */
const HEADER_WORDS = new Set([
  "id", "key", "name", "title", "type", "kind", "category", "status", "state", "owner", "assignee", "author", "team", "group",
  "service", "system", "component", "module", "product", "project", "feature", "region", "country", "city", "location", "site",
  "email", "phone", "url", "link", "description", "summary", "details", "notes", "note", "comment", "comments", "severity",
  "priority", "level", "role", "department", "channel", "source", "tag", "tags", "label", "version", "environment", "env",
  "customer", "client", "vendor", "user", "contact", "reason", "cause", "action", "result", "outcome", "impact", "stage",
  "phase", "step", "task", "issue", "incident", "ticket", "date", "time", "day", "month", "year", "language", "format", "path",
  "名称", "名字", "姓名", "类型", "类别", "分类", "状态", "负责人", "所有者", "团队", "部门", "服务", "系统", "模块", "产品", "项目",
  "地区", "区域", "城市", "地点", "邮箱", "电话", "描述", "说明", "摘要", "备注", "级别", "优先级", "角色", "渠道", "来源", "标签",
  "版本", "环境", "客户", "供应商", "用户", "联系人", "原因", "动作", "结果", "影响", "阶段", "步骤", "任务", "问题", "事故", "日期",
  "时间", "语言", "路径", "编号", "标题",
])

const isLabel = (text: string): boolean => {
  const trimmed = text.normalize("NFKC").trim()
  return trimmed !== "" && [...trimmed].length <= 40 && trimmed.split(/\s+/u).length <= 5 && !/[.!?。！？]$/u.test(trimmed) && !looksLikeValue(trimmed)
}

const headerWordIn = (text: string): boolean => text.normalize("NFKC").toLowerCase().split(/[\s_\-/()（）·.]+|(?<=[a-z])(?=[A-Z])/u)
  .some((word) => HEADER_WORDS.has(word)) || [...HEADER_WORDS].some((word) => /\p{Script=Han}/u.test(word) && text.includes(word))

/**
 * A first row of labels above an all-text table: `service,owner,team,channel` above text rows was read as data, with
 * columns `A–D`. Every first-row cell is a short label, labels every column with data, names a column in
 * at least one cell (`HEADER_WORDS`, or `snake_case` / `camelCase`), and appears nowhere below in its own column: a
 * value that repeats below is data, not a name for the column.
 */
function labelsAboveText(grid: TableGrid, lastColumn: number): boolean {
  const first = grid.rows[0]
  const data = grid.rows.slice(1, 201)
  if (first === undefined || data.length === 0 || first[1].length < 2) return false
  if (first[1].some((cell) => cell[3] !== "string" || !isLabel(cell[2]))) return false
  const labelled = new Set(first[1].map((cell) => cell[0]))
  for (let column = 1; column <= lastColumn; column++) if (!labelled.has(column) && data.some((row) => row[1].some((cell) => cell[0] === column))) return false
  const key = (text: string): string => text.normalize("NFKC").trim().toLowerCase()
  for (const label of first[1]) {
    if (data.some((row) => row[1].some((cell) => cell[0] === label[0] && key(cell[2]) === key(label[2])))) return false
  }
  return first[1].some((cell) => headerWordIn(cell[2]) || /^[a-z]+(?:_[a-z0-9]+)+$|^[a-z]+(?:[A-Z][a-z0-9]*)+$/u.test(cell[2].trim()))
}

/** Conservative: a unique, mostly textual first row followed by a type change (allow a second header row), or labels above value-shaped or all-text rows. */
export function describeSheet(grid: TableGrid, index: number, extra: Partial<TableSheet> = {}): TableSheet {
  const first = grid.rows[0]
  const lastRow = grid.rows.at(-1)?.[0] ?? 0
  const lastColumn = grid.rows.reduce((max, row) => Math.max(max, ...row[1].map((cell) => cell[0])), 0)
  const values = first?.[1] ?? []
  const unique = new Set(values.map((cell) => cell[2].normalize("NFKC").trim().toLowerCase()))
  const changed = grid.rows.slice(1, 3).some((row) => row[1].some((cell) => values.find((header) => header[0] === cell[0])?.[3] !== cell[3]))
  const textual = values.length > 0 && values.filter((cell) => cell[3] === "string").length > values.length / 2 && unique.size === values.length
  const header = textual && (changed || labelsAboveValues(grid, lastColumn) || labelsAboveText(grid, lastColumn)) ? first?.[0] ?? null : null
  const columns = Array.from({ length: lastColumn }, (_, i) => {
    const letter = columnLetter(i + 1)
    return { index: i + 1, letter, name: header === null ? letter : values.find((cell) => cell[0] === i + 1)?.[2] || letter }
  })
  return { name: grid.sheet, index, hidden: false, header_row: header, row_count: lastRow, column_count: lastColumn, columns, merges: [], truncated: false, ...extra }
}
