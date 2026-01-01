import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient } from "../developer-api/file-test-support.js"
import { TREE_TENANT } from "../developer-api/tree-test-support.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordProjectionPayloadChanges } from "./outbox.js"

// The set-form refresh relies on row locks, not the advisory lock. The interleaving is confirmed through
// `pg_stat_activity`: the holder is released only once the other side waits on a row lock.

let schema: SharedSchema
let fixture: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, dataDir: schema.dataDir, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await fixture.close()
  await schema.dispose()
})

async function published(path: string): Promise<string> {
  const write = await fileClient(fixture.appWithEnv(FILE_ENV), () => admin.token).write(path, "投影刷新的并发\n")
  await processUntilIdle(fixture.engine)
  return write.entry.id
}

function refresh(entryId: string): Promise<readonly { readonly projectionVersion: number }[]> {
  return withEngineTenant(fixture.engine, TREE_TENANT).db.transaction((tx) => recordProjectionPayloadChanges(tx, { tenant: TREE_TENANT, entryIds: [entryId] }))
}

// Read the backend pid before opening the transaction: the transaction holds this `Db`'s serialization gate, so the pid
// query would queue behind it while it waits for the holder to commit.
async function refreshPids(): Promise<readonly number[]> {
  return [await backendPidOf(fixture.engine.db)]
}

async function waitForRefresh(pids: readonly number[]): Promise<void> {
  await waitUntil("刷新停在账本的行锁上", async () => (await lockWaitingPids(poller, pids)).length === pids.length)
}

test("a refresh waits for a concurrent delete intent to commit and does not upgrade it back to upsert", async () => {
  const entryId = await published("/race.md")
  const pids = await refreshPids()
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("UPDATE search_projection_outbox SET action = 'delete', source_version_id = NULL WHERE entry_id = $1", [entryId])
  const pending = trackSettled(refresh(entryId))
  await waitForRefresh(pids)
  expect(pending.settled()).toBe(false)
  await holder.exec("COMMIT")
  expect(await pending.promise).toEqual([])
  const row = (await fixture.admin.query<{ readonly action: string }>("SELECT action FROM search_projection_outbox WHERE entry_id = $1", [entryId])).rows[0]
  expect(row?.action).toBe("delete")
})

test("a refresh reads a concurrently bumped version and bumps it again without lowering the watermark", async () => {
  const entryId = await published("/race.md")
  const before = (await fixture.admin.query<{ readonly projection_version: string }>(
    "SELECT projection_version::text FROM search_projection_outbox WHERE entry_id = $1", [entryId],
  )).rows[0]?.projection_version ?? "0"
  const pids = await refreshPids()
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("UPDATE search_projection_outbox SET projection_version = projection_version + 1 WHERE entry_id = $1", [entryId])
  const pending = trackSettled(refresh(entryId))
  await waitForRefresh(pids)
  await holder.exec("COMMIT")
  const [work] = await pending.promise
  expect(work?.projectionVersion).toBe(Number(before) + 2)
})
