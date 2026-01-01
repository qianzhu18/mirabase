import { afterAll, beforeAll, expect, test } from "vitest"

import { readParsedSummaries } from "../cloud-api/resources/developer-parsed.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `knowledge.parsed`: an entry read reports what the content was parsed into. Real routes, a real key and a real
// database; parsing and indexing run to completion.

type Json = Record<string, unknown>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeAll(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterAll(async () => { await fixture.close() })

async function put(path: string, body: string, contentType: string): Promise<Json> {
  const response = await app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": contentType }), body,
  })
  expect(response.status, path).toBeLessThan(300)
  // The receipt is `{ entry, version_id, … }`, with the entry inside.
  return (await response.json() as { entry: Json }).entry
}

const knowledgeOf = (entry: Json): Json => entry["knowledge"] as Json

test("the write receipt has no parsed; after processing both the list and the read by id have it, with passage and character counts for text", async () => {
  const receipt = await put("/parsed/notes.md", "# 上线计划\n\n蓝鲸项目周五上线。\n\n张伟负责值班。", "text/markdown")
  expect(knowledgeOf(receipt)).not.toHaveProperty("parsed")
  const id = receipt["id"] as string

  // Not processed yet: there is no current version and so no parsed.
  const before = await (await app.request(`/v2/entries/${id}`, { headers: keyHeaders(admin.token) })).json() as Json
  expect(knowledgeOf(before)).not.toHaveProperty("parsed")

  await processUntilIdle(fixture.engine)
  const after = await (await app.request(`/v2/entries/${id}`, { headers: keyHeaders(admin.token) })).json() as Json
  const parsed = knowledgeOf(after)["parsed"] as Json
  expect(parsed["passages"]).toBeGreaterThan(0)
  expect(parsed["characters"]).toBeGreaterThan(10)
  expect(parsed).not.toHaveProperty("sheets")
  expect(parsed).not.toHaveProperty("duration_ms")

  const listed = await (await app.request(`/v2/entries?space_id=${TREE_SPACE}`, { headers: keyHeaders(admin.token) })).json() as { data: Json[] }
  expect(knowledgeOf(listed.data.find((entry) => entry["id"] === id)!)["parsed"]).toEqual(parsed)
})

test("tables report sheet, row and column counts", async () => {
  const receipt = await put("/parsed/orders.csv", "order_id,customer,amount\n1,ACME,120\n2,Globex,80\n3,ACME,45\n", "text/csv")
  await processUntilIdle(fixture.engine)
  const entry = await (await app.request(`/v2/entries/${receipt["id"] as string}`, { headers: keyHeaders(admin.token) })).json() as Json
  expect(knowledgeOf(entry)["parsed"]).toMatchObject({ sheets: 1, columns: 3 })
  expect((knowledgeOf(entry)["parsed"] as Json)["rows"]).toBeGreaterThanOrEqual(3)
})

test("audio and video: duration comes from the document or else the end of the last segment; speakers are counted by distinct names; odd parser values cause no error", async () => {
  const receipt = await put("/parsed/recording.md", "第一句。\n\n第二句。", "text/markdown")
  await processUntilIdle(fixture.engine)
  const entry = await (await app.request(`/v2/entries/${receipt["id"] as string}`, { headers: keyHeaders(admin.token) })).json() as Json
  const version = knowledgeOf(entry)["indexed_version_id"] as string
  const setMeta = async (meta: unknown) => {
    await fixture.admin.query("UPDATE documents SET meta = $1::jsonb WHERE version_id = $2", [JSON.stringify(meta), version])
    return (await readParsedSummaries(fixture.admin, [version])).get(version)!
  }
  const segments = [{ start_ms: 0, end_ms: 4000, speaker: "A" }, { start_ms: 4000, end_ms: 9500, speaker: "B" }, { start_ms: 9500, end_ms: 61000, speaker: "A" }]
  expect(await setMeta({ modality: "audio", audio_segments: { segments } })).toMatchObject({ duration_ms: 61000, speakers: 2 })
  expect(await setMeta({ modality: "video", duration_ms: 90000, audio_segments: { segments } })).toMatchObject({ duration_ms: 90000, speakers: 2 })
  // No speakers were separated: `speakers` is not reported.
  expect(await setMeta({ modality: "audio", audio_segments: { segments: [{ start_ms: 0, end_ms: 1000 }] } })).not.toHaveProperty("speakers")
  // Malformed meta is treated as absent; passage and character counts are still given.
  const odd = await setMeta({ duration_ms: "soon", audio_segments: { segments: "none" }, table: { sheets: [{ row_count: "many", column_count: -1 }] } })
  expect(odd.passages).toBeGreaterThan(0)
  expect(odd).not.toHaveProperty("duration_ms")
  expect(odd).toMatchObject({ sheets: 1, rows: 0, columns: 0 })
  expect((await readParsedSummaries(fixture.admin, [])).size).toBe(0)
})
