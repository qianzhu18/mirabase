import { describe, expect, test } from "vitest"

import { annotateRelativeDates, firstTurnTime } from "./relative-dates.js"

describe("annotateRelativeDates", () => {
  test("resolves against the stamp of the message the expression is in, not the first one", () => {
    const text = [
      "[2025-03-03 (Mon) 09:00] user: Booked the tickets today.",
      "",
      "[2025-03-05 (Wed) 10:00] user: Yesterday I submitted the form.",
      "a second line of the same message, the day before yesterday too",
    ].join("\n")
    const out = annotateRelativeDates(text)
    expect(out).toContain("today (= 2025-03-03 Mon)")
    expect(out).toContain("Yesterday (= 2025-03-04 Tue)")
    expect(out).toContain("the day before yesterday (= 2025-03-03 Mon)")
  })

  test("Chinese day words, calendar-week weekdays and counts", () => {
    const text = "[2025-03-15 (Sat) 08:00] user: 前天拿到驾照，昨晚吃了饭，上周三去了医院，3天前下了雨，上个月搬家，去年去了成都。"
    const out = annotateRelativeDates(text)
    expect(out).toContain("前天 (= 2025-03-13 Thu)")
    expect(out).toContain("昨晚 (= 2025-03-14 Fri)")
    expect(out).toContain("上周三 (= 2025-03-05 Wed)")
    expect(out).toContain("3天前 (= 2025-03-12 Wed)")
    expect(out).toContain("上个月 (= 2025-02)")
    expect(out).toContain("去年 (= 2024)")
  })

  test("last <weekday> is the most recent one strictly before the message day", () => {
    const out = annotateRelativeDates("[2023-08-11 (Fri) 10:00] user: last Monday and last Friday")
    expect(out).toContain("last Monday (= 2023-08-07 Mon)")
    expect(out).toContain("last Friday (= 2023-08-04 Fri)")
  })

  test("leaves ambiguous or guarded expressions and unstamped text alone, and is idempotent", () => {
    expect(annotateRelativeDates("Yesterday was fine.")).toBe("Yesterday was fine.")
    const ambiguous = "[2025-03-15 (Sat) 08:00] user: 周五开会，目前天气不错，马上周报要交"
    expect(annotateRelativeDates(ambiguous)).toBe(ambiguous)
    const once = annotateRelativeDates("[2025-03-15 (Sat) 08:00] user: yesterday")
    expect(annotateRelativeDates(once)).toBe(once)
  })

  test("firstTurnTime reads the first stamp", () => {
    expect(firstTurnTime("x\n[2025-03-05 (Wed) 10:00] user: hi")).toBe("2025-03-05T10:00:00.000Z")
    expect(firstTurnTime("no stamp")).toBeUndefined()
  })
})
