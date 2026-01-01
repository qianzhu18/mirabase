import { describe, expect, test } from "vitest"

import { parseTimeAnchors } from "./timeparse.js"

// Time normalization at write time: relative times in content are converted to absolute intervals against the entry's
// `occurred_at`. The anchor is when the content happened, not now; a wrong conversion is worse than none, so
// unrecognized expressions produce nothing. Query-side `parseTimeHint` is covered by `timeparse.test.ts`.

// Fixed anchor: Thursday 2023-07-06 15:00 local time.
const OCCURRED_AT = new Date(2023, 6, 6, 15, 0, 0)

function day(year: number, month: number, dayOfMonth: number): string {
  return new Date(year, month - 1, dayOfMonth).toISOString()
}

describe("parseTimeAnchors", () => {
  test("Chinese: `上周` anchored to occurred_at resolves to the week of 2023-06-26", () => {
    const anchors = parseTimeAnchors("上周我们去香山野餐了,风景特别好。", OCCURRED_AT)
    expect(anchors).toEqual([{ matched: "上周", from: day(2023, 6, 26), to: day(2023, 7, 3) }])
  })

  test("Chinese: `去年` resolves to the whole year 2022", () => {
    const anchors = parseTimeAnchors("去年读过一本讲禅修的书,想再翻翻。", OCCURRED_AT)
    expect(anchors).toEqual([{ matched: "去年", from: day(2022, 1, 1), to: day(2023, 1, 1) }])
  })

  test("English: last year is anchored to the content time, not to now", () => {
    const anchors = parseTimeAnchors("I was referencing a book she read last year.", OCCURRED_AT)
    expect(anchors).toEqual([{ matched: "last year", from: day(2022, 1, 1), to: day(2023, 1, 1) }])
  })

  test("English: yesterday resolves to the day before occurred_at", () => {
    const anchors = parseTimeAnchors("We met at the gallery yesterday and talked for hours.", OCCURRED_AT)
    expect(anchors).toEqual([{ matched: "yesterday", from: day(2023, 7, 5), to: day(2023, 7, 6) }])
  })

  test("all expressions are collected and a repeated expression is recorded once", () => {
    const anchors = parseTimeAnchors(
      "昨天见了小王。上周的报告今天终于交了。昨天还下了雨。",
      OCCURRED_AT,
    )
    const matched = anchors.map((anchor) => anchor.matched).sort()
    expect(matched).toEqual(["上周", "今天", "昨天"])
  })

  test("adjacency guard: `马上周报` and `目前天气` produce no anchor", () => {
    expect(parseTimeAnchors("马上周报要交了,目前天气也不错。", OCCURRED_AT)).toEqual([])
  })

  test("content without relative time returns nothing", () => {
    expect(parseTimeAnchors("2023 年 5 月 8 日的会议纪要,讨论了发布计划。", OCCURRED_AT)).toEqual([])
  })

  test("a count that cannot be parsed is skipped", () => {
    expect(parseTimeAnchors("最近半年的规划还没定稿。", OCCURRED_AT)).toEqual([])
  })
})
