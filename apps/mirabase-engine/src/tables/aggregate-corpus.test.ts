import type { TableGrid } from "@mirabase/document-parsing"
import { describe, expect, test } from "vitest"
import { aggregateTable, aggregateText } from "./aggregate.js"
import { orderRows, ordersCsv, tableOf } from "./aggregate-test-support.js"
import type { TableSheet } from "./model.js"

// Corpus of aggregation questions, Chinese and English, over many table shapes. Each case is either one correct number
// or a deliberate refusal (`skipped:<reason>`). A computed number is served as authoritative evidence, so every refusal
// here is part of the specification.

type Table = { readonly sheet: TableSheet; readonly grid: TableGrid }
const csv = (...lines: string[]): Table => tableOf(lines.join("\n"))

/** Returns `Filter | Result`, `skipped:<reason>` or `none`. */
function answer(question: string, table: Table): string {
  const outcome = aggregateTable(question, table.sheet, table.grid)
  if (outcome.kind !== "computed") return outcome.kind === "skipped" ? `skipped:${outcome.reason}` : "none"
  const lines = aggregateText(outcome.aggregate, { detail: false }).split("\n")
  const line = (prefix: string): string => lines.find((item) => item.startsWith(prefix))?.slice(prefix.length) ?? ""
  return `${line("Filter: ")} | ${line("Result: ")}`
}
const rowsLine = (question: string, table: Table): string => {
  const outcome = aggregateTable(question, table.sheet, table.grid)
  return outcome.kind === "computed" ? outcome.aggregate.summary.find((line) => line.startsWith("Rows: ")) ?? "" : `skipped`
}
const refused = (text: string): boolean => text.startsWith("skipped:")

const ORDERS = tableOf(ordersCsv(), "orders.csv")
const ROWS = orderRows()
const sum = (rows: readonly { readonly units: number }[]): number => rows.reduce((total, row) => total + row.units, 0)
const ALL = sum(ROWS)
const SINGAPORE = sum(ROWS.filter((row) => row.region === "新加坡"))

describe("computes readable questions over the orders table", () => {
  test.each([
    ["2026 年 10 月新加坡一共卖了多少台？", 'region = "新加坡"; date in 2026-10 | 1320'],
    ["2026年10月新加坡总共卖出多少台", 'region = "新加坡"; date in 2026-10 | 1320'],
    ["新加坡 2026-10 的 units 总和", 'region = "新加坡"; date in 2026-10 | 1320'],
    ["新加坡一共卖了多少台", `region = "新加坡" | ${String(SINGAPORE)}`],
    ["新加坡的总销量是多少", `region = "新加坡" | ${String(SINGAPORE)}`],
    ["region = 新加坡 的 units 合计", `region = "新加坡" | ${String(SINGAPORE)}`],
    ["一共卖了多少台", `none (all rows) | ${String(ALL)}`],
    ["一共卖了多少台呢？", `none (all rows) | ${String(ALL)}`],
    ["total units", `none (all rows) | ${String(ALL)}`],
    ["What is the total units from the table?", `none (all rows) | ${String(ALL)}`],
    ["新加坡和柔佛一共卖了多少台", `region is one of "新加坡", "柔佛" | ${String(sum(ROWS.filter((row) => row.region !== "雅加达")))}`],
    ["新加坡、柔佛一共卖了多少台", `region is one of "新加坡", "柔佛" | ${String(sum(ROWS.filter((row) => row.region !== "雅加达")))}`],
    ["新加坡一共有多少笔订单", `region = "新加坡" | 30`],
    ["那柔佛 2026 年 10 月一共卖了多少台？", `region = "柔佛"; date in 2026-10 | ${String(sum(ROWS.filter((row) => row.region === "柔佛" && row.date.startsWith("2026-10-"))))}`],
  ])("%s", (question, expected) => {
    expect(answer(question, ORDERS)).toBe(expected)
  })
})

describe("short words that carry a condition", () => {
  test.each([
    "total units this month", "how many units were sold this month in total", "that month total units", "total units last month", "total units from October",
    "本月份一共卖了多少台", "这个月份一共卖了多少台", "本月一共卖了多少台", "那时一共卖了多少台", "那里一共卖了多少台", "那个月一共卖了多少台", "新加坡那天一共卖了多少台", "当中一共卖了多少台",
    // A single Chinese character is not a word on its own: `总部` is not `总` plus `部`.
    "总部一共卖了多少台", "台中一共卖了多少台", "总监一共卖了多少台", "元旦一共卖了多少台", "几乎一共卖了多少台", "本部一共卖了多少台",
  ])("%s: not computed", (question) => {
    expect(answer(question, ORDERS)).toBe("skipped:unrecognized_words")
  })
})

describe("two- and three-letter values", () => {
  const STATES = csv("date,country,units", "2026-10-01,MY,10", "2026-10-02,SG,20", "2026-10-03,US,30", "2026-10-04,OR,40", "2026-10-05,CA,50", "2026-10-06,WA,60", "2026-10-07,IN,70")
  test("a short word in the question is not a code in the table", () => {
    expect(answer("what is my total units", STATES)).toBe("skipped:unrecognized_words")
    expect(answer("show us the total units", STATES)).toBe("skipped:unrecognized_words")
    expect(answer("total units in CA or WA", STATES)).toBe("skipped:unrecognized_words")
    // `in` is a function word here, not the code for India.
    expect(answer("total units in the table", STATES)).toBe("none (all rows) | 280")
  })
  test("a value filters only when written exactly as in the table, case included", () => {
    expect(answer("total units in CA", STATES)).toBe('country = "CA" | 50')
    expect(answer("total units in CA and WA", STATES)).toBe('country is one of "CA", "WA" | 110')
    expect(answer("total units for SG", STATES)).toBe('country = "SG" | 20')
    expect(answer("total units in ca", STATES)).toBe("skipped:unrecognized_words")
    // Upper-case `IN` matches the table but is also a stop word: two readings, so not computed.
    expect(answer("total units for IN", STATES)).toBe("skipped:ambiguous_value")
  })
  test("a table value written as a lower-case short word is not a filter", () => {
    const lower = csv("date,owner,units", "2026-10-01,my,10", "2026-10-02,us,20", "2026-10-03,kim,30")
    expect(refused(answer("what is my total units", lower))).toBe(true)
    expect(answer("total units for kim", lower)).toBe('owner = "kim" | 30')
  })
})

describe("meaningful punctuation and double questions", () => {
  test.each([
    "total units where region != 新加坡", "total units -新加坡", "total units / total orders", "total units # 新加坡", "total units; 新加坡",
    "新加坡一共卖了多少台?柔佛呢?", "新加坡一共卖了多少台。柔佛呢", "total units > 50", "total units 新加坡 + 柔佛", "total units ~新加坡",
  ])("%s: not computed as one question", (question) => {
    expect(answer(question, ORDERS)).toBe("skipped:unrecognized_words")
  })
  test("two values of one column separated by other words are two questions, not one filter", () => {
    expect(answer("新加坡一共卖了多少台，柔佛呢", ORDERS)).toBe("skipped:ambiguous_filter")
    expect(answer("新加坡一共卖了多少台 柔佛", ORDERS)).toBe("skipped:ambiguous_filter")
  })
  test("a mid-sentence `呢` joins two questions and is not computed; a final `呢` is fine", () => {
    expect(answer("新加坡，柔佛呢，一共卖了多少台", ORDERS)).toMatch(/^skipped:/u)
    expect(answer("新加坡柔佛呢一共卖了多少台", ORDERS)).toMatch(/^skipped:/u)
    expect(answer("新加坡一共卖了多少台呢", ORDERS)).not.toMatch(/^skipped:/u)
  })
  test("an equals sign counts only between a header and a value of that column", () => {
    expect(answer("units 合计 = 新加坡", ORDERS)).toBe("skipped:unrecognized_words")
    expect(answer("channel = 新加坡 的 units 合计", ORDERS)).toBe("skipped:unrecognized_words")
  })
})

describe("grouping by day", () => {
  test("several times on one day form one group", () => {
    const table = csv("time,region,units", "2026-10-01 09:00,SG,50", "2026-10-01 15:00,SG,50", "2026-10-02 10:00,SG,60", "2026-10-03 10:00,SG,10")
    expect(answer("which day sold the most units", table)).toBe('none (all rows) | time = "2026-10-01" with 100')
    expect(answer("哪天卖得最多", table)).toBe('none (all rows) | time = "2026-10-01" with 100')
  })
  test("two spellings of one day form one group", () => {
    const table = csv("date,region,units", "2026-10-01,SG,50", "2026/10/1,SG,50", "2026-10-02,SG,60", "2026-10-03,SG,10")
    expect(answer("which day sold the most units", table)).toBe('none (all rows) | date = "2026-10-01" with 100')
  })
  test("a cell with only a month is not computed", () => {
    const table = csv("date,region,units", "2026-10-01,SG,50", "2026-10,SG,50", "2026-10-02,SG,60")
    expect(answer("which day sold the most units", table)).toBe("skipped:unparseable_dates")
  })
})

describe("total and subtotal rows", () => {
  test.each(["合计", "合 计", "Total", "Total:", "Grand Total 2026", "East Total", "总计(台)", "本页小计", "TOTAL", "总 计："])("excludes a row labelled %s whose number matches and computes the rest", (label) => {
    const table = csv("region,units", "East,10", "West,20", `${label},30`)
    expect(answer("total units", table)).toBe("none (all rows) | 30")
    expect(rowsLine("total units", table)).toBe("Rows: all 2 rows; 1 total/subtotal row of the table (row 4) excluded, not counted as data")
    expect(answer("how many rows", table)).toBe("none (all rows) | 2")
  })
  test("handles subtotals together with a grand total", () => {
    const table = csv("region,sku,units", "East,A,10", "East,B,20", "Sub-total,,30", "West,A,5", "West,B,7", "小计,,12", "Grand total,,42")
    expect(answer("total units", table)).toBe("none (all rows) | 42")
    expect(answer("total units in East", table)).toBe('region = "East" | 30')
    expect(rowsLine("total units", table)).toContain("3 total/subtotal rows of the table (rows 4, 7, 8) excluded")
  })
  test.each([
    ["数对不上的合计", ["region,units", "East,10", "West,20", "合计,31"]],
    ["平均行", ["region,units", "East,10", "West,20", "平均,15"]],
    ["标签像合计、那一格却不是数", ["region,units", "East,10", "West,20", "North,30", "Total,n/a"]],
    ["没有标签、只有数的行", ["region,sku,units", "East,A,10", "West,B,20", ",,30"]],
    ["没写“合计”、最后一行等于其余之和", ["region,units", "East,10", "West,20", "North,30", "全年,60"]],
    ["没写“合计”、第一行等于其余之和", ["region,units", "All,60", "East,10", "West,20", "North,30"]],
  ])("%s: the whole table is not computed", (_name, lines) => {
    expect(answer("total units", csv(...lines))).toBe("skipped:summary_rows")
  })
  test("10 + 20 = 30 in a three-row table is a coincidence, not a total row", () => {
    expect(answer("total units", csv("region,units", "East,10", "West,20", "North,30"))).toBe("none (all rows) | 60")
  })
  test("a long note containing the word total is not a total row", () => {
    const table = csv("region,units,note", "East,10,paid in full and the total was confirmed by the finance team", "West,20,ok")
    expect(answer("total units", table)).toBe("none (all rows) | 30")
  })
})

describe("non-record rows and duplicate rows", () => {
  test("a title in the first line of the file is not computed", () => {
    const table = csv("2026 Sales Report", "date,region,units", "2026-10-01,East,10", "2026-10-02,West,20", "2026-10-03,West,5")
    expect(answer("how many orders in total", table)).toBe("skipped:incomplete_header")
    expect(answer("total units", table)).toBe("skipped:incomplete_header")
  })
  test("footnotes and single-cell notes are not computed", () => {
    expect(answer("how many orders", csv("date,region,units", "2026-10-01,East,10", "2026-10-02,West,20", "Source: ERP export,,"))).toBe("skipped:non_record_rows")
    expect(answer("total units", csv("date,region,units", "2026-10-01,East,10", "2026-10-02,West,20", "* provisional,,"))).toBe("skipped:non_record_rows")
  })
  test("order lines with repeated ids are summed but orders are not counted", () => {
    const lines = csv("order id,sku,units", "1001,A1,2", "1001,B2,3", "1002,A1,1")
    expect(answer("how many orders", lines)).toBe("skipped:duplicate_record_ids")
    expect(answer("which sku has the most orders", lines)).toBe("skipped:duplicate_record_ids")
    expect(answer("total units", lines)).toBe("none (all rows) | 6")
    expect(refused(answer("total order id", lines))).toBe(true)
  })
  test("identical rows count separately and are reported without an id column, and are not computed with one", () => {
    const plain = csv("date,region,units", "2026-10-01,East,10", "2026-10-01,East,10", "2026-10-02,West,20")
    expect(answer("total units", plain)).toBe("none (all rows) | 40")
    expect(rowsLine("total units", plain)).toBe("Rows: all 3 rows; 1 data row is an exact duplicate of an earlier row and is counted like any other row")
    const withId = csv("order id,region,units", "1001,East,10", "1001,East,10", "1002,West,20")
    expect(answer("total units", withId)).toBe("skipped:duplicate_rows")
  })
})

describe("month names that are also table values", () => {
  const people = csv("date,salesperson,units", "2026-06-01,June,10", "2026-06-02,April,20", "2026-07-03,June,30", "2026-07-04,April,40")
  test.each(["total units for June", "how many units did April sell", "total units in June 2026"])("%s: not computed when ambiguous", (question) => {
    expect(answer(question, people)).toBe("skipped:ambiguous_value")
  })
  test("a month name is a month when the table has no such value", () => {
    expect(answer("total units in July", people)).toBe("date in 2026-07 (the question gave no year; 2026 is the only year in this table that has it) | 70")
  })
})

describe("unspecified measure", () => {
  const customers = csv("customer,revenue", "Acme,100", "Bolt,200", "Core,300")
  test.each(["how many are there in total", "一共有多少", "合计是多少", "what is the total"])("%s: not computed without a measure", (question) => {
    expect(answer(question, customers)).toBe("skipped:ambiguous_measure")
  })
  test("computes when the measure is named", () => {
    expect(answer("total revenue", customers)).toBe("none (all rows) | 600")
    expect(answer("收入一共多少", customers)).toBe("none (all rows) | 600")
  })
})

describe("miscellaneous readings", () => {
  test("`Oct 26` is ambiguous between the 26th and 2026", () => {
    expect(answer("total units Oct 26", ORDERS)).toBe("skipped:ambiguous_date")
    expect(answer("total units Oct 26th", ORDERS)).toContain("date in month 10, day 26")
    expect(answer("total units Oct 2026", ORDERS)).toContain("date in 2026-10 | ")
  })
  test("a maximum question that does not say per row is not computed", () => {
    expect(answer("新加坡最多卖了多少台", ORDERS)).toBe("skipped:ambiguous_operation")
    expect(answer("新加坡单笔最多卖了多少台", ORDERS)).toContain("| 92 (row")
  })
  test("`1e3` in a CSV is not a number, so the column is not computed", () => {
    expect(answer("total amount", csv("name,amount", "a,1e3", "b,2", "c,3"))).toBe("skipped:malformed_column")
  })
})

describe("number cells: stored value and display text", () => {
  const grid = (cells: readonly (readonly [number, string])[]): Table => {
    const rows: TableGrid["rows"] = [
      [1, [[1, "name", "name", "string"], [2, "amount", "amount", "string"]]],
      ...cells.map(([raw, display], index): TableGrid["rows"][number] => [index + 2, [[1, `r${String(index)}`, `r${String(index)}`, "string"], [2, raw, display, "number"]]]),
    ]
    const base = csv("name,amount", "a,1", "b,2")
    return { sheet: { ...base.sheet, row_count: rows.length }, grid: { sheet: null, rows } }
  }
  test("floating-point noise does not reach the result", () => {
    expect(answer("total amount", grid([[0.1 + 0.2, "0.30"], [1.005, "1.01"], [2, "2.00"]]))).toBe("none (all rows) | 3.305")
  })
  test("a formatted display uses the stored number", () => {
    expect(answer("total amount", grid([[1234.5, "1,235"], [0.5, "1"], [1, "1"]]))).toBe("none (all rows) | 1236.0")
  })
  test.each([
    ["时长", [[0.0625, "1:30"], [0.09375, "2:15"], [1, "24:00"]]],
    ["指数", [[1e21, "1E+21"], [1, "1"], [2, "2"]]],
    ["百分比", [[0.5, "50%"], [1, "1"], [2, "2"]]],
  ] as const)("%s is not a summable number and is not computed", (_name, cells) => {
    expect(refused(answer("total amount", grid(cells)))).toBe(true)
  })
})
