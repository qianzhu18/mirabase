import { describe, expect, test } from "vitest"

import { dateAppearsIn, dateMatchesEntryTime, parseJudgeDate } from "./d4-dates.js"

describe("d4-dates", () => {
  test("parseJudgeDate accepts only YYYY-MM-DD and YYYY-MM with a valid month and day", () => {
    expect(parseJudgeDate("2026-11-08")).toEqual({ year: "2026", month: "11", day: "08" })
    expect(parseJudgeDate("2026-11")).toEqual({ year: "2026", month: "11" })
    for (const bad of ["2026/11/08", "26-11-08", "2026-13-01", "2026-11-40", "tomorrow", "2026-1"]) expect(parseJudgeDate(bad), bad).toBeUndefined()
  })

  test("dateAppearsIn accepts several spellings and does not match inside a longer digit run", () => {
    const full = parseJudgeDate("2026-11-08")
    if (full === undefined) throw new Error("unreachable")
    for (const text of ["发布在 2026-11-08 上线", "2026/11/8 确认", "2026年11月8日开会", "2026.11.08 记录"]) expect(dateAppearsIn(full, text), text).toBe(true)
    expect(dateAppearsIn(full, "编号 2026-11-080 的工单")).toBe(false)
    expect(dateAppearsIn(full, "2026-11-09")).toBe(false)
    const month = parseJudgeDate("2026-11")
    if (month === undefined) throw new Error("unreachable")
    expect(dateAppearsIn(month, "2026年11月的计划")).toBe(true)
    expect(dateAppearsIn(month, "2026-110")).toBe(false)
  })

  test("dateMatchesEntryTime compares by UTC text prefix", () => {
    const full = parseJudgeDate("2026-11-08")
    const month = parseJudgeDate("2026-11")
    if (full === undefined || month === undefined) throw new Error("unreachable")
    expect(dateMatchesEntryTime(full, "2026-11-08T23:59:59.000000Z")).toBe(true)
    expect(dateMatchesEntryTime(full, "2026-11-09T00:00:00.000000Z")).toBe(false)
    expect(dateMatchesEntryTime(month, "2026-11-30T00:00:00.000000Z")).toBe(true)
  })
})
