import type { TableCell, TableGrid, TableRow } from "@mirabase/document-parsing"
import { AggregateBudget, MAX_FILTER_VALUE_CHARS } from "./aggregate-budget.js"
import { addDecimal, cellDate, cellNumber, compareDecimal, type CellDate, type Decimal } from "./aggregate-decimal.js"
import { IDENTIFIER_HEADER, MEASURE_WORDS, NON_ADDITIVE_HEADER_WORDS, SUMMARY_FORMULA, SUMMARY_LABELS_EN, SUMMARY_LABELS_ZH, type MeasureConcept } from "./aggregate-lexicon.js"
import type { TableSheet } from "./model.js"

/**
 * Decides whether a table can be aggregated and what each column is. Looks only at the table, not the question.
 *
 * A column kind is decided from all data rows, with no sampling:
 * - `number`: every non-empty cell is a number with one unit and currency.
 * - `number_malformed`: more than half are numbers, mixed with other content (`N/A`, two units, percentages). It is
 *   still a candidate measure: when the question selects it the result is a refusal, not a silent switch to a
 *   neighboring column.
 * - `date` / `date_malformed`: likewise.
 * - `text`: any other non-empty column; its values can be filters.
 */
export type ColumnKind = "number" | "number_malformed" | "date" | "date_malformed" | "text" | "empty"

export type ColumnProfile = {
  readonly index: number
  readonly name: string
  /** Header in match form (`matchKey`). */
  readonly key: string
  readonly kind: ColumnKind
  readonly unit: string
  readonly currency: string
  /**
   * Values of a text column, from match form to the first original spelling. Cells longer than `MAX_FILTER_VALUE_CHARS`
   * are left out.
   */
  readonly values: ReadonlyMap<string, string>
  /** The header names a sequence or id and all values are integers; not a measure. */
  readonly identifier: boolean
  /** The header names an id (`order id`), whether the values are numbers or text. */
  readonly idNamed: boolean
  /** The id column has repeated values, so a row is not one order. */
  readonly idRepeats: boolean
  readonly concepts: ReadonlySet<MeasureConcept>
  /** The header says the column does not add up (unit price, ratio). */
  readonly nonAdditive: boolean
  readonly numberCount: number
  readonly numberSum: Decimal
}

export type TableProfile = {
  readonly columns: readonly ColumnProfile[]
  /** All data rows below the header, in table order, without verified total and subtotal rows. */
  readonly rows: readonly TableRow[]
  /**
   * Row numbers of excluded total and subtotal rows: labelled as such and arithmetically verified (see
   * `verifySummaryRows`).
   */
  readonly summaryRows: readonly number[]
  /** Number of data rows identical to an earlier row. Each is counted and the result says so. */
  readonly duplicateRows: number
}

/** Reason a table is not aggregated. Reported in `route.rules_fired`, so only these fixed strings are allowed. */
export type TableSkip =
  | "table_truncated" | "no_header_row" | "incomplete_header" | "merged_cells" | "hidden_rows_or_columns" | "no_data_rows" | "duplicate_headers"
  | "summary_rows" | "non_record_rows" | "duplicate_rows"

/** Match form: NFKC, lower case, whitespace collapsed to one space. Applied to questions, headers and values. */
export function matchKey(text: string): string {
  if (PLAIN_ASCII.test(text)) return text.toLowerCase().trim()
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim()
}
const PLAIN_ASCII = /^(?:[\x21-\x7e]| (?! ))*$/u

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/**
 * Tells whether a header contains one of the words: English by token (`units` in `units_sold`), Chinese by substring.
 * Single-character classifiers do not count.
 */
function headerWords(key: string, words: readonly string[]): boolean {
  const tokens = new Set(key.split(/[^\p{L}\p{N}]+/u).filter(Boolean))
  return words.some((word) => CJK.test(word) ? word.length >= 2 && key.includes(word) : tokens.has(word) || key === word)
}

function conceptsOf(key: string): ReadonlySet<MeasureConcept> {
  return new Set((Object.keys(MEASURE_WORDS) as MeasureConcept[]).filter((concept) => headerWords(key, MEASURE_WORDS[concept])))
}

/** Per-row index from column number to cell, built once per row to keep wide tables linear. */
const ROW_INDEX = new WeakMap<TableRow, ReadonlyMap<number, TableCell>>()

function cellOf(row: TableRow, column: number): TableCell | undefined {
  let index = ROW_INDEX.get(row)
  if (index === undefined) {
    // The first cell wins when a column appears twice.
    const built = new Map<number, TableCell>()
    for (const cell of row[1]) if (!built.has(cell[0])) built.set(cell[0], cell)
    index = built
    ROW_INDEX.set(row, index)
  }
  return index.get(column)
}

const present = (cell: TableCell | undefined): cell is TableCell => cell !== undefined && (cell[4] !== undefined || cell[2].trim() !== "")

function profileColumn(rows: readonly TableRow[], index: number, name: string, budget: AggregateBudget): ColumnProfile {
  let numbers = 0, dates = 0, others = 0
  const units = new Set<string>()
  const values = new Map<string, string>()
  const seen = new Set<string>()
  let integers = true, repeats = false
  let numberSum = ZERO
  for (const row of rows) {
    budget.tick()
    const cell = cellOf(row, index)
    if (!present(cell)) continue
    // Long cells such as notes are neither filter values nor normalized.
    const short = cell[2].length <= MAX_FILTER_VALUE_CHARS
    const key = short ? matchKey(cell[2]) : ""
    if (key !== "") {
      if (!values.has(key)) values.set(key, cell[2].trim())
      if (seen.has(key)) repeats = true
      seen.add(key)
    }
    const number = short ? cellNumber(cell) : { kind: "other" as const }
    if (number.kind === "number") {
      numbers += 1
      numberSum = addDecimal(numberSum, number.value)
      units.add(`${number.currency}\0${number.unit}`)
      if (number.value.scale !== 0) integers = false
    } else if (short && cellDate(cell) !== undefined) dates += 1
    else others += 1
  }
  const filled = numbers + dates + others
  const kind: ColumnKind = filled === 0 ? "empty"
    : numbers === filled && units.size === 1 ? "number"
    : numbers * 2 >= filled ? "number_malformed"
    : dates === filled ? "date"
    : dates * 2 >= filled ? "date_malformed"
    : "text"
  const key = matchKey(name)
  const [currency = "", unit = ""] = kind === "number" ? ([...units][0] ?? "\0").split("\0") : []
  const idNamed = IDENTIFIER_HEADER.test(key)
  return {
    index, name, key, kind, unit, currency,
    values: kind === "text" ? values : new Map(),
    identifier: (kind === "number" || kind === "number_malformed") && integers && idNamed,
    idNamed,
    idRepeats: idNamed && repeats,
    concepts: conceptsOf(key),
    nonAdditive: headerWords(key, NON_ADDITIVE_HEADER_WORDS),
    numberCount: numbers,
    numberSum,
  }
}

const ZERO: Decimal = { digits: 0n, scale: 0 }
const SUMMARY_EN = new Set(SUMMARY_LABELS_EN)
/** Maximum words and Chinese characters in a total label. Anything longer is a sentence, not a label. */
const MAX_SUMMARY_LABEL_WORDS = 4
const MAX_SUMMARY_LABEL_HAN = 12

/**
 * Tells whether a cell is a total or subtotal label, or a summary formula (`SUM(…)`). The label need not be the whole
 * cell: `Grand Total 2026`, `East Total` and `合 计` all qualify.
 */
function summaryCell(cell: TableCell): boolean {
  if (cell[4] !== undefined && cell[4].length <= 8_192 && SUMMARY_FORMULA.test(cell[4])) return true
  if (cell[3] !== "string" || cell[2].length > MAX_FILTER_VALUE_CHARS) return false
  const key = matchKey(cell[2])
  const words = key.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (words.length <= MAX_SUMMARY_LABEL_WORDS && words.some((word) => SUMMARY_EN.has(word))) return true
  const packed = words.join("")
  return packed.length <= MAX_SUMMARY_LABEL_HAN && SUMMARY_LABELS_ZH.some((label) => packed.includes(label))
}

const same = (a: Decimal, b: Decimal): boolean => compareDecimal(a, b) === 0

/**
 * A row labelled as a total or subtotal is excluded only when its numbers agree: in every number column it equals
 * either the sum of the rows since the previous subtotal or the sum of all data rows. Otherwise (an average row, a
 * mistyped total, a data row whose name contains "Total") the whole table is not computed.
 */
function verifySummaryRows(all: readonly TableRow[], summary: ReadonlySet<TableRow>, columns: readonly ColumnProfile[], budget: AggregateBudget): boolean {
  const numeric = columns.filter((column) => column.kind === "number")
  if (numeric.length === 0) return false
  const grand = new Map<number, Decimal>(), block = new Map<number, Decimal>()
  for (const row of all) {
    if (summary.has(row)) continue
    for (const column of numeric) {
      const number = cellNumber(cellOf(row, column.index))
      if (number.kind === "number") grand.set(column.index, addDecimal(grand.get(column.index) ?? ZERO, number.value))
    }
  }
  let blockRows = 0
  for (const row of all) {
    budget.tick()
    if (!summary.has(row)) {
      blockRows += 1
      for (const column of numeric) {
        const number = cellNumber(cellOf(row, column.index))
        if (number.kind === "number") block.set(column.index, addDecimal(block.get(column.index) ?? ZERO, number.value))
      }
      continue
    }
    let checked = 0, isBlock = blockRows > 0, isGrand = true
    for (const column of numeric) {
      const number = cellNumber(cellOf(row, column.index))
      if (number.kind === "empty") continue
      if (number.kind === "other") return false
      checked += 1
      if (!same(number.value, block.get(column.index) ?? ZERO)) isBlock = false
      if (!same(number.value, grand.get(column.index) ?? ZERO)) isGrand = false
    }
    if (checked === 0 || (!isBlock && !isGrand)) return false
    if (isBlock) { block.clear(); blockRows = 0 }
  }
  return true
}

/**
 * Detects an unlabelled total: the first or last row equals the sum of the others. Requires at least three other rows
 * and a non-zero sum to rule out coincidence.
 */
function unlabelledTotal(rows: readonly TableRow[], columns: readonly ColumnProfile[]): boolean {
  const MIN_OTHER_ROWS = 3
  if (rows.length < MIN_OTHER_ROWS + 1) return false
  for (const column of columns) {
    if (column.kind !== "number" || column.identifier || column.nonAdditive || column.numberCount < MIN_OTHER_ROWS + 1) continue
    const total = column.numberSum
    for (const row of [rows[0], rows.at(-1)]) {
      const number = row === undefined ? undefined : cellNumber(cellOf(row, column.index))
      if (number?.kind !== "number") continue
      const others = addDecimal(total, { digits: -number.value.digits, scale: number.value.scale })
      if (others.digits !== 0n && same(number.value, others)) return true
    }
  }
  return false
}

/** Identity of a row: column numbers and display text. Two rows with the same identity are identical. */
function rowIdentity(row: TableRow): string {
  let identity = "", last = 0, ordered = true
  for (const cell of row[1]) {
    if (!present(cell)) continue
    if (cell[0] < last) ordered = false
    last = cell[0]
    identity += `${String(cell[0])}\u0001${cell[2].trim()}\u0002`
  }
  // The parser emits cells in column order; sort as a fallback.
  return ordered ? identity : row[1].filter(present).map((cell) => `${String(cell[0])}\u0001${cell[2].trim()}\u0002`).sort().join("")
}

/**
 * Table-level gate. Not computed: truncated tables, tables without a header, with a header narrower than the data, with
 * merged cells, hidden rows or columns, or duplicate headers. Total and subtotal rows are excluded when recognized and
 * verified; otherwise the table is not computed. Tables containing non-record rows (footnotes, single-cell notes) are
 * not computed. In all these cases "all data rows" is no longer well defined.
 *
 * Duplicate rows (`duplicateRows`):
 * - Identical rows each count; the result reports how many are duplicates.
 * - Identical rows in a table with an id column (`order id`) are not computed: the same record appears twice.
 * - Repeated ids on different rows (order lines) are summed, but row counts are refused (`duplicate_record_ids` in
 *   `aggregate-question.ts`) because rows are not orders.
 */
export function profileTable(sheet: TableSheet, grid: TableGrid, budget: AggregateBudget = new AggregateBudget()): { readonly profile: TableProfile } | { readonly skip: TableSkip } {
  if (sheet.truncated) return { skip: "table_truncated" }
  if (sheet.header_row === null) return { skip: "no_header_row" }
  if (sheet.merges.length > 0) return { skip: "merged_cells" }
  if (sheet.hidden || (sheet.hidden_rows?.length ?? 0) > 0 || (sheet.hidden_columns?.length ?? 0) > 0) return { skip: "hidden_rows_or_columns" }
  const header = sheet.header_row
  const all = grid.rows.filter((row) => row[0] > header && row[1].some(present))
  if (all.length === 0) return { skip: "no_data_rows" }
  const keys = sheet.columns.map((column) => matchKey(column.name))
  if (new Set(keys).size !== keys.length || keys.includes("")) return { skip: "duplicate_headers" }
  // The header must cover every column that has data. When the first line of the file is a title, the detected header
  // has one cell and the real header becomes a data row.
  const headerRow = grid.rows.find((row) => row[0] === header)
  const headed = new Set((headerRow?.[1] ?? []).filter(present).map((cell) => cell[0]))
  for (const row of all) for (const cell of row[1]) if (present(cell) && !headed.has(cell[0])) return { skip: "incomplete_header" }

  const summary = new Set(all.filter((row) => row[1].some(summaryCell)))
  const rows = summary.size === 0 ? all : all.filter((row) => !summary.has(row))
  if (rows.length === 0) return { skip: "no_data_rows" }
  const columns = sheet.columns.map((column) => profileColumn(rows, column.index, column.name, budget))
  if (summary.size > 0 && !verifySummaryRows(all, summary, columns, budget)) return { skip: "summary_rows" }

  // A row with numbers and every other column empty is probably an unlabelled total. Checked only when the table has
  // text or date columns.
  const labels = columns.filter((column) => column.kind === "text" || column.kind === "date" || column.kind === "date_malformed")
  const numeric = columns.filter((column) => column.kind === "number" || column.kind === "number_malformed")
  if (labels.length > 0 && numeric.length > 0 && rows.some((row) =>
    numeric.some((column) => present(cellOf(row, column.index))) && labels.every((column) => !present(cellOf(row, column.index))))) return { skip: "summary_rows" }
  if (unlabelledTotal(rows, columns)) return { skip: "summary_rows" }
  // A row with a single non-empty cell is a footnote, section heading or note, not a record, yet it would be counted as
  // a row.
  const filledColumns = columns.filter((column) => column.kind !== "empty").length
  if (filledColumns >= 2 && rows.some((row) => row[1].filter(present).length === 1)) return { skip: "non_record_rows" }

  const identities = new Set<string>()
  let duplicateRows = 0
  for (const row of rows) {
    budget.tick()
    const identity = rowIdentity(row)
    if (identities.has(identity)) duplicateRows += 1
    else identities.add(identity)
  }
  if (duplicateRows > 0 && columns.some((column) => column.idNamed)) return { skip: "duplicate_rows" }
  return { profile: { columns, rows, summaryRows: [...summary].map((row) => row[0]), duplicateRows } }
}

export function rowCell(row: TableRow, column: number): TableCell | undefined {
  return cellOf(row, column)
}

export function cellPresent(cell: TableCell | undefined): cell is TableCell {
  return present(cell)
}

export type { CellDate }
