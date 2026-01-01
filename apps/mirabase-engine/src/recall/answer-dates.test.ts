import { expect, test } from "vitest"

import { detectRecencyIntent, followUpRecencyIntent, resolveAnswerTimezone, zonedDateTime, zonedToday } from "./answer-dates.js"

// 2026-10-09 is a Friday; at 01:30 Beijing time UTC is still on 10-08.
const NOW = new Date("2026-10-08T17:30:00.000Z")

test("today and capture times are rendered in the answer's time zone", () => {
  expect(zonedToday(NOW, "Asia/Shanghai")).toBe("2026-10-09（星期五）")
  expect(zonedToday(NOW, "UTC")).toBe("2026-10-08（星期四）")
  expect(zonedDateTime(new Date("2026-09-29T02:05:00.000Z"), "Asia/Shanghai")).toBe("2026-09-29 10:05")
})

test("the time zone comes from the request, then deployment config, then UTC; invalid names are ignored", () => {
  expect(resolveAnswerTimezone("Europe/Berlin", { MIRABASE_ANSWER_TIMEZONE: "Asia/Shanghai" })).toBe("Europe/Berlin")
  expect(resolveAnswerTimezone(undefined, { MIRABASE_ANSWER_TIMEZONE: "Asia/Shanghai" })).toBe("Asia/Shanghai")
  expect(resolveAnswerTimezone("Mars/Base", { MIRABASE_ANSWER_TIMEZONE: "nope" })).toBe("UTC")
  expect(resolveAnswerTimezone(undefined, {})).toBe("UTC")
})

test.each([
  "刚存的这篇讲什么？",
  "我刚刚收藏的那个链接说了啥",
  "这篇讲的是什么方法",
  "最近存了什么？",
  "刚才那篇文章的结论是什么",
])("%s asks about the newest saved entries", (question) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")?.kind).toBe("newest")
})

test("a save-time question about last week is a capture-time window over last calendar week in the answer's time zone", () => {
  const intent = detectRecencyIntent("上周我新记了哪些笔记？", NOW, "Asia/Shanghai")
  expect(intent).toMatchObject({ kind: "window", matched: "上周" })
  if (intent?.kind !== "window") throw new Error("expected a window")
  // One week back from Monday 10-05 00:00 Beijing time: 09-28 00:00 to 10-05 00:00 (weeks start on Monday).
  expect(intent.from.toISOString()).toBe("2026-09-27T16:00:00.000Z")
  expect(intent.to?.toISOString()).toBe("2026-10-04T16:00:00.000Z")
})

test("a question about today's saves opens a window from local midnight", () => {
  const intent = detectRecencyIntent("今天收藏的文章有哪些", NOW, "Asia/Shanghai")
  expect(intent?.kind === "window" ? intent.from.toISOString() : undefined).toBe("2026-10-08T16:00:00.000Z")
})

test.each([
  "上周讨论的方案是什么？",
  "最近一次设计周会是哪天，定了什么？",
  "那篇 OCR 对比文章里，引擎 A 每页处理要多久？",
  "我 9 月初排查过什么网络问题？",
  "你还记得我上周说的那件事吗",
])("%s is not a capture-time question", (question) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")).toBeUndefined()
})

// The save verb must be next to the time word or in an explicit form such as `存的`, `收藏的` or `记了`. Words such as `存储`,
// `存在`, `存款` and `储存` do not mean saving.
test.each([
  "上周的存储方案是什么？",
  "上周存在的问题有哪些",
  "今天的存款利率是多少",
  "上周说的储存方式靠谱吗",
  "这批牛奶的保存期限是多久，上周买的",
  "上周加班到几点",
  "上周参加的会议定了什么",
])("%s is not a capture-time question", (question) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")).toBeUndefined()
})

test.each([
  ["上周存的文章有哪些？", "上周"],
  ["今天收藏的文章有哪些", "今天"],
  ["上周我新记了哪些笔记？", "上周"],
  ["上周存了什么", "上周"],
  ["我上周保存过哪几篇", "上周"],
])("%s asks by save time (window %s)", (question, matched) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")).toMatchObject({ kind: "window", matched })
})

test.each([
  // Deictic with no topic: it refers to that one entry.
  ["刚存的这篇讲什么？", true],
  ["总结我刚存的文章", true],
  // Deictic with a topic: the newest entry may not be the one meant, so the relevance floor applies and a later
  // unrelated entry cannot rank first.
  ["刚存的智谱那篇文章讲了什么？", false],
  ["总结我刚存的 Rust 文章", false],
  // Words such as `解释` and `主要讲了` are requests, not topics; the rerank score must not push out the entry just saved.
  ["解释一下我刚存的文章", true],
  ["刚存的那篇主要讲了什么？", true],
  ["解释一下我刚存的 Rust 文章", false],
  // Bare listing: only a time and "what was saved", so the reranker has nothing to compare.
  ["上周我新记了哪些笔记？", true],
  ["今天收藏的文章有哪些", true],
  ["最近存了什么？", true],
  // A topic is named: the floor applies.
  ["上个月我存过哪些菜谱？", false],
  ["上周存的 Rust 文章有哪些", false],
  ["最近存的装修报价有哪些", false],
] as const)("%s: pins bypass the floor = %s", (question, bypass) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")?.bypassFloor).toBe(bypass)
})

// English questions such as "what did I save recently" and "the one I just saved" also add candidates by save time.
test.each([
  ["What did I save last week?", "last week", true],
  ["What have I saved today?", "today", true],
  ["Show me everything I bookmarked yesterday", "yesterday", true],
  ["Which articles did I save this month?", "this month", true],
  ["Which Rust articles did I save last week?", "last week", false],
])("%s asks by save time (window %s, bypass %s)", (question, matched, bypass) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")).toMatchObject({ kind: "window", matched, bypassFloor: bypass })
})

test.each([
  ["Summarize the article I just saved.", true],
  ["What did I just bookmark?", true],
  ["What have I saved recently?", true],
  ["Show my latest saved notes", true],
  ["What do my recently saved Rust articles say?", false],
  // The words between "saved" and "recently" are the topic and must not be removed with the whole match.
  ["Show the articles I saved about Rust recently.", false],
  ["What did I save about Kubernetes lately?", false],
  ["What did I save recently?", true],
  // "just saved" with a topic is still judged by the topic.
  ["Summarize the Rust articles I just saved.", false],
  ["Summarize the article I just saved.", true],
  // "Explain", "say" and "about" are request words, not topics; a named topic is still judged by the topic.
  ["Explain the article I just saved.", true],
  ["What does the article I just saved say?", true],
  ["What is the article I just saved about?", true],
  ["Explain the Rust article I just saved.", false],
  ["What is the article I just saved about Rust?", false],
] as const)("%s asks about the newest saved entries (bypass %s)", (question, bypass) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")).toMatchObject({ kind: "newest", bypassFloor: bypass })
})

test.each([
  "What did we discuss last week?",
  "What was the storage plan last week?",
  "What did the latest design review decide?",
  "How much did the Kyoto trip cost last month?",
  "What were the recent changes to the sync protocol?",
])("%s is not a capture-time question", (question) => {
  expect(detectRecencyIntent(question, NOW, "Asia/Shanghai")).toBeUndefined()
})

test("a follow-up carries the preceding question's save-time intent", () => {
  const history = [
    { role: "user" as const, content: "Explain the article I just saved." },
    { role: "assistant" as const, content: "It argues for smaller pull requests." },
  ]
  expect(followUpRecencyIntent("Tell me more.", history, NOW, "UTC")).toMatchObject({ kind: "newest", bypassFloor: true })
  expect(followUpRecencyIntent("刚存的那篇讲了什么？", history, NOW, "UTC")).toMatchObject({ kind: "newest" })
})

test("a standalone question or a topic switch does not inherit the save-time intent", () => {
  const history = [
    { role: "user" as const, content: "Explain the article I just saved." },
    { role: "assistant" as const, content: "It argues for smaller pull requests." },
  ]
  expect(followUpRecencyIntent("What is PostgreSQL?", history, NOW, "UTC")).toBeUndefined()
  expect(followUpRecencyIntent("By the way, what is inflation?", history, NOW, "UTC")).toBeUndefined()
  expect(followUpRecencyIntent("Tell me more.", undefined, NOW, "UTC")).toBeUndefined()
})
