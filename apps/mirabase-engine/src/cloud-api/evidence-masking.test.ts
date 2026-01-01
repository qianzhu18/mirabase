import { expect, test } from "vitest"

import { answerMasksSecrets } from "../memory/capability-switches.js"
import { maskedEvidenceText } from "./evidence-masking.js"

// Masking is on by default, in the switch table and in the comment on `maskedEvidenceText` alike. This pins the default
// end to end: with the variable unset, evidence leaving the process has the credential masked.
test("credentials are masked by default; off returns the stored text", () => {
  const stored = "The staging router uses password=Tr0ub4dor-9921 for the admin page."
  const masked = maskedEvidenceText(stored, answerMasksSecrets({}))
  expect(masked).toContain("staging router")
  expect(masked).not.toContain("Tr0ub4dor-9921")
  expect(maskedEvidenceText(stored, answerMasksSecrets({ MIRABASE_ANSWER_MASK_SECRETS: "" }))).not.toContain("Tr0ub4dor-9921")
  expect(maskedEvidenceText(stored, answerMasksSecrets({ MIRABASE_ANSWER_MASK_SECRETS: "off" }))).toBe(stored)
})

test("memory responses: text, quotes and windows are masked at any depth; ids, cursors and codes are not", async () => {
  const { maskedMemoryJson, maskedMemoryMarkdown } = await import("./evidence-masking.js")
  const jwtLike = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl"
  const page = {
    data: [{
      id: "distill:ent_1:fact_password", text: "The router uses password=Tr0ub4dor-9921.",
      replaced_by: { id: "x", text: "The router now uses password=N3w-Secret-77." },
      sources: [{ quote: "password=Tr0ub4dor-9921", entry_id: "ent_1" }], quotes: ["api_key: sk-ant-abcdefghijklmnop1234"],
      evidence: [{ quote: "renewal code is LYNX-58", window_before: "token=", window_after: "secret_key=abcdefgh12345" }],
    }],
    next_cursor: jwtLike,
  }
  const out = JSON.stringify(maskedMemoryJson(page, true))
  for (const secret of ["Tr0ub4dor-9921", "N3w-Secret-77", "sk-ant-abcdefghijklmnop1234", "abcdefgh12345"]) expect(out).not.toContain(secret)
  expect(out).toContain("LYNX-58")
  expect(out).toContain(jwtLike)
  expect(out).toContain("distill:ent_1:fact_password")
  expect(maskedMemoryJson(page, false)).toBe(page)
  expect(maskedMemoryMarkdown("- (fact) password=Tr0ub4dor-9921, code LYNX-58", true)).toBe("- (fact) password=[redacted], code LYNX-58")
})

test("knowledge map topics: a model-written label or description is masked; ids and label_source are not", async () => {
  const { maskedMemoryJson } = await import("./evidence-masking.js")
  const map = {
    map_id: "km_1",
    topics: { count: 1, items: [{
      id: "kt_1", label: "Router admin password=Tr0ub4dor-9921", label_source: "model",
      description: "Covers the api_key: sk-ant-abcdefghijklmnop1234 rotation and code LYNX-58", sources: 2, files: 2,
    }] },
  }
  const out = maskedMemoryJson(map, true)
  const topic = out.topics.items[0]
  expect(topic?.label).toBe("Router admin password=[redacted]")
  expect(topic?.description).not.toContain("sk-ant-abcdefghijklmnop1234")
  expect(topic?.description).toContain("LYNX-58")
  expect(topic?.id).toBe("kt_1")
  expect(topic?.label_source).toBe("model")
  expect(maskedMemoryJson(map, false)).toBe(map)
})
