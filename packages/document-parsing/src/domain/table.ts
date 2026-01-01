/** Sparse sidecar data; never included in document metadata or embeddings. */
export type TableCellType = "string" | "number" | "boolean" | "date" | "error"
export type TableCell = [column: number, raw: string | number | boolean | null, display: string, type: TableCellType, formula?: string | undefined]
export type TableRow = [row: number, cells: TableCell[]]
export type TableGrid = { sheet: string | null; rows: TableRow[] }
