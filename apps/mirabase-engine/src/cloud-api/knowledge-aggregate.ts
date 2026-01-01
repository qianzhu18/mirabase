import { z } from "zod"

import type { AuthContext } from "../access/auth/index.js"
import type { Engine } from "../engine.js"
import { entryIsTaskRecordSql } from "../paths/task-records-sql.js"
import { EngineError } from "../engine-error.js"
import { readVisibleTableData } from "../recall/table-read.js"
import { AggregateBudget, AggregateTimeBudgetExceeded } from "../tables/aggregate-budget.js"
import { computeAggregate, type AggregateValue } from "../tables/aggregate-calc.js"
import { formatDecimal } from "../tables/aggregate-decimal.js"
import { matchKey, profileTable, type ColumnProfile, type TableProfile } from "../tables/aggregate-profile.js"
import type { AggregatePlan } from "../tables/aggregate-question.js"
import { columnLetter } from "../tables/model.js"
import { itemNotFound } from "./knowledge-view.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { entryVisibility } from "../entries/entry-store.js"

/**
 * `POST /v2/spaces/{s}/knowledge/tables/{entry_id}/aggregate`: a structured aggregate over a whole table, computed by
 * the same code as the computed tables of context packs (`tables/aggregate*.ts`: `profileTable`, `computeAggregate`,
 * exact decimals), with the operation, column and filters given explicitly instead of read from a question. No model.
 * The table is read through `readVisibleTableData`, which checks visibility before and after loading the grid.
 */

const Column = z.string().min(1).max(200)
export const AGGREGATE_OPS = ["sum", "count", "average", "max", "min"] as const

export const AggregateRequestSchema = z.object({
  version_id: z.string().min(1).max(128).optional(),
  sheet: z.union([z.string().min(1).max(200), z.number().int().nonnegative().max(199)]).optional(),
  op: z.enum(AGGREGATE_OPS),
  column: Column.optional(),
  filter: z.array(z.object({ column: Column, equals: z.array(z.string().min(1).max(200)).min(1).max(50) }).strict()).max(8).optional(),
  date: z.object({
    column: Column,
    year: z.number().int().min(1).max(9999).optional(),
    month: z.number().int().min(1).max(12).optional(),
    day: z.number().int().min(1).max(31).optional(),
  }).strict().optional(),
  group_by: Column.optional(),
}).strict()

export type AggregateRequest = z.infer<typeof AggregateRequestSchema>

export type ColumnType = { readonly name: string; readonly letter: string; readonly type: string; readonly unit?: string; readonly currency?: string }

export type AggregateOutcome =
  | { readonly kind: "computed"; readonly body: Record<string, unknown> }
  | { readonly kind: "profile"; readonly columns: readonly ColumnType[] }
  | { readonly kind: "unprofiled" }

/** The reason a table or request cannot be computed: 422 `table_not_computable`, the reason a fixed word. */
function notComputable(reason: string, field?: string): EngineError {
  return new EngineError("table_not_computable", 422, `The table cannot be aggregated: ${reason}`, field)
}

function columnTypeOf(column: ColumnProfile): ColumnType {
  return {
    name: column.name, letter: columnLetter(column.index), type: column.kind,
    ...(column.unit === "" ? {} : { unit: column.unit }), ...(column.currency === "" ? {} : { currency: column.currency }),
  }
}

/** A column by header name (case and width folded, as in questions) or by its letter. */
function resolveColumn(profile: TableProfile, name: string, field: string): ColumnProfile {
  const key = matchKey(name)
  const byName = profile.columns.filter((column) => column.key === key)
  if (byName.length === 1 && byName[0] !== undefined) return byName[0]
  const byLetter = /^[A-Za-z]{1,3}$/u.test(name.trim()) ? profile.columns.find((column) => columnLetter(column.index) === name.trim().toUpperCase()) : undefined
  if (byLetter !== undefined) return byLetter
  throw new EngineError("validation_error", 422, `${field}: no column named ${JSON.stringify(name)}`, field)
}

/** The current version of an entry the caller can read in this Space, or the requested version of it. */
async function versionOf(engine: Engine, auth: AuthContext, spaceId: string, entryId: string, requested: string | undefined): Promise<string> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const row = (await scopeEngine(engine, auth).db.query<{ readonly version_id: string | null }>(
    `/* knowledge-table-version */ SELECT e.current_version_id AS version_id ${scope.from}
      WHERE ${[...scope.where, "e.deleted = FALSE", `e.id = $${params.push(entryId)}`, `e.collection_id = $${params.push(spaceId)}`,
        // A task record is a system file, not a table of the knowledge layer (`paths/task-records-sql.ts`).
        `NOT ${entryIsTaskRecordSql("e")}`].join(" AND ")}`,
    params,
  )).rows[0]
  if (row?.version_id === null || row?.version_id === undefined) throw itemNotFound()
  // A requested version must be one of this entry: `readVisibleTableMetadata` joins it to the entry.
  return requested ?? row.version_id
}

function valueOf(value: AggregateValue): Record<string, unknown> {
  switch (value.kind) {
    case "sum": return { value: formatDecimal(value.value) }
    case "count": return { value: String(value.value) }
    case "average": return { value: formatDecimal(value.value), exact: value.exact, total: formatDecimal(value.total), count: value.count }
    case "extreme": return { value: formatDecimal(value.value), rows: value.at }
    case "groups": return {
      groups: value.groups.slice(0, 100).map((group) => ({ label: group.label, value: formatDecimal(group.value), rows: group.rows })),
      ...(value.groups.length > 100 ? { groups_total: value.groups.length } : {}),
    }
  }
}

export async function aggregateKnowledgeTable(
  engine: Engine, auth: AuthContext,
  input: { readonly spaceId: string; readonly entryId: string; readonly request: Partial<AggregateRequest>; readonly profileOnly?: boolean },
): Promise<AggregateOutcome> {
  const versionId = await versionOf(engine, auth, input.spaceId, input.entryId, input.request.version_id)
  const data = await readVisibleTableData(engine, auth, input.entryId, versionId, input.request.sheet)
  if (data === undefined) throw itemNotFound()
  const budget = new AggregateBudget()
  const admitted = budget.admit(data.grid)
  if (admitted !== undefined) {
    if (input.profileOnly === true) return { kind: "unprofiled" }
    throw notComputable(admitted)
  }
  try {
    const profiled = profileTable(data.sheet, data.grid, budget)
    if ("skip" in profiled) {
      if (input.profileOnly === true) return { kind: "unprofiled" }
      throw notComputable(profiled.skip)
    }
    const { profile } = profiled
    if (input.profileOnly === true) return { kind: "profile", columns: profile.columns.map(columnTypeOf) }
    const request = input.request
    const op = request.op ?? "count"
    if (op !== "count" && request.column === undefined) throw new EngineError("validation_error", 422, "column is required for this op", "column")
    const measure = request.column === undefined ? undefined : resolveColumn(profile, request.column, "column")
    if (measure !== undefined && op !== "count" && measure.kind !== "number") throw notComputable(measure.kind === "number_malformed" ? "malformed_column" : "not_numeric", "column")
    if (measure !== undefined && op === "sum" && measure.nonAdditive) throw notComputable("non_additive_column", "column")
    const groupBy = request.group_by === undefined ? undefined : resolveColumn(profile, request.group_by, "group_by")
    if (groupBy !== undefined && op !== "sum" && op !== "count") throw notComputable("group_op_unsupported", "group_by")
    const equals = (request.filter ?? []).map((filter, index) => ({ column: resolveColumn(profile, filter.column, `filter[${String(index)}].column`), values: filter.equals }))
    const date = request.date === undefined ? undefined : { ...request.date, column: resolveColumn(profile, request.date.column, "date.column") }
    if (date !== undefined && date.column.kind !== "date") throw notComputable(date.column.kind === "date_malformed" ? "unparseable_dates" : "not_a_date_column", "date.column")
    const plan: AggregatePlan = {
      op: groupBy === undefined ? op : "argmax",
      ...(groupBy === undefined ? {} : { groupOp: op === "sum" ? "sum" as const : "count" as const, groupBy: groupBy.index }),
      ...(measure === undefined || op === "count" ? {} : { measure: measure.index }),
      equals: equals.map((filter) => ({ column: filter.column.index, values: filter.values.map(matchKey) })),
      ...(date === undefined ? {} : { date: { column: date.column.index, year: date.year, month: date.month, day: date.day, yearInferred: false } }),
    }
    const computed = computeAggregate(profile, plan, budget)
    if ("skip" in computed) throw notComputable(computed.skip)
    const result = computed.computed
    return {
      kind: "computed",
      body: {
        computed: true, op, ...(measure === undefined || op === "count" ? {} : { column: measure.name }),
        ...(groupBy === undefined ? {} : { group_by: groupBy.name }),
        ...valueOf(result.value),
        ...(measure !== undefined && measure.unit !== "" ? { unit: measure.unit } : {}),
        ...(measure !== undefined && measure.currency !== "" ? { currency: measure.currency } : {}),
        rows_matched: result.matched.length, rows_total: result.totalRows,
        ...(result.skippedEmpty > 0 ? { rows_skipped_empty: result.skippedEmpty } : {}),
        ...(profile.duplicateRows > 0 ? { duplicate_rows: profile.duplicateRows } : {}),
        ...(profile.summaryRows.length > 0 ? { summary_rows_excluded: profile.summaryRows } : {}),
        conditions: {
          filter: equals.map((filter) => ({ column: filter.column.name, equals: filter.values })),
          ...(date === undefined ? {} : { date: { column: date.column.name, ...(date.year === undefined ? {} : { year: date.year }), ...(date.month === undefined ? {} : { month: date.month }), ...(date.day === undefined ? {} : { day: date.day }) } }),
        },
        entry_id: input.entryId, version_id: versionId, ...(data.sheet.name === null ? {} : { sheet: data.sheet.name }), sheet_index: data.sheet.index,
      },
    }
  } catch (error) {
    if (error instanceof AggregateTimeBudgetExceeded) {
      if (input.profileOnly === true) return { kind: "unprofiled" }
      throw notComputable("time_budget")
    }
    throw error
  }
}
