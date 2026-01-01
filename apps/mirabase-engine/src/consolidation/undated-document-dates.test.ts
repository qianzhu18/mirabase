import { expect, test } from "vitest"

import { relativeWording, statesDocumentDate, statesFullDate, withoutComputedDocumentDates } from "./undated-document-dates.js"

const STORED = "2026-12-02T03:40:00.000Z"

function fact(id: string, statement: string, quote: string, validFrom?: string) {
  return { id, kind: "summary", statement, ...(validFrom === undefined ? {} : { validFrom }), sources: [{ rawEventId: "ent_1", quote }] }
}

test("recognizes full calendar dates in statements, and any stated date in documents", () => {
  for (const text of ["2026-12-01", "2026/12/1", "2026年12月1日", "December 1, 2026", "1 Dec 2026"]) expect(statesFullDate(`x ${text} y`), text).toBe(true)
  for (const text of ["12月1日", "v2.4.1", "第3.5节", "昨天晚上", "Dec 2026"]) expect(statesFullDate(text), text).toBe(false)
  for (const text of ["12月3日下午", "12/01/2026", "On Dec 3 the team", "二〇二五年三月五日", "三月五日", "2026-12-01"]) expect(statesDocumentDate(text), text).toBe(true)
  for (const text of ["昨天晚上我家被偷窃", "v2.4.1 发布", "第3.5节", "上周五我们上线了"]) expect(statesDocumentDate(text), text).toBe(false)
})

test("the relative wording is the quote's own, weekday included", () => {
  expect(relativeWording(fact("a", "", "上周五我们上线了 v2.4"))).toBe("上周五")
  expect(relativeWording(fact("a", "", "昨天晚上我家被偷窃"))).toBe("昨天")
  expect(relativeWording(fact("a", "", "We shipped it last Friday"))).toBe("last Friday")
  expect(relativeWording(fact("a", "", "看门的老荣已经被警察带走"))).toBeUndefined()
})

test("puts the quote's relative wording back and clears a computed validFrom, only where the quote has one", () => {
  const result = withoutComputedDocumentDates({
    facts: [
      fact("a", "孙家于2026-12-01夜间被窃。", "昨天晚上我家被偷窃", "2026-12-01T14:00:00Z"),
      fact("b", "The shop was robbed on December 1, 2026.", "We were robbed last night"),
      fact("c", "团队于2026-11-27上线v2.4。", "上周五我们上线了 v2.4", "2026-11-27T00:00:00Z"),
      // No relative word in the quote: kept exactly as the model wrote it, date and validFrom included.
      fact("d", "老荣于2026-12-01被带走。", "老荣已经被警察带走", "2026-12-01T00:00:00Z"),
      fact("e", "孙家住在十梓街。", "十梓街", "2026-12-02T00:00:00Z"),
    ],
    relations: [{ subjectFactId: "a", predicate: "led_to", objectFactId: "d", sources: [] }],
  }, "昨天晚上我家被偷窃……We were robbed last night. 上周五我们上线了 v2.4。老荣已经被警察带走。十梓街", STORED)
  expect(result.batch.facts.map((item) => [item.id, item.statement, item.validFrom])).toEqual([
    ["a", "孙家于昨天夜间被窃。", undefined],
    ["b", "The shop was robbed yesterday.", undefined],
    ["c", "团队于上周五上线v2.4。", undefined],
    ["d", "老荣于2026-12-01被带走。", "2026-12-01T00:00:00Z"],
    ["e", "孙家住在十梓街。", "2026-12-02T00:00:00Z"],
  ])
  expect(result.batch.relations).toHaveLength(1)
  expect([result.rewritten, result.validFromCleared]).toEqual([3, 2])
})

test("never drops a fact: documents that give their date in forms a model rewrites keep every fact unchanged", () => {
  // Each of these lost the whole fact in an earlier version.
  const cases: readonly (readonly [string, string, string])[] = [
    ["会议纪要 12月3日下午，预算会议决定把市场费用削减20%。", "2026-12-03预算会议决定把市场费用削减20%。", "预算会议决定把市场费用削减20%"],
    ["Signed on 12/01/2026 by both parties; the fee is $40k.", "The contract was signed on 2026-12-01 with a $40k fee.", "Signed on 12/01/2026 by both parties"],
    ["On Dec 3 the team decided to drop Redis.", "On December 3, 2026 the team decided to drop Redis.", "the team decided to drop Redis"],
    ["二〇二五年三月五日，公司成立。", "公司于2025-03-05成立。", "公司成立"],
    // A stated date the document gives, with a relative word elsewhere: the anchor is the document's, nothing changes.
    ["合同 12/01/2026 签署，明天生效。", "合同于2026-12-02生效。", "明天生效"],
  ]
  for (const [document, statement, quote] of cases) {
    const batch = { facts: [fact("x", statement, quote, "2026-11-01T00:00:00Z")], relations: [] }
    const result = withoutComputedDocumentDates(batch, document, STORED)
    expect(result.batch, document).toBe(batch)
  }
  // Undated text, statement with a full date, quote without a relative word: kept as written, not dropped.
  const kept = { facts: [fact("y", "公司于2025-03-05成立。", "公司成立")], relations: [] }
  expect(withoutComputedDocumentDates(kept, "公司成立，注册资本一百万。", STORED).batch.facts).toEqual(kept.facts)
})

test("a document that states a full date is left alone", () => {
  const batch = { facts: [fact("a", "孙家于2026-03-04夜间被窃。", "昨天晚上我家被偷窃", "2026-03-04T14:00:00Z")], relations: [] }
  expect(withoutComputedDocumentDates(batch, "2026年3月5日 昨天晚上我家被偷窃", STORED).batch).toBe(batch)
})
