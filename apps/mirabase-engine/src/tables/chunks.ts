import { CHUNK_TARGET_CHARS, type ChunkSpan } from "@mirabase/chunking"
import type { TableWindow } from "@mirabase/evidence"
import { estimateTokensFromChars } from "../observability/provider-calls.js"
import { TableMetadataSchema, markdownHeader } from "./model.js"

export type TableChunk = ChunkSpan & { table: TableWindow }

/** Row windows have a repeated header, not a fictitious contiguous text-offset locator. */
export function tableChunks(content: string, meta: Record<string, unknown> | null | undefined, targetTokens = estimateTokensFromChars(CHUNK_TARGET_CHARS)): TableChunk[] | undefined {
  const parsed = TableMetadataSchema.safeParse(meta?.["table"])
  if (!parsed.success) return undefined
  const chunks: TableChunk[] = []
  let sheetIndex = 0, offset = 0, rows: { text: string; row: number; start: number; end: number }[] = []
  let chars = 0
  const sheetAt = () => parsed.data.sheets[sheetIndex]
  const prefix = () => { const sheet = sheetAt(); return sheet === undefined ? "" : `${sheet.name === null ? "" : `# Sheet ${sheet.name.replace(/\s+/gu, " ")}\n\n`}${markdownHeader(sheet)}` }
  const flush = () => {
    const first = rows[0], last = rows.at(-1), sheet = sheetAt()
    if (first === undefined || last === undefined || sheet === undefined) return
    chunks.push({ text: `${prefix()}\n${rows.map((row) => row.text).join("\n")}`, start: first.start, end: last.end,
      table: { sheet: sheet.name, sheet_index: sheet.index, row_start: first.row, row_end: last.row, col_start: 1, col_end: sheet.column_count } })
    rows = []; chars = 0
  }
  for (const line of content.split("\n")) {
    if (line.startsWith("# Sheet ")) {
      flush()
      const name = line.slice(8)
      sheetIndex = parsed.data.sheets.findIndex((sheet) => sheet.name?.replace(/\s+/gu, " ") === name)
    }
    const match = /^\| (\d+) \|/u.exec(line)
    if (match !== null) {
      if (rows.length > 0 && estimateTokensFromChars(prefix().length + chars + line.length + 1) > targetTokens) flush()
      rows.push({ text: line, row: Number(match[1]), start: offset, end: offset + line.length }); chars += line.length + 1
    }
    offset += line.length + 1
  }
  flush()
  // A header-only sheet is still recallable; its original header cells are its evidence.
  if (chunks.length === 0) {
    for (const sheet of parsed.data.sheets) if (sheet.header_row !== null && sheet.column_count > 0) chunks.push({ text: markdownHeader(sheet), start: 0, end: content.length,
      table: { sheet: sheet.name, sheet_index: sheet.index, row_start: sheet.header_row, row_end: sheet.header_row, col_start: 1, col_end: sheet.column_count } })
  }
  return chunks
}
