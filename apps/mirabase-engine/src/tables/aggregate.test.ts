import type { TableGrid } from "@mirabase/document-parsing"
import { describe, expect, test } from "vitest"
import { aggregateIntent, aggregateTable, aggregateText, COMPUTED_TABLE_MARKER, type TableAggregateOutcome } from "./aggregate.js"
import { orderRows, ordersCsv, tableOf } from "./aggregate-test-support.js"
import type { TableSheet } from "./model.js"

const ORDERS = tableOf(ordersCsv(), "orders.csv")

function run(question: string, table: { readonly sheet: TableSheet; readonly grid: TableGrid } = ORDERS): TableAggregateOutcome {
  return aggregateTable(question, table.sheet, table.grid)
}

/** Text of the computed entry with detail, or `skipped:<reason>` or `none`. */
function text(question: string, table?: { readonly sheet: TableSheet; readonly grid: TableGrid }): string {
  const outcome = run(question, table)
  return outcome.kind === "computed" ? aggregateText(outcome.aggregate, { detail: true }) : outcome.kind === "skipped" ? `skipped:${outcome.reason}` : "none"
}

/** The part after the colon on the `Result:` line. */
function result(question: string, table?: { readonly sheet: TableSheet; readonly grid: TableGrid }): string {
  const body = text(question, table)
  return /^Result: (.*)$/mu.exec(body)?.[1] ?? body
}

describe("the orders table", () => {
  // Reference numbers are computed from the fixture rows, not through the code under test.
  const rows = orderRows()
  const singaporeOctober = rows.filter((row) => row.region === "新加坡" && row.date.startsWith("2026-10-"))

  test("fixture: 60 rows, Singapore in October 2026 sums to 1320, and neither filter alone gives that number", () => {
    expect(rows).toHaveLength(60)
    expect(singaporeOctober).toHaveLength(20)
    expect(singaporeOctober.reduce((sum, row) => sum + row.units, 0)).toBe(1320)
    expect(singaporeOctober.map((row) => row.units)).toEqual(expect.arrayContaining([88, 76]))
    expect(rows.filter((row) => row.region === "新加坡").reduce((sum, row) => sum + row.units, 0)).not.toBe(1320)
    expect(rows.filter((row) => row.date.startsWith("2026-10-")).reduce((sum, row) => sum + row.units, 0)).not.toBe(1320)
    expect(new Set(rows.map((row) => row.region)).size).toBe(3)
    expect(new Set(rows.map((row) => row.sku)).size).toBe(3)
  })

  test("sums Singapore for October 2026 to 1320 and states the operation, the filters, 20 of 60 rows and the rows themselves", () => {
    const body = text("2026 年 10 月新加坡一共卖了多少台？")
    const lines = body.split("\n")
    expect(lines.slice(0, 5)).toEqual([
      COMPUTED_TABLE_MARKER,
      'Operation: sum of column "units"',
      'Filter: region = "新加坡"; date in 2026-10',
      "Rows: 20 of 60 rows matched the filter",
      "Result: 1320",
    ])
    expect(lines[5]).toBe("Matching rows (20 of 60 rows):")
    expect(lines[6]).toBe("row,date,channel,region,sku,units")
    const listed = lines.slice(7)
    expect(listed).toHaveLength(20)
    for (const line of listed) expect(line).toMatch(/^\d+,2026-10-\d\d,[^,]+,新加坡,LH-0\d-[^,]+,\d+$/u)
    expect(listed.reduce((sum, line) => sum + Number(line.split(",").at(-1)), 0)).toBe(1320)
    const csvLines = ordersCsv().split("\n")
    for (const line of listed) expect(csvLines[Number(line.split(",")[0]) - 1]).toBe(line.slice(line.indexOf(",") + 1))
  })

  test("the summary-only form has five lines and no detail", () => {
    const outcome = run("2026 年 10 月新加坡一共卖了多少台？")
    if (outcome.kind !== "computed") throw new Error("expected a computed aggregate")
    const brief = aggregateText(outcome.aggregate, { detail: false })
    expect(brief.split("\n")).toHaveLength(5)
    expect(brief).toContain("Result: 1320")
    expect(brief).toContain("20 of 60 rows")
    expect(brief).not.toContain("Matching rows")
    expect(outcome.aggregate.scannedRows).toBe(60)
  })

  test("infers a missing year from the table and says so", () => {
    const body = text("10 月新加坡一共卖了多少台")
    expect(body).toContain("Result: 1320")
    expect(body).toContain('Filter: region = "新加坡"; date in 2026-10 (the question gave no year; 2026 is the only year in this table that has it)')
  })

  test("groups and sums for a which-SKU question and lists every group", () => {
    const totals = new Map<string, { sum: number; rows: number }>()
    for (const row of rows) totals.set(row.sku, { sum: (totals.get(row.sku)?.sum ?? 0) + row.units, rows: (totals.get(row.sku)?.rows ?? 0) + 1 })
    const ranked = [...totals].sort((a, b) => b[1].sum - a[1].sum)
    expect(ranked[0]![1].sum).toBeGreaterThan(ranked[1]![1].sum)
    const lines = text("哪个 SKU 卖得最多").split("\n")
    expect(lines).toEqual([
      COMPUTED_TABLE_MARKER,
      'Operation: sum of column "units" for each value of column "sku"; the sku with the largest sum',
      "Filter: none (all rows)",
      "Rows: all 60 rows",
      `Result: sku = "${ranked[0]![0]}" with ${String(ranked[0]![1].sum)}`,
      "Groups (3 of 3 groups, largest first):",
      "sku,sum of units,rows",
      ...ranked.map(([sku, total]) => `${sku},${String(total.sum)},${String(total.rows)}`),
    ])
  })

  test("computes count, average, maximum, minimum and the smallest group", () => {
    expect(result("新加坡 10 月有多少笔订单")).toBe("20")
    expect(result("10 月新加坡平均卖了多少台")).toBe("66 (average of 20 values; sum 1320; exact)")
    const max = Math.max(...singaporeOctober.map((row) => row.units))
    expect(result("2026 年 10 月新加坡单笔最多卖了多少台")).toMatch(new RegExp(`^${String(max)} \\(row \\d+\\)$`, "u"))
    const johor = rows.filter((row) => row.region === "柔佛")
    expect(result("柔佛单笔最少卖了多少台")).toMatch(new RegExp(`^${String(Math.min(...johor.map((row) => row.units)))} \\(row \\d+\\)$`, "u"))
    expect(result("一共卖了多少台")).toBe(String(rows.reduce((sum, row) => sum + row.units, 0)))
    const byChannel = new Map<string, number>()
    for (const row of rows.filter((item) => item.region === "新加坡")) byChannel.set(row.channel, (byChannel.get(row.channel) ?? 0) + row.units)
    const least = [...byChannel].sort((a, b) => a[1] - b[1])[0]!
    expect(result("新加坡哪个渠道卖得最少")).toBe(`channel = "${least[0]}" with ${String(least[1])}`)
  })

  test("lists no rows without a filter and reports zero matching rows as such", () => {
    expect(text("一共卖了多少台")).not.toContain("Matching rows")
    expect(text("一共卖了多少台")).toContain("Rows: all 60 rows")
    const none = text("3 月新加坡一共卖了多少台")
    expect(none).toContain("Rows: 0 of 60 rows matched the filter")
    expect(none).toContain("Result: 0")
    expect(none).toContain("date in month 03 (the question gave no year; no row of this table falls in it)")
    expect(text("3 月新加坡平均卖了多少台")).toBe("skipped:no_matching_rows")
    expect(text("3 月哪个 SKU 卖得最多")).toBe("skipped:no_matching_rows")
  })

  test("each result says it covers only its own table when several tables are computed", () => {
    const outcome = run("一共卖了多少台")
    if (outcome.kind !== "computed") throw new Error("expected a computed aggregate")
    const lines = aggregateText(outcome.aggregate, { detail: true, tables: 2 }).split("\n")
    expect(lines[0]).toBe(COMPUTED_TABLE_MARKER)
    expect(lines[1]).toBe("Scope: this table only. 2 tables matched this question, each computed separately; they are not added together.")
    expect(aggregateText(outcome.aggregate, { detail: true, tables: 1 })).not.toContain("Scope:")
  })

  test("a non-aggregation question reads no table and returns nothing", () => {
    expect(aggregateIntent("订单表的负责人是谁")).toBe(false)
    expect(run("订单表的负责人是谁")).toEqual({ kind: "none" })
    expect(run("units on 2026-10-05 in 柔佛")).toEqual({ kind: "none" })
  })
})

describe("number notation", () => {
  test("sums thousands separators, currency symbols, negatives and accounting parentheses in exact decimal", () => {
    const table = tableOf(["id,region,amount", '1,新加坡,"$1,234.50"', "2,新加坡,$0.10", "3,新加坡,$0.20", '4,新加坡,"($34.80)"', "5,柔佛,$5.00", "6,新加坡,-$200.00"].join("\n"))
    const body = text("新加坡的 amount 合计", table)
    expect(body).toContain("Rows: 5 of 6 rows matched the filter")
    expect(body).toContain("Result: $1000.00")
  })

  test("reads currency written as a code or as a symbol with letters", () => {
    expect(result("新加坡的 amount 合计", tableOf(["id,region,amount", "1,新加坡,USD 12.50", '2,新加坡,"USD 1,000"', "3,柔佛,USD 5"].join("\n")))).toBe("USD 1012.50")
    expect(result("新加坡的 amount 合计", tableOf(["id,region,amount", "1,新加坡,S$12.50", "2,新加坡,S$7.50", "3,柔佛,S$5"].join("\n")))).toBe("S$20.00")
    // Two currencies in one column are not computed.
    expect(text("新加坡的 amount 合计", tableOf(["id,region,amount", "1,新加坡,S$12.50", "2,新加坡,$7.50", "3,柔佛,S$5"].join("\n")))).toBe("skipped:malformed_column")
  })

  test("adds decimals without floating-point error", () => {
    const table = tableOf(["region,amount", "新加坡,0.1", "新加坡,0.2", "柔佛,0.7", "新加坡,0.3"].join("\n"))
    expect(result("新加坡的 amount 合计", table)).toBe("0.6")
    expect(result("amount 合计", table)).toBe("1.3")
    expect(0.1 + 0.2 + 0.3).not.toBe(0.6)
  })

  test("carries the unit written in the cells into the result", () => {
    const table = tableOf(["id,region,数量", "1,新加坡,88 台", "2,新加坡,76 台", "3,柔佛,12 台"].join("\n"))
    expect(result("新加坡一共卖了多少台", table)).toBe("164 台")
  })

  test("leaves empty cells out of the arithmetic and reports their count", () => {
    const table = tableOf(["region,sku,units", "新加坡,A,10", "新加坡,B,", "新加坡,C,20", "柔佛,A,5", "新加坡,A,"].join("\n"))
    const body = text("新加坡一共卖了多少台", table)
    expect(body).toContain('Rows: 4 of 5 rows matched the filter; 2 of them left out for an empty "units" cell')
    expect(body).toContain("Result: 30")
    // The average covers only rows that have a value.
    expect(result("新加坡平均卖了多少台", table)).toBe("15 (average of 2 values; sum 30; exact)")
    expect(result("新加坡有多少笔订单", table)).toBe("4")
  })

  test("rounds an inexact average to two more places than the operands, at least two, and says so", () => {
    const table = tableOf(["region,units,price", "新加坡,10,1.5", "新加坡,10,2.25", "新加坡,11,3.125", "柔佛,5,9"].join("\n"))
    expect(result("新加坡的平均 units", table)).toBe("10.33 (average of 3 values; sum 31; rounded half up to 2 decimal places)")
    expect(result("新加坡的平均 price", table)).toBe("2.29167 (average of 3 values; sum 6.875; rounded half up to 5 decimal places)")
    expect(result("柔佛的平均 price", table)).toBe("9 (average of 1 values; sum 9; exact)")
  })

  test("lists every group tied for first", () => {
    const table = tableOf(["sku,units", "A,10", "B,7", "A,5", "B,8", "C,1"].join("\n"))
    expect(result("哪个 sku 卖得最多", table)).toBe('tie between sku = "A" and sku = "B", each with 15')
    expect(result("哪个 sku 的订单最多", table)).toBe('tie between sku = "A" and sku = "B", each with 2 rows')
  })

  test("gives every row number of a repeated maximum, or only the first few when there are many", () => {
    const table = tableOf(["region,units", ...Array.from({ length: 8 }, () => "新加坡,9"), "柔佛,3"].join("\n"))
    expect(result("新加坡单笔最多卖了多少台", table)).toBe("9 (rows 2, 3, 4, 5, 6 and 3 more)")
  })
})

describe("malformed tables", () => {
  const CLEAN = ["region,sku,units", "新加坡,A,10", "新加坡,B,20", "柔佛,A,5"]
  const QUESTION = "新加坡一共卖了多少台"

  test("computes a clean table", () => {
    expect(result(QUESTION, tableOf(CLEAN.join("\n")))).toBe("30")
  })

  test("excludes verified total and subtotal rows and refuses the table when they do not add up", () => {
    const excluded = (body: string): string => /^Rows: (.*)$/mu.exec(body)?.[1] ?? body
    for (const total of ["合计,,35", "Total:,,35"]) {
      const body = text(QUESTION, tableOf([...CLEAN, total].join("\n")))
      expect(body).toContain("Result: 30")
      expect(excluded(body)).toBe("2 of 3 rows matched the filter; 1 total/subtotal row of the table (row 5) excluded, not counted as data")
    }
    const subtotal = text(QUESTION, tableOf([...CLEAN.slice(0, 3), "小计,,30", CLEAN[3]!].join("\n")))
    expect(subtotal).toContain("Result: 30")
    expect(excluded(subtotal)).toContain("(row 4) excluded")
    expect(text(QUESTION, tableOf([...CLEAN, "合计,,36"].join("\n")))).toBe("skipped:summary_rows")
    expect(text(QUESTION, tableOf([...CLEAN.slice(0, 3), "小计,,31", CLEAN[3]!].join("\n")))).toBe("skipped:summary_rows")
    // An unlabelled row holding only a number.
    expect(text(QUESTION, tableOf([...CLEAN, ",,35"].join("\n")))).toBe("skipped:summary_rows")
  })

  test("a cell with a SUM formula must add up as well", () => {
    const table = tableOf(CLEAN.join("\n"))
    const withSum = (value: number): TableGrid => ({ ...table.grid, rows: [...table.grid.rows, [5, [[1, "新加坡", "新加坡", "string"], [3, value, String(value), "number", "SUM(C2:C4)"]]]] })
    expect(text(QUESTION, { sheet: table.sheet, grid: withSum(35) })).toContain("Result: 30")
    expect(text(QUESTION, { sheet: table.sheet, grid: withSum(40) })).toBe("skipped:summary_rows")
  })

  test("refuses truncated tables, missing headers, merged cells, hidden rows or columns, duplicate headers and tables without data rows", () => {
    const { sheet, grid } = tableOf(CLEAN.join("\n"))
    expect(text(QUESTION, { sheet: { ...sheet, truncated: true }, grid })).toBe("skipped:table_truncated")
    expect(text(QUESTION, { sheet: { ...sheet, header_row: null }, grid })).toBe("skipped:no_header_row")
    expect(text(QUESTION, { sheet: { ...sheet, merges: ["A2:A3"] }, grid })).toBe("skipped:merged_cells")
    expect(text(QUESTION, { sheet: { ...sheet, hidden_rows: [3] }, grid })).toBe("skipped:hidden_rows_or_columns")
    expect(text(QUESTION, { sheet: { ...sheet, hidden_columns: [2] }, grid })).toBe("skipped:hidden_rows_or_columns")
    expect(text(QUESTION, { sheet: { ...sheet, hidden: true }, grid })).toBe("skipped:hidden_rows_or_columns")
    const renamed = { ...sheet, columns: sheet.columns.map((column) => column.index === 2 ? { ...column, name: "Region" } : column) }
    expect(text(QUESTION, { sheet: renamed, grid })).toBe("skipped:duplicate_headers")
    expect(text(QUESTION, { sheet, grid: { ...grid, rows: grid.rows.slice(0, 1) } })).toBe("skipped:no_data_rows")
  })

  test("a table whose numbers all carry units has its header detected and is computed", () => {
    const outcome = text(QUESTION, tableOf(["region,数量", "新加坡,88 台", "新加坡,76 台", "柔佛,12 台"].join("\n")))
    expect(outcome).toContain("164")
    expect(outcome).not.toContain("skipped")
  })

  test("an all-text table has its header detected but nothing to sum", () => {
    expect(text(QUESTION, tableOf(["region,门店", "新加坡,乌节路", "柔佛,新山"].join("\n")))).toBe("skipped:no_measure_column")
  })

  test("a table whose first row names no column has no detectable header and is not computed", () => {
    expect(text(QUESTION, tableOf(["新加坡,乌节路", "柔佛,新山"].join("\n")))).toBe("skipped:no_header_row")
  })

  test("refuses a measure column mixed with other content", () => {
    expect(text(QUESTION, tableOf(["region,sku,units", "新加坡,A,10", "新加坡,B,N/A", "柔佛,A,5", "柔佛,B,6"].join("\n")))).toBe("skipped:malformed_column")
    expect(text(QUESTION, tableOf(["region,sku,units", "新加坡,A,10", "新加坡,B,约 20", "柔佛,A,5", "柔佛,B,6"].join("\n")))).toBe("skipped:malformed_column")
  })
})

describe("XLSX-style tables", () => {
  test("names the worksheet when it has a name and computes formatted numbers from stored values", () => {
    const base = tableOf(["region,units", "新加坡,1", "柔佛,2"].join("\n"))
    const sheet: TableSheet = { ...base.sheet, name: "十月" }
    const grid: TableGrid = { sheet: "十月", rows: [
      base.grid.rows[0]!,
      [2, [[1, "新加坡", "新加坡", "string"], [2, 1234.5, "1,235", "number"]]],
      [3, [[1, "新加坡", "新加坡", "string"], [2, 0.25, "0", "number"]]],
      [4, [[1, "柔佛", "柔佛", "string"], [2, 7, "7", "number"]]],
    ] }
    const body = text("新加坡的 units 合计", { sheet, grid })
    expect(body.split("\n")[1]).toBe('Sheet: "十月"')
    expect(body).toContain("Result: 1234.75")
  })
})
