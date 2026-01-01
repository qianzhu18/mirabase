import { expect, test } from "vitest"

import { attributionLabel, labelMirrorSegments, renderCompactEvidence, renderLabeledEvidence } from "./answer-evidence-render.js"

test("the evidence prefix distinguishes occurred, recorded and valid times, and keeps the date when only the occurrence time is known", () => {
  const base = { index: 1, title: "居住记录", text: "我住在市中心" }
  expect(renderLabeledEvidence({ ...base, eventTime: "2023-05-07", recordedAt: "2023-05-08", validFrom: "2023-01-10", validTo: "2023-06-15" }))
    .toContain("时间：发生于 2023-05-07；记录于 2023-05-08；有效期 [2023-01-10, 2023-06-15)")
  expect(renderLabeledEvidence({ ...base, eventTime: "2023-05-07" })).toContain("时间：发生于 2023-05-07")
  expect(renderLabeledEvidence(base)).not.toContain("时间：")
})

const MIRROR = [
  "我对《实时同步架构对比》的批注",
  "来源：https://example.org/sync",
  "【备注】",
  "整体值得参考。",
  "【批注】",
  "引文：多数团队采用推送 + 前台补拉的混合方案。",
  "备注：我们 Q4 也该这么做。",
].join("\n")

test("mirror lines are relabelled: quotes belong to the original author, remarks to the user", () => {
  expect(labelMirrorSegments(MIRROR)).toBe([
    "我对《实时同步架构对比》的批注",
    "来源：https://example.org/sync",
    "【用户本人备注】",
    "用户本人备注：整体值得参考。",
    "【批注】",
    "原文摘录（原作者的话）：多数团队采用推送 + 前台补拉的混合方案。",
    "用户本人备注：我们 Q4 也该这么做。",
  ].join("\n"))
})

test("a mixed mirror chunk says which part is whose, and its body is relabelled", () => {
  const rendered = renderLabeledEvidence({
    index: 1,
    label: "c2",
    title: "我对《实时同步架构对比》的批注",
    text: MIRROR,
    attribution: { contentRole: "consumed", userRelation: "mixed", relationReason: "", sourceType: "user_note" },
  })
  expect(rendered).toContain("来源：资料库；类型：划线与备注")
  expect(rendered).toContain("归因：混合内容：标“原文摘录”的是原作者的话，标“用户本人备注”的才是用户自己写的，其余分不清的按原作者的话处理\n")
  expect(rendered).toContain("原文摘录（原作者的话）：多数团队")
  expect(rendered).not.toContain("\n引文：")
})

// `composeNoteBody` trims only the ends: a quote may contain line breaks and blank lines, and a continuation line may
// start with `备注：`.
const HEADER = ["我对《同步》的备注与批注", "来源：https://example.org/sync", "条目：ent_1", "", "【批注】", ""]

test("continuation lines of a multi-line quote are the original author's, even when one starts with `备注：`", () => {
  const text = [...HEADER, "引文：第一行原文", "第二行原文", "备注：原文里自带的一行备注", "备注：这是我写的"].join("\n")
  const labelled = labelMirrorSegments(text).split("\n")
  expect(labelled.slice(HEADER.length)).toEqual([
    "原文摘录（原作者的话）：第一行原文",
    "原文摘录（续）：第二行原文",
    // Where a multi-line quote ends is unknown, so no later `备注：` can be labelled as the user's own.
    "备注（分不清是原文还是用户写的，按原作者的话处理）：原文里自带的一行备注",
    "备注（分不清是原文还是用户写的，按原作者的话处理）：这是我写的",
  ])
  expect(labelled.some((line) => line.startsWith("用户本人备注："))).toBe(false)
})

test("a quote with a blank line inside cannot end the quote either: the `备注：` after it is not the user's", () => {
  const text = [...HEADER, "引文：第一段原文", "", "备注：原文第二段，以“备注：”开头"].join("\n")
  expect(labelMirrorSegments(text)).not.toContain("用户本人备注：")
  // The same holds for later annotations: the end of that quote can no longer be found.
  const later = [...HEADER, "引文：第一段原文", "", "第二段原文", "", "引文：另一条", "备注：我的看法"].join("\n")
  expect(labelMirrorSegments(later)).not.toContain("用户本人备注：")
})

test("single-line quotes keep their remarks; remark-only annotations and the overall `【备注】` are the user's", () => {
  const text = [
    "我对《同步》的备注与批注", "来源：https://example.org/sync", "条目：ent_1", "", "【备注】", "第一行备注", "第二行备注",
    "", "【批注】", "", "备注：只有备注的一条批注", "", "引文：单行原文", "备注：紧跟单行引文的备注", "备注的第二行",
  ].join("\n")
  expect(labelMirrorSegments(text).split("\n").slice(4)).toEqual([
    "【用户本人备注】",
    "用户本人备注：第一行备注",
    "用户本人备注：第二行备注",
    "",
    "【批注】",
    "",
    "用户本人备注：只有备注的一条批注",
    "",
    "原文摘录（原作者的话）：单行原文",
    "用户本人备注：紧跟单行引文的备注",
    "备注的第二行",
  ])
})

test("a chunk cut from the middle of a mirror cannot tell whose `备注：` comes first", () => {
  // The first line is neither the header nor a section name: the chunk may start inside a multi-line quote.
  expect(labelMirrorSegments("前一块引文的最后一行\n备注：原文里也可能这么写")).not.toContain("用户本人备注：")
  expect(labelMirrorSegments("备注：可能是引文的续行")).not.toContain("用户本人备注：")
  // After a single-line quote reappears in the chunk, the structure is recognizable again.
  expect(labelMirrorSegments("某段续行\n\n引文：单行原文\n备注：用户的话")).toContain("用户本人备注：用户的话")
})

test("text in other source types is never relabelled, even if it says `备注`", () => {
  const rendered = renderLabeledEvidence({
    index: 1, label: "c1", title: "网页", text: "备注：这是网页作者写的。",
    attribution: { contentRole: "consumed", userRelation: "external", relationReason: "网页", sourceType: "web" },
  })
  expect(rendered.endsWith("\n备注：这是网页作者写的。")).toBe(true)
})

test.each([
  [{ contentRole: "authored", userRelation: "personal" }, "用户本人写的"],
  [{ contentRole: "inspiration", userRelation: "personal" }, "用户本人的想法或灵感"],
  [{ contentRole: "consumed", userRelation: "personal" }, "用户收藏或读过的材料"],
  [{ contentRole: "consumed", userRelation: "external" }, "外部材料"],
  [{ contentRole: "consumed", userRelation: "mixed" }, "混合内容"],
  [{ contentRole: "consumed", userRelation: "unknown" }, "来源未判定"],
] as const)("%o reads as %s", (tags, expected) => {
  expect(attributionLabel({ ...tags, relationReason: "", sourceType: "note" }).startsWith(expected)).toBe(true)
})

test("a saved X post is labelled as an X post, not with its raw type code", () => {
  const rendered = renderLabeledEvidence({
    index: 1,
    title: "Barack Obama：Four more years.",
    text: "**Barack Obama** @BarackObama · 2012-11-07\n\nFour more years.",
    attribution: { contentRole: "consumed", userRelation: "external", relationReason: "", sourceType: "x_post" },
  })
  expect(rendered).toContain("来源：资料库；类型：X 帖子")
  expect(rendered).not.toContain("x_post")
})

const OWN = { contentRole: "authored", userRelation: "personal", relationReason: "", sourceType: "note" } as const
const EXTERNAL = { contentRole: "consumed", userRelation: "external", relationReason: "saved article", sourceType: "web" } as const

test("compact evidence: one header line with one time, the event time before the saved time", () => {
  expect(renderCompactEvidence([
    { index: 1, label: "c1", title: "A", text: "one", savedAt: "2026-11-20 09:12", occurredAt: "2023-05-08" },
    { index: 2, label: "c2", title: "B", text: "two", savedAt: "2026-11-21 18:30" },
    { index: 3, title: "C", text: "three" },
  ])).toBe("[c1] A · event 2023-05-08\none\n\n[c2] B · saved 2026-11-21 18:30\ntwo\n\n[3] C\nthree")
})

test("compact evidence carries no App attribution: the developer API never classifies, and the labels are App wording", () => {
  const rendered = renderCompactEvidence([
    { index: 1, label: "c1", title: "A", text: "one", attribution: OWN },
    { index: 2, label: "c2", title: "B", text: "two", attribution: EXTERNAL },
    { index: 3, label: "c3", title: "C", text: "three" },
  ])
  expect(rendered).toBe(["[c1] A", "one", "", "[c2] B", "two", "", "[c3] C", "three"].join("\n"))
})

test("compact evidence: a repeated message timestamp is written once, a changed one is kept, and state lines stay", () => {
  const text = "[2023-05-08 (Mon) 13:56] Ana: hi\n\n[2023-05-08 (Mon) 13:56] Ben: hello\n\n[2023-05-08 (Mon) 14:02] Ana: bye"
  expect(renderCompactEvidence([{ index: 1, label: "c1", title: "Chat", text, lowConfidence: true, bodyState: "link_only" }])).toBe([
    "[c1] Chat",
    "Status: only the link of this item is stored; its text has not been fetched yet (still processing, or the page could not be opened).",
    "Confidence: low (below the usual relevance threshold; only the closest candidate).",
    "[2023-05-08 (Mon) 13:56] Ana: hi", "", "Ben: hello", "", "[2023-05-08 (Mon) 14:02] Ana: bye",
  ].join("\n"))
})

test("compact evidence is English: bitemporal times, and highlights-and-notes mirrors are not relabelled", () => {
  expect(renderCompactEvidence([{ index: 1, label: "c1", title: "Residence", text: "I live downtown", eventTime: "2023-05-07", recordedAt: "2023-05-08", validFrom: "2023-01-10" }]))
    .toBe("[c1] Residence · happened 2023-05-07; recorded 2023-05-08; valid [2023-01-10, open)\nI live downtown")
  const mirror = renderCompactEvidence([{
    index: 1, label: "c1", title: "Notes", text: "【批注】\n引文：原文一句。\n备注：我的看法。",
    attribution: { contentRole: "authored", userRelation: "mixed", relationReason: "", sourceType: "user_note" },
  }])
  expect(mirror).toBe("[c1] Notes\n【批注】\n引文：原文一句。\n备注：我的看法。")
  expect(mirror).not.toContain("用户本人")
})
