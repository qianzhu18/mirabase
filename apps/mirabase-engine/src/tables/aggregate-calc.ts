import type { TableRow } from "@mirabase/document-parsing"
import { AggregateBudget } from "./aggregate-budget.js"
import { addDecimal, cellDate, cellNumber, compareDecimal, divideDecimal, type Decimal } from "./aggregate-decimal.js"
import { cellPresent, matchKey, rowCell, type TableProfile } from "./aggregate-profile.js"
import type { AggregatePlan } from "./aggregate-question.js"

/**
 * Computes a parsed plan over the whole table. Pure; every data row is visited, with no sampling.
 *
 * A row whose filter cell is empty does not match. A row whose measured cell is empty matches but is left out of the
 * arithmetic and counted in `skippedEmpty`.
 *
 * Grouping by a date column groups by day, not by cell text: `2026-10-01 09:00` and `2026-10-01 15:00` are the same
 * day, as are `2026-10-01` and `2026/10/1`. Group labels are `YYYY-MM-DD`, taken from the date as written with no time
 * zone conversion. If any cell gives only a month (`2026-10`), the grouping is not computed.
 */

export type AggregateGroup = { readonly label: string; readonly value: Decimal; readonly rows: number }

export type AggregateValue =
  | { readonly kind: "sum"; readonly value: Decimal }
  /** `at`: row numbers holding the maximum or minimum. */
  | { readonly kind: "extreme"; readonly value: Decimal; readonly at: readonly number[] }
  | { readonly kind: "count"; readonly value: number }
  | { readonly kind: "average"; readonly value: Decimal; readonly exact: boolean; readonly places: number; readonly total: Decimal; readonly count: number }
  /** `groups` is sorted with the largest first (smallest for `argmin`); `winners` are the groups tied for first. */
  | { readonly kind: "groups"; readonly groups: readonly AggregateGroup[]; readonly winners: readonly AggregateGroup[] }

export type AggregateComputation = {
  readonly plan: AggregatePlan
  readonly totalRows: number
  readonly matched: readonly TableRow[]
  /** Matched rows whose measured (or grouping) cell is empty. */
  readonly skippedEmpty: number
  readonly value: AggregateValue
}

/** Reason a plan cannot be computed. Reported in `route.rules_fired`. */
export type ComputeSkip = "no_matching_rows" | "malformed_column" | "unparseable_dates"

const ZERO: Decimal = { digits: 0n, scale: 0 }

function matches(plan: AggregatePlan, row: TableRow): boolean {
  for (const filter of plan.equals) {
    const cell = rowCell(row, filter.column)
    if (!cellPresent(cell) || !filter.values.includes(matchKey(cell[2]))) return false
  }
  if (plan.date !== undefined) {
    const date = cellDate(rowCell(row, plan.date.column))
    if (date === undefined) return false
    if (plan.date.year !== undefined && date.year !== plan.date.year) return false
    if (plan.date.month !== undefined && date.month !== plan.date.month) return false
    if (plan.date.day !== undefined && date.day !== plan.date.day) return false
  }
  return true
}

/** Decimal places kept for an average: two more than the operands, at least two. */
export function averagePlaces(scale: number): number {
  return Math.max(2, scale + 2)
}

const pad = (value: number): string => String(value).padStart(2, "0")

export function computeAggregate(profile: TableProfile, plan: AggregatePlan, budget: AggregateBudget = new AggregateBudget()): { readonly computed: AggregateComputation } | { readonly skip: ComputeSkip } {
  const matched = profile.rows.filter((row) => { budget.tick(); return matches(plan, row) })
  const base = { plan, totalRows: profile.rows.length, matched }
  if (plan.op === "count") return { computed: { ...base, skippedEmpty: 0, value: { kind: "count", value: matched.length } } }

  const measured: { readonly row: TableRow; readonly value: Decimal }[] = []
  let skippedEmpty = 0
  for (const row of matched) {
    if (plan.measure === undefined) { measured.push({ row, value: { digits: 1n, scale: 0 } }); continue }
    const number = cellNumber(rowCell(row, plan.measure))
    if (number.kind === "empty") skippedEmpty += 1
    else if (number.kind === "other") return { skip: "malformed_column" }
    else measured.push({ row, value: number.value })
  }

  if (plan.op === "argmax" || plan.op === "argmin") {
    if (plan.groupBy === undefined) return { skip: "malformed_column" }
    const byDay = profile.columns.find((column) => column.index === plan.groupBy)?.kind === "date"
    const groups = new Map<string, { label: string; value: Decimal; rows: number }>()
    for (const { row, value } of measured) {
      const cell = rowCell(row, plan.groupBy)
      if (!cellPresent(cell) || cell[2].trim() === "") { skippedEmpty += 1; continue }
      let key = matchKey(cell[2]), label = cell[2].trim()
      if (byDay) {
        const date = cellDate(cell)
        if (date?.day === undefined) return { skip: "unparseable_dates" }
        key = `${String(date.year)}-${pad(date.month)}-${pad(date.day)}`
        label = key
      }
      const group = groups.get(key) ?? { label, value: ZERO, rows: 0 }
      groups.set(key, { label: group.label, value: addDecimal(group.value, value), rows: group.rows + 1 })
    }
    if (groups.size === 0) return { skip: "no_matching_rows" }
    const direction = plan.op === "argmax" ? -1 : 1
    const sorted = [...groups.values()].sort((a, b) => direction * compareDecimal(a.value, b.value) || a.label.localeCompare(b.label, "en"))
    const best = sorted[0]
    if (best === undefined) return { skip: "no_matching_rows" }
    return { computed: { ...base, skippedEmpty, value: { kind: "groups", groups: sorted, winners: sorted.filter((group) => compareDecimal(group.value, best.value) === 0) } } }
  }

  if (plan.op === "sum") {
    // With no matching rows the sum is 0: the filter values come from this table, so "0 rows matched" is a true answer.
    const total = measured.reduce((sum, { value }) => addDecimal(sum, value), ZERO)
    return { computed: { ...base, skippedEmpty, value: { kind: "sum", value: total } } }
  }
  const first = measured[0]
  if (first === undefined) return { skip: "no_matching_rows" }
  if (plan.op === "average") {
    const total = measured.reduce((sum, { value }) => addDecimal(sum, value), ZERO)
    const places = averagePlaces(total.scale)
    return { computed: { ...base, skippedEmpty, value: { kind: "average", ...divideDecimal(total, measured.length, places), places, total, count: measured.length } } }
  }
  const sign = plan.op === "max" ? 1 : -1
  let best = first.value
  for (const { value } of measured) if (sign * compareDecimal(value, best) > 0) best = value
  const at = measured.filter(({ value }) => compareDecimal(value, best) === 0).map(({ row }) => row[0])
  return { computed: { ...base, skippedEmpty, value: { kind: "extreme", value: best, at } } }
}
