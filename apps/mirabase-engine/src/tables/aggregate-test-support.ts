import type { TableGrid } from "@mirabase/document-parsing"
import { parseTextFile } from "../adapters/parsers.js"
import { TableMetadataSchema, type TableSheet } from "./model.js"

/** Test fixtures for table aggregation: a 60-row orders table and a helper that parses CSV text into a table. */

export type OrderRow = { readonly date: string; readonly channel: string; readonly region: string; readonly sku: string; readonly units: number }

/** The 20 Singapore rows for October 2026; they sum to 1320. */
const SINGAPORE_OCTOBER_UNITS = [88, 76, 54, 61, 70, 45, 92, 38, 66, 73, 59, 81, 47, 64, 55, 78, 69, 52, 83, 69] as const
const SKUS = ["LH-01-雾白", "LH-02-曜黑", "LH-03-松绿"] as const
const CHANNELS = ["Merlion 渠道", "官网", "Lazada"] as const

/**
 * 60 rows: Singapore 30 (20 in October, 6 in September, 4 in November), Johor 16, Jakarta 14, with three SKUs and three
 * channels. Filtering by region alone or by month alone does not give 1320, so a test fails if half the filter is
 * dropped.
 */
export function orderRows(): readonly OrderRow[] {
  const day = (index: number): string => String((index % 28) + 1).padStart(2, "0")
  const pick = <T>(list: readonly T[], index: number): T => list[index % list.length] as T
  const rows: OrderRow[] = []
  SINGAPORE_OCTOBER_UNITS.forEach((units, index) => rows.push({ date: `2026-10-${day(index)}`, channel: pick(CHANNELS, index), region: "新加坡", sku: pick(SKUS, index), units }))
  for (let index = 0; index < 6; index++) rows.push({ date: `2026-09-${day(index * 3)}`, channel: pick(CHANNELS, index), region: "新加坡", sku: pick(SKUS, index + 1), units: 40 + index * 3 })
  for (let index = 0; index < 4; index++) rows.push({ date: `2026-11-${day(index * 5)}`, channel: pick(CHANNELS, index + 1), region: "新加坡", sku: pick(SKUS, index + 2), units: 30 + index * 7 })
  for (let index = 0; index < 16; index++) rows.push({ date: `2026-${index % 2 === 0 ? "10" : "09"}-${day(index * 2)}`, channel: pick(CHANNELS, index + 2), region: "柔佛", sku: pick(SKUS, index), units: 25 + index * 4 })
  for (let index = 0; index < 14; index++) rows.push({ date: `2026-${index % 3 === 0 ? "11" : "10"}-${day(index + 9)}`, channel: pick(CHANNELS, index), region: "雅加达", sku: pick(SKUS, index * 2), units: 18 + index * 5 })
  // Shuffled deterministically so matching rows are not contiguous.
  return rows.map((row, index) => ({ row, key: (index * 37) % 60 })).sort((a, b) => a.key - b.key).map(({ row }) => row)
}

export function ordersCsv(rows: readonly OrderRow[] = orderRows()): string {
  return ["date,channel,region,sku,units", ...rows.map((row) => `${row.date},${row.channel},${row.region},${row.sku},${String(row.units)}`)].join("\n")
}

/** Parses with the real CSV parser, so test tables have the same shape as ingested ones. */
export function tableOf(csv: string, filename = "table.csv"): { readonly sheet: TableSheet; readonly grid: TableGrid } {
  const parsed = parseTextFile({ filename, mime: "text/csv", bytes: Buffer.from(csv) })
  const sheet = TableMetadataSchema.parse(parsed.meta?.["table"]).sheets[0]
  const grid = parsed.tableGrids?.[0]
  if (sheet === undefined || grid === undefined) throw new Error("fixture did not parse as a table")
  return { sheet, grid }
}
