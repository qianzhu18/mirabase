import { describe, expect, test } from "vitest"

import { parseAsOf } from "./as-of.js"

// `parseAsOf` builds the instant PostgreSQL compares with. A moment to the millisecond or coarser stands for the whole
// millisecond; finer moments are exact.

describe("parseAsOf", () => {
  test("milliseconds, seconds and fewer digits: the bound is the last microsecond of that millisecond", () => {
    expect(parseAsOf("2026-11-30T09:16:25.865Z")).toMatchObject({ text: "2026-11-30T09:16:25.865999Z", iso: "2026-11-30T09:16:25.865Z" })
    expect(parseAsOf("2026-11-30T09:16:25Z").text).toBe("2026-11-30T09:16:25.000999Z")
    expect(parseAsOf("2026-11-30T09:16:25.8Z").text).toBe("2026-11-30T09:16:25.800999Z")
    expect(parseAsOf("2026-11-30T17:16:25.865+08:00").text).toBe("2026-11-30T09:16:25.865999Z")
  })

  test("more than three fractional digits: exact, cut to microseconds", () => {
    expect(parseAsOf("2026-11-30T09:16:25.865000Z").text).toBe("2026-11-30T09:16:25.865000Z")
    expect(parseAsOf("2026-11-30T09:16:25.8654Z").text).toBe("2026-11-30T09:16:25.8654Z")
    expect(parseAsOf("2026-11-30T09:16:25.865432Z").text).toBe("2026-11-30T09:16:25.865432Z")
    expect(parseAsOf("2026-11-30T09:16:25.8654329Z").text).toBe("2026-11-30T09:16:25.865432Z")
  })

  test("headers and bodies keep the millisecond instant; the Date is unchanged", () => {
    const parsed = parseAsOf("2026-11-30T09:16:25.865Z")
    expect(parsed.at.toISOString()).toBe("2026-11-30T09:16:25.865Z")
  })
})
