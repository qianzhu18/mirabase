import { expect, test } from "vitest"

import { taskLexicalCoverage } from "./task-coverage.js"

const bigrams = (text: string): readonly string[] => {
  const chars = [...text]
  return chars.slice(0, -1).map((char, index) => `${char}${chars[index + 1] ?? ""}`)
}
/** The query bigrams found in the document; the candidate layer derives `matched_terms` the same way. */
const matched = (task: string, document: string): readonly string[] => bigrams(task).filter((term) => document.includes(term))

test("function words in a full question do not lower coverage", () => {
  for (const [task, document] of [
    ["报销截止是哪天", "报销截止每月 25 日。"],
    ["灰度窗口是什么时候", "灰度窗口定在周四上午十点。"],
    ["我女儿的生日是哪天", "用户记录其女儿的生日为每年的 3 月 12 日。"],
    ["年假有多少天", "年假十五天，入职满三年后每年加一天。"],
    ["差旅报销的期限", "差旅报销要在出差结束后三十天内提交。"],
  ] as const) {
    expect(taskLexicalCoverage(task)(matched(task, document)), task).toBe(true)
  }
})

test("each file covers its own clause when a sentence asks two things", () => {
  const task = "写一份给新同事的入职须知：报销截止日期和灰度发布窗口"
  const covers = taskLexicalCoverage(task)
  expect(covers(matched(task, "报销截止每月 25 日。"))).toBe(true)
  expect(covers(matched(task, "灰度窗口定在周四上午十点。"))).toBe(true)
})

test("rejects marginal matches: a single bigram, a short clause, another topic", () => {
  const task = "写一份给新同事的入职须知：报销截止日期和灰度发布窗口"
  const covers = taskLexicalCoverage(task)
  expect(covers(matched(task, "这个方案的截止时间待定。"))).toBe(false)
  expect(covers(matched(task, "新同事入职第一天请到前台领取门禁卡。"))).toBe(false)
  expect(covers([])).toBe(false)
  expect(taskLexicalCoverage("量子计算机的散热方案")(matched("量子计算机的散热方案", "报销截止每月 25 日，方案见附件。"))).toBe(false)
  // “世界和平” is not split at “和”, so a document that mentions only “世界” does not match.
  expect(taskLexicalCoverage("世界和平的历史进程")(matched("世界和平的历史进程", "世界杯下周开幕。"))).toBe(false)
})

test("a task without Chinese falls back to the original criterion, and a one-word task matches on that word", () => {
  expect(taskLexicalCoverage("reimbursement deadline")(["reimbursement", "deadline"])).toBe(false)
  expect(taskLexicalCoverage("报销")(["报销"])).toBe(true)
  expect(taskLexicalCoverage("年假有多少天")(matched("年假有多少天", "今天有多少人请假"))).toBe(false)
})
