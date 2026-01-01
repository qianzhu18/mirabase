import { expect, test } from "vitest"

import { DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "../recall/recall-scope.js"
import { sideStageSkipReason } from "./side-stage-policy.js"

const LONG_TEXT = "附件里识别出来的一大段文字，足够长，长到任何长度门槛都挡不住它。".repeat(20)

test("document attachment: the classify, summarize and distill side stages are all skipped, however long the text", () => {
  for (const stage of ["classify", "summarize", "distill"] as const) {
    expect(sideStageSkipReason(stage, { sourceType: DOCUMENT_ATTACHMENT_SOURCE_TYPE, content: LONG_TEXT }))
      .toBe("document_attachment")
  }
})

test("control: the same text as an ordinary note is processed as usual", () => {
  for (const stage of ["classify", "summarize", "distill"] as const) {
    expect(sideStageSkipReason(stage, { sourceType: "note", content: LONG_TEXT })).toBeUndefined()
  }
})

test("private account evidence stays out of classification, summaries and distillation, including backfills", () => {
  for (const stage of ["classify", "summarize", "distill"] as const) {
    expect(sideStageSkipReason(stage, { sourceType: "account_memory", content: LONG_TEXT }))
      .toBe("account_memory")
  }
})
