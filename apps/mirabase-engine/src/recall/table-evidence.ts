import type { TableCellLocator } from "@mirabase/evidence"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { ChunkHit } from "./chunk-hit.js"
import { AggregateBudget, aggregateTable, MAX_COMPUTED_TABLES, type AggregateSkip, type TableAggregate } from "../tables/aggregate.js"
import { cellAddress } from "../tables/model.js"
import { narrowTableLocator, tableSnippet, wholeSheetSnippet } from "../tables/locator.js"
import type { AuthContext } from "../access/auth/index.js"
import { readVisibleTableData } from "./table-read.js"

export type TableEvidenceProjection = { locator: TableCellLocator; snippet: string }

/**
 * A whole sheet rendered as text (`wholeSheetSnippet` in `tables/locator.ts`), for aggregate questions. `chunkIds`
 * lists all chunks of this sheet among the hits, in hit order: when the whole sheet is used it replaces the first and
 * the rest are dropped. The packer decides whether to use it, since only it knows the remaining budget.
 */
export type WholeSheetAlternative = {
  readonly chunkIds: readonly string[]
  readonly locator: TableCellLocator
  readonly snippet: string
}

/**
 * An aggregate the server computed over the whole sheet (`tables/aggregate.ts`). `chunkIds` lists all chunks of this
 * sheet among the hits, in hit order: the aggregate is attached to the first chunk (same entry, version and source) and
 * is omitted if none survives the final check.
 */
export type TableAggregateAlternative = {
  readonly chunkIds: readonly string[]
  readonly aggregate: TableAggregate
}

export type TableEvidence = {
  /** Rows narrowed by the question, per table hit. */
  readonly projections: ReadonlyMap<string, TableEvidenceProjection>
  /** Whole-sheet text by sheet (entry, version, worksheet). Present only when `wholeSheetFits` is passed. */
  readonly wholeSheets: ReadonlyMap<string, WholeSheetAlternative>
  /** Computed aggregates by sheet. Present only when `aggregate` is requested. */
  readonly aggregates: ReadonlyMap<string, TableAggregateAlternative>
  /** Deduplicated reasons why an aggregate question hit a table but nothing was computed. */
  readonly aggregateSkips: readonly AggregateSkip[]
}

/**
 * Extras the developer API context route requests for aggregate questions. With none set the result equals
 * `tableEvidenceProjections`.
 */
export type ContextRouteTableOptions = {
  /** The whole-sheet form is prepared only if its text passes this check. */
  readonly wholeSheetFits?: (snippet: string) => boolean
  /**
   * Computes over the whole sheet (sum, count, average, min/max, most frequent) according to this question. It may
   * differ from the retrieval query used for narrowing: a follow-up query is prefixed with the previous question, and
   * aggregating by it would merge the conditions of both turns.
   */
  readonly aggregateQuestion?: string
  /** Prefixes the narrowed rows with "N of M rows" so a caller adding them up knows they are not the whole sheet. */
  readonly subsetNote?: boolean
}

/** Narrows table hits to the rows matching the question. The only form `/v1` retrieval, context and answer use. */
export async function tableEvidenceProjections(engine: Engine, auth: AuthContext, query: string, hits: readonly ChunkHit[]): Promise<ReadonlyMap<string, TableEvidenceProjection>> {
  return (await readTableEvidence(engine, auth, query, hits)).projections
}

/**
 * Besides the narrowed rows, prepares what `options` asks for: whole-sheet text, server-computed aggregates and the "N
 * of M rows" note. Used only by the developer API context route for aggregate questions (`/v2` context and answer). The
 * narrowed rows are always returned, so the table stays in the pack when the whole sheet does not fit or the aggregate
 * is not computed.
 */
export async function tableEvidenceForContextRoute(engine: Engine, auth: AuthContext, query: string, hits: readonly ChunkHit[], options: ContextRouteTableOptions): Promise<TableEvidence> {
  return readTableEvidence(engine, auth, query, hits, options)
}

/** Adds a note when the narrowed rows are only part of the sheet; no note when they are all of it. */
function withSubsetNote(snippet: string, totalRows: number): string {
  const shown = snippet.split("\n").length - 2
  return shown >= totalRows ? snippet : `Rows shown: ${String(shown)} of ${String(totalRows)} rows (a subset of this table; totals cannot be taken from these rows).\n${snippet}`
}

async function readTableEvidence(engine: Engine, auth: AuthContext, query: string, hits: readonly ChunkHit[], options: ContextRouteTableOptions = {}): Promise<TableEvidence> {
  const { wholeSheetFits } = options
  const projections = new Map<string, TableEvidenceProjection>()
  // `null`: this sheet was tried and not computed (not an aggregate question, unreadable, or over the size limit).
  const computed = new Map<string, { chunkIds: string[]; aggregate: TableAggregate } | null>()
  const skips = new Set<AggregateSkip>()
  // Size and time budget shared by all sheets of one request (rows, cells, text size, synchronous compute time).
  const budget = new AggregateBudget()
  let computedTables = 0
  const reads = new Map<string, ReturnType<typeof readVisibleTableData>>()
  const sheets = new Map<string, { chunkIds: string[]; locator: TableCellLocator; snippet: string } | null>()
  for (const hit of hits) {
    const broad = hit.evidence?.locators.find((locator) => locator.type === "table-cell")
    if (broad === undefined) continue
    const key = JSON.stringify([hit.entry_id, hit.version_id, broad.sheet])
    let pending = reads.get(key)
    if (pending === undefined) { pending = readVisibleTableData(engine, auth, hit.entry_id, hit.version_id, broad.sheet ?? 0); reads.set(key, pending) }
    const data = await pending
    if (data === undefined) throw new EngineError("evidence_changed", 409, "Table evidence is no longer readable")
    if (wholeSheetFits !== undefined) {
      // `null`: this sheet was tried and does not fit whole (or was truncated); do not retry.
      if (!sheets.has(key)) {
        const sheet = wholeSheetSnippet(data.sheet, data.grid, wholeSheetFits)
        sheets.set(key, sheet === undefined ? null : { chunkIds: [], ...sheet })
      }
      sheets.get(key)?.chunkIds.push(hit.chunk_id)
    }
    if (options.aggregateQuestion !== undefined) {
      if (!computed.has(key)) {
        // Sheets over the size limit are not computed; the reason (`row_cap`, `cell_cap`, `time_budget`) goes into
        // `route.rules_fired`.
        if (computedTables >= MAX_COMPUTED_TABLES) computed.set(key, null)
        else {
          const outcome = aggregateTable(options.aggregateQuestion, data.sheet, data.grid, { budget, ...(hit.title == null ? {} : { title: hit.title }) })
          if (outcome.kind === "skipped") skips.add(outcome.reason)
          if (outcome.kind === "computed") computedTables += 1
          computed.set(key, outcome.kind === "computed" ? { chunkIds: [], aggregate: outcome.aggregate } : null)
        }
      }
      computed.get(key)?.chunkIds.push(hit.chunk_id)
    }
    const start = cellAddress(broad.range?.start ?? broad.a1), end = cellAddress(broad.range?.end ?? broad.a1)
    if (start === undefined || end === undefined) throw new Error("invalid stored table range")
    const locator = narrowTableLocator(query, data.sheet, data.grid, { sheet: broad.sheet, sheet_index: data.sheet.index, row_start: start.row, row_end: end.row, col_start: start.column, col_end: end.column })
    const snippet = tableSnippet(data.sheet, data.grid, locator)
    projections.set(hit.chunk_id, {
      locator,
      snippet: options.subsetNote === true ? withSubsetNote(snippet, data.grid.rows.filter((row) => row[0] !== data.sheet.header_row).length) : snippet,
    })
  }
  const wholeSheets = new Map<string, WholeSheetAlternative>()
  for (const [key, sheet] of sheets) if (sheet !== null) wholeSheets.set(key, sheet)
  const aggregates = new Map<string, TableAggregateAlternative>()
  for (const [key, aggregate] of computed) if (aggregate !== null) aggregates.set(key, aggregate)
  return { projections, wholeSheets, aggregates, aggregateSkips: [...skips] }
}
