import { test } from "node:test"
import assert from "node:assert/strict"

test("compiled package supports write-to-read byte location without an engine", async () => {
  const api = await import("@mirabase/evidence")
  const text = "知识🌱，伴你同行"
  const [column] = api.chunkLocatorColumns(text, [{ start: 0, end: text.length }], {})
  assert.equal(column.charEnd, Buffer.byteLength(text, "utf8"))
  const locator = api.locatorFor({
    chunk_id: "chk_package",
    text,
    locator: { ...column, modality: "text", dom: null, region: null },
  }, new Set(["heading", "text-offset"]))
  assert.deepEqual(api.EvidenceLocatorSchema.parse(locator), {
    type: "text-offset", start: 0, end: Buffer.byteLength(text, "utf8"),
  })
  assert.equal(Buffer.from(text).subarray(locator.start, locator.end).toString("utf8"), text)
  assert.equal(api.sourceQuoteMatches(text, "知识🌱"), true)
  assert.equal(api.sourceQuoteMatches(text, "不存在的引文"), false)
  assert.equal(api.sourceQuoteMatches(api.SOURCE_QUOTE_WHITESPACE, api.SOURCE_QUOTE_WHITESPACE), false)
  for (const path of ["src/domain/locator-contract.ts", "dist/domain/locator-projection.js", "package.json"]) {
    await assert.rejects(import(`@mirabase/evidence/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
  }
})

test("compiled package validates user context without an engine or a database", async () => {
  const { UserContextItemSchema } = await import("@mirabase/evidence")
  const context = {
    id: "ctx_package", statement: "保留来源便于核对。", scope: "space:spc_package",
    source_kind: "confirmed_suggestion", source_annotation_ids: ["ann_package"], confidence: 1,
    valid_at: null, invalid_at: null, created_at: "2026-09-07T12:00:00Z",
    expired_at: null, status: "active", superseded_by: null,
  }
  assert.deepEqual(UserContextItemSchema.parse(context), context)
  assert.equal(UserContextItemSchema.safeParse({ ...context, source_annotation_ids: [] }).success, false)
  assert.equal(UserContextItemSchema.safeParse({ ...context, confidence: 0.8 }).success, false)
  await assert.rejects(import("@mirabase/evidence/dist/adapters/user-context-contract.js"), {
    code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  })
})
