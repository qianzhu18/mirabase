import { expect, test } from "vitest"

import { attributionForCloudEvidence, toAnswerContexts, type CloudEvidenceAttribution } from "./answer-evidence.js"
import type { RecallEvidence } from "../../contracts/recall-contract.js"

function evidence(sourceType: string, chunkId = "chk_1"): RecallEvidence {
  return {
    entry_id: "ent_1",
    version_id: "ver_1",
    chunk_id: chunkId,
    citation_id: "c1",
    title: "笔记",
    snippet: "鹤鸣口令是青瓷灯。",
    locator: { type: "heading", heading_path: [], block_id: chunkId, text_range: { start: 0, end: 24 } },
    locators: [{ type: "heading", heading_path: [], block_id: chunkId, text_range: { start: 0, end: 24 } }],
    source_type: sourceType,
    space_id: "spc_1",
    score: 1,
    processing_status: "published",
  }
}

const authoredTags: CloudEvidenceAttribution = {
  content_role: "authored",
  user_relation: "personal",
  relation_reason: "用户自己写的周计划",
}

test("the classifier's attribution tags decide whether a passage is the user's own material", () => {
  expect(attributionForCloudEvidence("note", authoredTags)).toMatchObject({
    contentRole: "authored",
    userRelation: "personal",
    relationReason: "用户自己写的周计划",
    sourceType: "note",
  })
  const contexts = toAnswerContexts([evidence("note")], new Map([["chk_1", authoredTags]]))
  expect(contexts[0]?.attribution).toMatchObject({ contentRole: "authored", userRelation: "personal", sourceType: "note" })
})

test("an imported TXT / Markdown file is not the user's own writing just because of its file type (Codex 11-P1#1)", () => {
  for (const sourceType of ["markdown", "text", "manual", "note"]) {
    expect(attributionForCloudEvidence(sourceType)).toMatchObject({
      contentRole: "consumed",
      userRelation: "unknown",
      sourceType,
    })
  }
  // The classifier labels this as external material; the label wins over the source type.
  expect(attributionForCloudEvidence("markdown", {
    content_role: "consumed", user_relation: "external", relation_reason: "转存的文章",
  })).toMatchObject({ contentRole: "consumed", userRelation: "external", relationReason: "转存的文章" })
})

test("evidence without tags in the map falls back to unknown, never to personal", () => {
  const contexts = toAnswerContexts([evidence("markdown", "chk_2")], new Map([["chk_1", authoredTags]]))
  expect(contexts[0]?.attribution).toMatchObject({ contentRole: "consumed", userRelation: "unknown" })
})

test("partially filled tags fill the gaps conservatively", () => {
  expect(attributionForCloudEvidence("note", {
    content_role: "authored", user_relation: null, relation_reason: null,
  })).toMatchObject({ contentRole: "authored", userRelation: "unknown" })
})

test("saved materials stay consumed and still carry sourceType for citation rules", () => {
  expect(attributionForCloudEvidence("pdf")).toMatchObject({
    contentRole: "consumed",
    userRelation: "unknown",
    sourceType: "pdf",
  })
})

test("the owner's highlight/annotation mirror (user_note) is the user's own material", () => {
  // A `user_note` derived from an article holds the user's own highlights and notes. It is a reserved type that is
  // never classified. Labelling it as not the user's own would make the model refuse to answer from the user's notes.
  const ownWords = "我对《创业笔记》的备注与批注\n来源：https://example.com/a\n条目：ent_9\n\n【备注】\n下周把这套方法用到我们的项目上。"
  expect(attributionForCloudEvidence("user_note", undefined, ownWords)).toMatchObject({
    contentRole: "authored",
    userRelation: "personal",
    sourceType: "user_note",
  })
  expect(attributionForCloudEvidence("user_note", undefined, "【批注】\n\n备注：这一段我不同意。")).toMatchObject({
    contentRole: "authored",
    userRelation: "personal",
  })
})

test("a highlight's quoted text in the mirror is the article author's words, not the user's", () => {
  // A pure highlight holds only the quote, which is the article author's experience. Given as the user's own material,
  // the model could answer it as the user's experience.
  const pureHighlight = "我对《创业笔记》的备注与批注\n来源：https://example.com/a\n条目：ent_9\n\n【批注】\n\n引文：我在2024年创办了某公司"
  expect(attributionForCloudEvidence("user_note", undefined, pureHighlight)).toMatchObject({
    contentRole: "consumed",
    userRelation: "mixed",
    sourceType: "user_note",
  })
  // A quote mixed with the user's note: the chunk is not the user's own material either.
  expect(attributionForCloudEvidence("user_note", undefined, "【批注】\n\n引文：我在2024年创办了某公司\n备注：值得学习")).toMatchObject({
    contentRole: "consumed",
    userRelation: "mixed",
  })
  // A chunk cut in the middle of a quote has no recognizable header and is treated as not the user's own.
  expect(attributionForCloudEvidence("user_note", undefined, "公司第二年就盈利了。\n备注：值得学习")).toMatchObject({
    contentRole: "consumed",
    userRelation: "mixed",
  })
  // A chunk starting with `备注：` may be a continuation line of a multi-line quote and is treated as not the user's own.
  expect(attributionForCloudEvidence("user_note", undefined, "备注：原文里自带的一行\n第二段原文")).toMatchObject({
    contentRole: "consumed",
    userRelation: "mixed",
  })
  // Evidence shown to the model uses the same decision.
  const contexts = toAnswerContexts([{ ...evidence("user_note"), snippet: pureHighlight }])
  expect(contexts[0]?.attribution).toMatchObject({ contentRole: "consumed", userRelation: "mixed" })
})
