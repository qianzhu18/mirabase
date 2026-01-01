import { expect, test } from "vitest"
import { attributionForCloudEvidence } from "../cloud-api/resources/answer-evidence.js"
import { sideStageSkipReason } from "../ingest/side-stage-policy.js"
import { OWNER_NOTE_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "./source-types.js"

test("reserved source types keep their meaning in attribution and side-stage policy", () => {
  expect(attributionForCloudEvidence(OWNER_NOTE_SOURCE_TYPE, undefined, "我的想法").sourceType).toBe("user_note")
  for (const stage of ["classify", "summarize", "distill"] as const) {
    expect(sideStageSkipReason(stage, { sourceType: OWNER_NOTE_SOURCE_TYPE, content: "长文".repeat(200) })).toBe("owner_note_mirror")
    expect(sideStageSkipReason(stage, { sourceType: DOCUMENT_ATTACHMENT_SOURCE_TYPE, content: "原件" })).toBe("document_attachment")
    expect(sideStageSkipReason(stage, { sourceType: ACCOUNT_MEMORY_SOURCE_TYPE, content: "记忆" })).toBe("account_memory")
  }
})
