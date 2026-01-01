import type { TableCell } from "@mirabase/document-parsing"
import { describe, expect, test } from "vitest"
import { addDecimal, cellDate, cellNumber, compareDecimal, divideDecimal, formatDecimal, parseDecimal, type Decimal } from "./aggregate-decimal.js"

const dec = (text: string): Decimal => {
  const value = parseDecimal(text)
  if (value === undefined) throw new Error(`not a decimal: ${text}`)
  return value
}
const text = (display: string): TableCell => [1, display, display, "string"]
const numberCell = (raw: number, display = String(raw), formula?: string): TableCell => formula === undefined ? [1, raw, display, "number"] : [1, raw, display, "number", formula]
const read = (cell: TableCell | undefined): string => {
  const value = cellNumber(cell)
  return value.kind === "number" ? `${value.currency}${formatDecimal(value.value)}${value.unit === "" ? "" : ` ${value.unit}`}` : value.kind
}

describe("fixed-point decimals", () => {
  test("sums without binary floating-point error", () => {
    expect(0.1 + 0.2).not.toBe(0.3)
    expect(formatDecimal(addDecimal(dec("0.1"), dec("0.2")))).toBe("0.3")
    const cents = Array.from({ length: 1000 }, () => dec("0.01")).reduce(addDecimal)
    expect(formatDecimal(cents)).toBe("10.00")
  })

  test("aligns scales and handles negatives and integers above 2^53", () => {
    expect(formatDecimal(addDecimal(dec("1.5"), dec("2.25")))).toBe("3.75")
    expect(formatDecimal(addDecimal(dec("-12.50"), dec("2.5")))).toBe("-10.00")
    expect(formatDecimal(addDecimal(dec("-0.05"), dec("0.02")))).toBe("-0.03")
    expect(formatDecimal(addDecimal(dec("9007199254740993"), dec("9007199254740993")))).toBe("18014398509481986")
    expect(compareDecimal(dec("2.50"), dec("2.5"))).toBe(0)
    expect(compareDecimal(dec("-3"), dec("2.999"))).toBe(-1)
    expect(compareDecimal(dec("10"), dec("9.99"))).toBe(1)
  })

  test("parses only plain decimal notation", () => {
    for (const bad of ["", "1e5", "1,234", "+5", ".5", "5.", "abc", "１２"]) expect(parseDecimal(bad), bad).toBeUndefined()
  })

  test("division trims trailing zeros when exact and rounds half away from zero otherwise", () => {
    expect(divideDecimal(dec("1320"), 20, 2)).toEqual({ value: dec("66"), exact: true })
    expect(divideDecimal(dec("3.00"), 2, 4)).toEqual({ value: dec("1.50"), exact: true })
    expect(divideDecimal(dec("10"), 4, 2)).toEqual({ value: dec("2.5"), exact: true })
    expect(divideDecimal(dec("10"), 3, 2)).toEqual({ value: dec("3.33"), exact: false })
    expect(divideDecimal(dec("20"), 3, 2)).toEqual({ value: dec("6.67"), exact: false })
    expect(divideDecimal(dec("0.125"), 1, 2)).toEqual({ value: dec("0.125"), exact: true })
    expect(divideDecimal(dec("1"), 8, 2)).toEqual({ value: dec("0.13"), exact: false })
    expect(divideDecimal(dec("-1"), 8, 2)).toEqual({ value: dec("-0.13"), exact: false })
    expect(divideDecimal(dec("-10"), 3, 2)).toEqual({ value: dec("-3.33"), exact: false })
    expect(() => divideDecimal(dec("1"), 0, 2)).toThrow()
  })
})

describe("reading a cell as a number", () => {
  test.each([
    ["88", "88"], ["1,234", "1234"], ["1,234,567.50", "1234567.50"], ["$5.00", "$5.00"], ["S$1,200", "s$1200"], ["¥88", "¥88"], ["￥1,000", "¥1000"],
    ["USD 12.5", "usd12.5"], ["88 台", "88 台"], ["88台", "88 台"], ["12.5kg", "12.5 kg"], ["100 元", "100 元"], ["-5", "-5"], ["−5", "-5"], ["+7", "7"],
    ["(1,234.50)", "-1234.50"], ["-$5", "$-5"], ["$-5", "$-5"], ["１２３", "123"], ["  42  ", "42"], ["0", "0"], ["0.5", "0.5"],
  ])("reads text cell %s as %s", (display, expected) => {
    expect(read(text(display))).toBe(expected)
  })

  test.each([
    "N/A", "-", "待定", "007", "01,234", "12%", "1.2万", "3k", "5m", "1e5", "1,23", "12,34.5", "1.234,56", "1 234", "(5", "5)", "-(5)", "--5", "$", "12 台 左右", "about 5", "5-6", "2026-10-01", "TRUE",
  ])("does not read text cell %s as a number", (display) => {
    expect(read(text(display))).toBe("other")
  })

  test("reads an empty cell as empty", () => {
    expect(read(undefined)).toBe("empty")
    expect(read(text(""))).toBe("empty")
    expect(read(text("   "))).toBe("empty")
  })

  test("a number cell uses its display text when it is the stored number and the stored number when formatted", () => {
    expect(read(numberCell(0.1, "0.10"))).toBe("0.10")
    expect(read(numberCell(88))).toBe("88")
    // A CSV integer above 2^53 keeps every digit of its source text.
    expect(read([1, Number("12345678901234567890"), "12345678901234567890", "number"])).toBe("12345678901234567890")
    // The XLSX format `#,##0` displays 1234.5 as 1,235 and `0` displays it as 1235; the value is 1234.5 in both.
    expect(read(numberCell(1234.5, "1,235"))).toBe("1234.5")
    expect(read(numberCell(1234.5, "1235"))).toBe("1234.5")
    expect(read(numberCell(1234.5, "$1,234.50"))).toBe("$1234.5")
    expect(read(numberCell(-3, "(3)"))).toBe("-3")
  })

  test("does not read percentages, exponents, uncomputed formulas or NaN in number cells as numbers", () => {
    expect(read(numberCell(0.125, "12.5%"))).toBe("other")
    expect(read(numberCell(1e21, "1E+21"))).toBe("other")
    expect(read([1, null, "", "number", "A1*2"])).toBe("other")
    expect(read([1, Number.NaN, "NaN", "number"])).toBe("other")
    expect(read([1, true, "TRUE", "boolean"])).toBe("other")
    expect(read([1, "#DIV/0!", "#DIV/0!", "error"])).toBe("other")
    expect(read([1, 46_300, "2026-10-05", "date"])).toBe("other")
  })
})

describe("reading a cell as a date", () => {
  test.each([
    ["2026-10-03", { year: 2026, month: 10, day: 3 }], ["2026/10/3", { year: 2026, month: 10, day: 3 }], ["2026.10.03", { year: 2026, month: 10, day: 3 }],
    ["2026年10月3日", { year: 2026, month: 10, day: 3 }], ["2026-10-03 14:30:00", { year: 2026, month: 10, day: 3 }], ["2026-10-03T14:30:00Z", { year: 2026, month: 10, day: 3 }],
    ["2026-10", { year: 2026, month: 10 }], ["2026年10月", { year: 2026, month: 10 }],
  ])("%s", (display, expected) => {
    expect(cellDate(text(display))).toEqual(expected)
    expect(cellDate([1, 46_300, display, "date"])).toEqual(expected)
  })

  test.each(["03/10/2026", "10-03-26", "Oct 3, 2026", "2026-13-01", "2026-02-30", "1800-01-01", "20261003", "2026", "十月三日", ""])("does not read %s as a date", (display) => {
    expect(cellDate(text(display))).toBeUndefined()
  })

  test("number and boolean cells are not dates", () => {
    expect(cellDate([1, 2026, "2026", "number"])).toBeUndefined()
    expect(cellDate(undefined)).toBeUndefined()
  })
})
