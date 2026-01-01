import { PermanentProcessingError, type FilePayload, type ParsedDocument, type TableGrid } from "@mirabase/document-parsing"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { markdownHeader, markdownRow, type TableMetadata } from "../tables/model.js"
import { csvTable } from "./table-csv.js"
import { xlsxTables } from "./table-xlsx.js"

export function parseTable(file: FilePayload, format: "csv" | "tsv" | "xlsx"): ParsedDocument {
  try {
    let table: TableMetadata, grids: TableGrid[], metadata: Record<string, unknown> = {}
    if (format === "xlsx") {
      const parsed = xlsxTables(file.bytes)
      table = { format, sheets: parsed.sheets, truncated: parsed.truncated, ...(parsed.truncatedAtSheet === undefined ? {} : { truncated_at_sheet: parsed.truncatedAtSheet }) }
      grids = parsed.grids
    } else {
      const parsed = csvTable(file, format)
      table = { format, sheets: [parsed.sheet], truncated: parsed.sheet.truncated }
      grids = [parsed.grid]; metadata = parsed.metadata
    }
    const sections: string[] = []
    let length = 0
    for (const [index, sheet] of table.sheets.entries()) {
      const grid = grids[index]
      if (grid === undefined || sheet.column_count === 0) continue
      const header = `${sheet.name === null ? "" : `# Sheet ${sheet.name.replace(/\s+/gu, " ")}\n\n`}${markdownHeader(sheet)}`
      const headerLength = header.length + (sections.length === 0 ? 0 : 2)
      if (length + headerLength > CONTENT_MAX_CHARS) {
        sheet.truncated = true; table.truncated = true
        sheet.truncated_at ??= { row: grid.rows[0]?.[0] ?? 1, column: 1, reason: "body" }
        continue
      }
      const lines = [header]
      length += headerLength
      for (const row of grid.rows) {
        if (row[0] === sheet.header_row) continue
        const line = markdownRow(sheet, row)
        if (length + line.length + 1 > CONTENT_MAX_CHARS) {
          sheet.truncated = true; table.truncated = true
          sheet.truncated_at ??= { row: row[0], column: 1, reason: "body" }
          break
        }
        lines.push(line); length += line.length + 1
      }
      sections.push(lines.join("\n"))
    }
    const content = sections.join("\n\n")
    return { content, format: "markdown", tableGrids: grids,
      meta: { filename: file.filename, modality: "table", ...(format === "xlsx" ? { office_format: format } : {}), table, ...metadata },
      ...(content === "" ? { noRecallableContent: "table has no non-empty cells" } : {}) }
  } catch (error) {
    if (error instanceof PermanentProcessingError) throw error
    throw new PermanentProcessingError(`unsupported_input: the spreadsheet file cannot be read (${error instanceof Error ? error.message : "corrupt file"})`)
  }
}
