import type { TableGrid } from "@mirabase/document-parsing"
import { describe, expect, test } from "vitest"
import { AggregateBudget, aggregateIntent, aggregateTable, MAX_AGGREGATE_CELLS_PER_REQUEST, MAX_AGGREGATE_QUESTION_CHARS, MAX_AGGREGATE_ROWS_PER_REQUEST } from "./aggregate.js"
import { cellDate, cellNumber, MAX_SCALAR_CELL_CHARS } from "./aggregate-decimal.js"
import { profileTable } from "./aggregate-profile.js"
import { describeSheet } from "./model.js"
import { tableOf } from "./aggregate-test-support.js"

// Size and time guarantees of table aggregation: one caller-supplied cell or question cannot stall the synchronous
// computation.

const string = (text: string): Parameters<typeof cellNumber>[0] => [1, text, text, "string"]
function elapsed(run: () => void): number {
  const started = performance.now()
  run()
  return performance.now() - started
}
const CELL_BUDGET_MS = 50

describe("one cell: bounded cost of reading as a number or date", () => {
  const SIZES = [100, 400, 1_600, 6_400, 32_000]
  const SHAPES: readonly (readonly [string, (n: number) => string])[] = [
    ["( + 空格 + 字母（原先四次方回溯的那个）", (n) => `(${" ".repeat(n)}x`],
    ["( + 空格", (n) => `(${" ".repeat(n)}`],
    ["符号 + 空格 + 货币 + 空格 + 字母", (n) => `-${" ".repeat(n)}$${" ".repeat(n)}x`],
    ["数字 + 空格 + 字母 + 空格 + 别的", (n) => `1${" ".repeat(n)}kg${" ".repeat(n)}!`],
    ["千分位写到一半", (n) => `1${",000".repeat(n)},00`],
    ["一长串数字再加一个字母", (n) => `${"9".repeat(n)}${"x".repeat(9)}`],
    ["一长串逗号", (n) => `1${",".repeat(n)}`],
    ["一长串字母", (n) => `5 ${"a".repeat(n)}`],
    ["制表符和不换行空格", (n) => `(${"\t ".repeat(n)}5${"　".repeat(n)}x`],
    ["日期后面一长串", (n) => `2026-10-01 ${"0".repeat(n)}\n${"0".repeat(n)}`],
    ["日期的分隔符一长串", (n) => `2026${"-".repeat(n)}10`],
  ]
  test.each(SHAPES)("%s", (_name, shape) => {
    for (const size of SIZES) {
      const text = shape(size)
      let number: ReturnType<typeof cellNumber> | undefined
      const took = elapsed(() => { number = cellNumber(string(text)); cellDate(string(text)) })
      expect(took, `${String(size)} chars`).toBeLessThan(CELL_BUDGET_MS)
      expect(number?.kind, `${String(size)} chars`).toBe("other")
    }
  })

  test("randomly assembled cells never throw and stay within the bound", () => {
    // A fixed-seed linear congruential generator makes every run use the same inputs.
    let seed = 20261117
    const next = (bound: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % bound }
    const PIECES = ["(", ")", " ", "\t", "-", "+", "−", "$", "s$", "usd", "rmb", "1", "0", "12", ",", ",000", ".", ".5", "台", "kg", "%", "e", "x", "万", ":", "/", "2026-10-01", " ", "１", "😀"]
    for (let round = 0; round < 3_000; round++) {
      const text = Array.from({ length: 1 + next(40) }, () => (PIECES[next(PIECES.length)] ?? "").repeat(1 + (next(10) === 0 ? next(400) : 0))).join("")
      const took = elapsed(() => { cellNumber(string(text)); cellNumber([1, 1, text, "number"]); cellDate(string(text)) })
      expect(took, JSON.stringify(text.slice(0, 80))).toBeLessThan(CELL_BUDGET_MS)
    }
  })

  test("reads every supported number notation", () => {
    const read = (text: string): string => {
      const number = cellNumber(string(text))
      return number.kind === "number" ? `${String(number.value.digits)}e-${String(number.value.scale)} ${number.currency}|${number.unit}` : number.kind
    }
    expect(read("1,234.50")).toBe("123450e-2 |")
    expect(read("$5")).toBe("5e-0 $|")
    expect(read("S$ 1,000")).toBe("1000e-0 s$|")
    expect(read("USD 12.5")).toBe("125e-1 usd|")
    expect(read("rmb100")).toBe("100e-0 rmb|")
    expect(read("88 台")).toBe("88e-0 |台")
    expect(read("(12)")).toBe("-12e-0 |")
    expect(read("( 12.5 kg )")).toBe("-125e-1 |kg")
    expect(read("−3")).toBe("-3e-0 |")
    expect(read("- $ 3")).toBe("-3e-0 $|")
    expect(read("$ -3")).toBe("-3e-0 $|")
    expect(read("0.5")).toBe("5e-1 |")
    expect(read("")).toBe("empty")
    expect(read("   ")).toBe("empty")
    for (const text of ["007", "1,23", "12,34.5", "1.", ".5", "1.2万", "5k", "1e3", "(12", "12)", "-(12)", "--3", "- $ -3", "50%", "1:30", "$", "usd", "abcd$5", "12 kilograms", "1 2", "x", "5 kg extra"]) {
      expect(read(text), text).toBe("other")
    }
    expect(read(`${"9".repeat(MAX_SCALAR_CELL_CHARS)}`)).toMatch(/^9+e-0 \|$/u)
    expect(read(`${"9".repeat(MAX_SCALAR_CELL_CHARS + 1)}`)).toBe("other")
  })
})

describe("one table: bounded cost of profiling and computing with odd cells", () => {
  test("handles a backtracking-prone cell in every row", () => {
    const bad = `"(${" ".repeat(2_000)}x"`
    const table = tableOf(["region,units,note", ...Array.from({ length: 200 }, (_, index) => `East,${String(index + 1)},${bad}`)].join("\n"))
    let outcome: ReturnType<typeof aggregateTable> | undefined
    const took = elapsed(() => { outcome = aggregateTable("total units", table.sheet, table.grid) })
    expect(took).toBeLessThan(500)
    expect(outcome?.kind === "computed" && outcome.aggregate.summary.at(-1)).toBe("Result: 20100")
  })

  test("handles cells with long runs of punctuation", () => {
    const table = tableOf(["region,units,note", ...Array.from({ length: 50 }, (_, index) => `East,${String(index + 1)},"${"!".repeat(30_000)}a"`)].join("\n"))
    expect(elapsed(() => { aggregateTable("total units", table.sheet, table.grid) })).toBeLessThan(500)
  })

  test("rejects a wide table by cell count regardless of row count", () => {
    const wide = (rows: number, columns: number): TableGrid => ({ sheet: null, rows: [
      [1, Array.from({ length: columns }, (_, column) => [column + 1, column === 0 ? "units" : `h${String(column)}`, column === 0 ? "units" : `h${String(column)}`, "string"])],
      ...Array.from({ length: rows }, (_, row): TableGrid["rows"][number] => [row + 2, Array.from({ length: columns }, (_, column) => [column + 1, row, String(row), "number"])]),
    ] })
    const grid = wide(2_000, 500)
    let outcome: ReturnType<typeof aggregateTable> | undefined
    const took = elapsed(() => { outcome = aggregateTable("total units", describeSheet(grid, 0), grid) })
    expect(outcome).toEqual({ kind: "skipped", reason: "cell_cap" })
    expect(took).toBeLessThan(200)
    const inside = wide(Math.floor(MAX_AGGREGATE_CELLS_PER_REQUEST / 500) - 1, 500)
    // A clock that stands still: this line is about the cell count alone. On the real clock a table at the cap can
    // spend the time budget on a loaded machine and come back as `time_budget`, which says nothing about the cap.
    const budget = new AggregateBudget(() => 0)
    expect(aggregateTable("total h7", describeSheet(inside, 0), inside, { budget })).toMatchObject({ kind: "computed" })
    // The same budget has no cells left for a second table of any width.
    expect(aggregateTable("total h7", describeSheet(inside, 0), inside, { budget })).toEqual({ kind: "skipped", reason: "cell_cap" })
  })

  test("caps the total amount of text", () => {
    const table = tableOf(["region,units,note", ...Array.from({ length: 100 }, (_, index) => `East,${String(index + 1)},${"字".repeat(30_000)}`)].join("\n"))
    expect(aggregateTable("total units", table.sheet, table.grid)).toEqual({ kind: "skipped", reason: "cell_cap" })
  })

  test("tables in one request share one row budget", () => {
    const table = tableOf(["region,units", ...Array.from({ length: Math.floor(MAX_AGGREGATE_ROWS_PER_REQUEST * 0.6) }, (_, index) => `r${String(index)},1`)].join("\n"))
    const budget = new AggregateBudget()
    expect(aggregateTable("total units", table.sheet, table.grid, { budget }).kind).toBe("computed")
    expect(aggregateTable("total units", table.sheet, table.grid, { budget })).toEqual({ kind: "skipped", reason: "row_cap" })
  })

  test("stops without computing or throwing when the time budget is spent", () => {
    const table = tableOf(["region,units", ...Array.from({ length: 2_000 }, (_, index) => `r${String(index)},1`)].join("\n"))
    let clock = 0
    const budget = new AggregateBudget(() => { clock += 10; return clock }, 25)
    expect(aggregateTable("total units", table.sheet, table.grid, { budget })).toEqual({ kind: "skipped", reason: "time_budget" })
    // The budget is already overspent, so later tables in this request are not computed either.
    expect(aggregateTable("total units", table.sheet, table.grid, { budget })).toEqual({ kind: "skipped", reason: "time_budget" })
    expect(aggregateTable("total units", table.sheet, table.grid).kind).toBe("computed")
  })

  test("a long cell is neither a filter value nor a total label", () => {
    const long = `Singapore ${"x".repeat(200)}`
    const { sheet, grid } = tableOf(["region,units", `${long},1`, "Johor,2"].join("\n"))
    const profiled = profileTable(sheet, grid)
    expect("profile" in profiled && [...profiled.profile.columns[0]?.values.keys() ?? []]).toEqual(["johor"])
  })
})

describe("one question: bounded length", () => {
  const table = tableOf(["region,units", ...Array.from({ length: 9_000 }, (_, index) => `aa${String(index)} bb,${String(index)}`)].join("\n"))
  test("does not read a question over the limit or run the lexicon on it", () => {
    const long = `total units ${"aa bb ".repeat(3_000)}`
    expect(long.length).toBeGreaterThan(MAX_AGGREGATE_QUESTION_CHARS)
    expect(elapsed(() => { expect(aggregateIntent(long)).toBe(false) })).toBeLessThan(CELL_BUDGET_MS)
    expect(elapsed(() => { expect(aggregateTable(long, table.sheet, table.grid)).toEqual({ kind: "none" }) })).toBeLessThan(CELL_BUDGET_MS)
  })
  test("handles a table with many distinct values within the limits", () => {
    const question = `total units ${"aa bb ".repeat(60)}`.slice(0, MAX_AGGREGATE_QUESTION_CHARS)
    let outcome: ReturnType<typeof aggregateTable> | undefined
    expect(elapsed(() => { outcome = aggregateTable(question, table.sheet, table.grid) })).toBeLessThan(500)
    expect(outcome?.kind).toBe("skipped")
  })
  test("handles adversarial questions made of long runs of spaces, punctuation, digits and months", () => {
    const profiled = tableOf(["date,region,units", "2026-10-01,East,1", "2026-10-02,West,2"].join("\n"))
    for (const piece of [" ", "?", "-", "2026-", "oct ", "10 月", "total ", "(", "1,", "a ", "和", "= "]) {
      const question = `total units ${piece.repeat(400)}`.slice(0, MAX_AGGREGATE_QUESTION_CHARS)
      expect(elapsed(() => { aggregateTable(question, profiled.sheet, profiled.grid) }), JSON.stringify(piece)).toBeLessThan(CELL_BUDGET_MS)
    }
  })
})
