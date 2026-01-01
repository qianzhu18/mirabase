import { expect, test } from "vitest"
import { ChunkEvidenceMetadataSchema, EvidenceUnitSchema } from "../src/index.js"

const metadata = {
  format: "mirabase.chunk-evidence/1", unit_kind: "page_block", content_hash: "a".repeat(64),
  locators: [{ type: "pdf-region", page: 1, region: { x: 0, y: 0, width: 1, height: 1 } }],
  speaker_or_author: null, parent_id: null, prev_id: null, next_id: "chk_next",
}
const unit = {
  id: "chk_1", entry_id: "ent_1", version_id: "ver_1", space_id: "spc_1", content_text: "原文证据",
  captured_at: "2026-09-07T12:00:00Z", event_time: null, context_prefix: "标题",
  unit_kind: metadata.unit_kind, content_hash: metadata.content_hash, locators: metadata.locators,
  speaker_or_author: null, parent_id: null, prev_id: null, next_id: "chk_next",
}

test("metadata cannot overwrite relational ownership, identity or source body", () => {
  expect(ChunkEvidenceMetadataSchema.parse(metadata)).toEqual(metadata)
  for (const extra of [{ entry_id: "other" }, { space_id: "other" }, { content_text: "forged" }, { id: "other" }]) {
    expect(ChunkEvidenceMetadataSchema.safeParse({ ...metadata, ...extra }).success).toBe(false)
  }
})

test("a source evidence unit requires a nonempty body, a SHA-256 and an addressable location", () => {
  expect(EvidenceUnitSchema.parse(unit)).toEqual(unit)
  for (const invalid of [{ content_text: "" }, { content_hash: "not-a-hash" }, { locators: [] }, { captured_at: "yesterday" }]) {
    expect(EvidenceUnitSchema.safeParse({ ...unit, ...invalid }).success).toBe(false)
  }
})

test.each(["parent_id", "prev_id", "next_id"])("%s cannot point back to the same evidence unit", (field) => {
  expect(EvidenceUnitSchema.safeParse({ ...unit, [field]: unit.id }).success).toBe(false)
})
