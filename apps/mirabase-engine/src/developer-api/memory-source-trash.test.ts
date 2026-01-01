import { afterEach, beforeEach, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Memories distilled from a file when the file is trashed, restored and purged. The console's delete confirmation text
// depends on this behavior.

const FIRST = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const SECOND = "下周一要核对恢复手册的第三步"
const NOTE = `${FIRST}。\n${SECOND}。`
const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

const distiller: FactExtractor = {
  configured: true,
  // The first line of a file-shaped event text is the file name. The scripted model emits one fact per sentence, so it
  // must start from the second line.
  extractFacts: (prompt: string): Promise<ExtractionResult> =>
    Promise.resolve({ kind: "generated", json: distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\"")) }),
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
})

afterEach(async () => {
  await fixture.close()
})

function send(method: string, path: string, body?: unknown, headers: Readonly<Record<string, string>> = { "content-type": "application/json" }): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method, headers: keyHeaders(admin.token, headers), ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }))
}

async function putFile(path: string): Promise<string> {
  const written = await send("PUT", `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, NOTE, { "content-type": "text/plain" })
  expect(written.status, await written.clone().text()).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
  return (((await written.json()) as Json)["entry"] as Json)["id"] as string
}

/** Lists the memories from this file; the `entry_id` of a distilled fact is its source Entry. */
async function listedFrom(entryId: string): Promise<readonly string[]> {
  const listed = await send("GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`)
  expect(listed.status).toBe(200)
  return ((await listed.json()) as { data: Json[] }).data
    .filter((memory) => memory["entry_id"] === entryId).map((memory) => memory["text"] as string).sort()
}

async function factRows(entryId: string): Promise<readonly { readonly status: string }[]> {
  return (await fixture.admin.query<{ status: string }>("SELECT status FROM facts WHERE strpos(id, $1) = 1", [`distill:${entryId}:`])).rows
}

test("trash: its memory disappears from the list at once; restore distills again and it returns", async () => {
  const entryId = await putFile("/notes/backup.md")
  const before = await listedFrom(entryId)
  expect(before.length).toBeGreaterThan(0)

  expect((await send("DELETE", `/v2/entries/${entryId}`)).status).toBe(200)
  // Unreadable from the moment of deletion, before the cleanup job runs.
  expect(await listedFrom(entryId)).toEqual([])
  await processUntilIdle(fixture.engine)
  // The cleanup job retires them without deleting rows; restore distills them again.
  expect((await factRows(entryId)).every((fact) => fact.status !== "active")).toBe(true)

  const restored = await send("POST", `/v2/entries/${entryId}/restore`)
  expect(restored.status, await restored.clone().text()).toBe(200)
  await processUntilIdle(fixture.engine)
  expect(await listedFrom(entryId)).toEqual(before)
})

test("deleting a directory and undoing the batch: memory disappears and then returns", async () => {
  const entryId = await putFile("/folder/inner/backup.md")
  const before = await listedFrom(entryId)
  expect(before.length).toBeGreaterThan(0)
  const deleted = await send("POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "delete", path: "/folder", recursive: true }] })
  expect(deleted.status, await deleted.clone().text()).toBe(200)
  const batch = ((await deleted.json()) as Json)["delete_batch_id"] as string
  expect(await listedFrom(entryId)).toEqual([])
  await processUntilIdle(fixture.engine)
  const restored = await send("POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "restore", delete_batch_id: batch }] })
  expect(restored.status, await restored.clone().text()).toBe(200)
  await processUntilIdle(fixture.engine)
  expect(await listedFrom(entryId)).toEqual(before)
})

test("purge: its memory and fact rows are deleted and cannot be read anywhere", async () => {
  const entryId = await putFile("/notes/purged.md")
  expect((await listedFrom(entryId)).length).toBeGreaterThan(0)
  expect((await send("DELETE", `/v2/entries/${entryId}`)).status).toBe(200)
  expect((await send("POST", `/v2/entries/${entryId}/purge`)).status).toBe(202)
  await processUntilIdle(fixture.engine)
  expect(await listedFrom(entryId)).toEqual([])
  expect(await factRows(entryId)).toEqual([])
  const restore = await send("POST", `/v2/entries/${entryId}/restore`)
  expect(restore.status).toBeGreaterThanOrEqual(400)
})
