import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { processUntilIdle } from "../ingest.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// Feedback against purge and feedback against feedback. Interleavings are confirmed with `pg_stat_activity`: a request
// is released only once it is really waiting on the trace row. No sleeps.

type Pack = { readonly pack_id: string; readonly items: readonly { readonly citation_id: string }[] }

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db
let leftPid: number
let rightPid: number
let built: Pack

function feedback(fixture: ApiKeyFixture, used: readonly string[]): Response | Promise<Response> {
  return fixture.appWithEnv(FILE_ENV).request(`/v2/retrieval/context/${built.pack_id}/feedback`, {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ used_citation_ids: used }),
  })
}

beforeEach(async () => {
  schema = await openSharedSchema()
  const indexes = () => ({ searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  first = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, ...indexes() })
  second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false, ...indexes() })
  admin = await first.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
  const app = first.appWithEnv(FILE_ENV)
  const files = fileClient(app, () => admin.token)
  await files.write("/a.md", "预算方案甲的内容。\n")
  await files.write("/b.md", "预算方案乙的内容。\n")
  await processUntilIdle(first.engine)
  const response = await app.request("/v2/retrieval/context", {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ task: "预算方案", tier: "fast" }),
  })
  built = await response.json() as Pack
  expect(built.items.length).toBeGreaterThanOrEqual(2)
  leftPid = await backendPidOf(first.engine.db)
  rightPid = await backendPidOf(second.engine.db)
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

async function holdTrace(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM recall_traces WHERE id = $1 FOR UPDATE", [built.pack_id])
}

async function stored(): Promise<readonly string[] | undefined> {
  const rows = await poller.query<{ readonly used_citation_ids: readonly string[] }>(
    "SELECT used_citation_ids FROM context_pack_feedback WHERE pack_id = $1", [built.pack_id])
  return rows.rows[0]?.used_citation_ids
}

test("two feedback requests at once queue, and the result is the union with nothing repeated or lost", async () => {
  const [one, two] = built.items.map((item) => item.citation_id)
  if (one === undefined || two === undefined) throw new Error("need two items")
  await holdTrace()
  const left = trackSettled(Promise.resolve(feedback(first, [one, two])))
  const right = trackSettled(Promise.resolve(feedback(second, [two])))
  await waitUntil("两个回报都停在轨迹行上", async () => (await lockWaitingPids(poller, [leftPid, rightPid])).length === 2)
  await holder.exec("COMMIT")
  const responses = await Promise.all([left.promise, right.promise])
  expect(responses.map((response) => response.status)).toEqual([204, 204])
  expect([...(await stored() ?? [])].sort()).toEqual([one, two].sort())
})

test("the purge delete goes first: feedback waits for its commit, finds no row, answers 404 and leaves no orphan row", async () => {
  const citation = built.items[0]?.citation_id ?? "c1"
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("DELETE FROM recall_traces WHERE id = $1", [built.pack_id])
  const pending = trackSettled(Promise.resolve(feedback(first, [citation])))
  await waitUntil("回报停在被删的轨迹行上", async () => (await lockWaitingPids(poller, [leftPid])).length === 1)
  await holder.exec("COMMIT")
  expect((await pending.promise).status).toBe(404)
  expect(await stored()).toBeUndefined()
})

test("feedback goes first: the delete waits for its commit and the cascade removes the row", async () => {
  const citation = built.items[0]?.citation_id ?? "c1"
  await holdTrace()
  const pending = trackSettled(Promise.resolve(feedback(first, [citation])))
  await waitUntil("回报停在轨迹行上", async () => (await lockWaitingPids(poller, [leftPid])).length === 1)
  await holder.exec("COMMIT")
  expect((await pending.promise).status).toBe(204)
  expect(await stored()).toEqual([citation])
  await first.admin.query("DELETE FROM recall_traces WHERE id = $1", [built.pack_id])
  expect(await stored()).toBeUndefined()
})
