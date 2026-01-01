import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, fileUrl, type FileClient, type FileWriteBody } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Creating a snapshot against concurrent writes. A snapshot is materialized and reads the change sequence in one
// statement under the Space lock, so a write is either entirely in the snapshot with no event after the cursor, or
// entirely outside it with its event after the cursor. A third connection holds the Space lock and `pg_stat_activity`
// confirms the request waits on it before release; no sleeping.
//
// A `PUT` of a new version takes two transactions: the first locks, checks and rolls back, the original is prepared
// outside any transaction, and the second locks again and writes. A snapshot queued behind the `PUT` therefore gets the
// lock when the first transaction releases it and the second queues behind the snapshot. In both orders the snapshot
// pins the old version and the new version's event follows the cursor. `DELETE` takes one transaction; when it runs
// before the snapshot the file is not in the snapshot.

const SNAPSHOTS = `/v2/spaces/${TREE_SPACE}/snapshots`
const CHANGES = `/v2/spaces/${TREE_SPACE}/changes`

type Snapshot = { readonly id: string; readonly changes_cursor: string }
type ChangePage = { readonly data: readonly { readonly op: string; readonly entry_id: string; readonly version_id?: string }[] }

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db
let left: FileClient
let right: FileClient
let leftPid: number
let rightPid: number

beforeEach(async () => {
  schema = await openSharedSchema()
  first = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
  admin = await first.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
  left = fileClient(first.appWithEnv(FILE_ENV), () => admin.token)
  right = fileClient(second.appWithEnv(FILE_ENV), () => admin.token)
  leftPid = await backendPidOf(first.engine.db)
  rightPid = await backendPidOf(second.engine.db)
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

function snapshotOn(app: ApiKeyFixture, name: string): Promise<Response> {
  return Promise.resolve(app.appWithEnv(FILE_ENV).request(SNAPSHOTS, {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ name }),
  }))
}

async function holdSpaceLock(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
}

async function waitFor(pids: readonly number[]): Promise<void> {
  await waitUntil("请求停在 Space 行锁上", async () => (await lockWaitingPids(poller, pids)).length === pids.length)
}

async function pinnedVersion(snapshotId: string, entryId: string): Promise<string | undefined> {
  const rows = await poller.query<{ version_id: string }>(
    "SELECT version_id FROM space_snapshot_files WHERE snapshot_id = $1 AND entry_id = $2", [snapshotId, entryId],
  )
  return rows.rows[0]?.version_id
}

async function changesAfter(cursor: string): Promise<ChangePage> {
  const response = await first.appWithEnv(FILE_ENV).request(`${CHANGES}?cursor=${encodeURIComponent(cursor)}`, { headers: keyHeaders(admin.token) })
  return await response.json() as ChangePage
}

async function settledSnapshot(response: Promise<Response>): Promise<Snapshot> {
  const settled = await response
  expect(settled.status, await settled.clone().text()).toBe(201)
  return await settled.json() as Snapshot
}

test.each(["快照先排队", "PUT 先排队"] as const)("interleaved with PUT (%s): the snapshot pins the old version and the new version's event follows the cursor", async (order) => {
  const seed = await left.write("/a.md", "base")
  await holdSpaceLock()
  let snapshot: ReturnType<typeof trackSettled<Response>>
  let write: ReturnType<typeof trackSettled<Response>>
  if (order === "快照先排队") {
    snapshot = trackSettled(snapshotOn(first, "s"))
    await waitFor([leftPid])
    write = trackSettled(right.put("/a.md", "changed"))
  } else {
    write = trackSettled(right.put("/a.md", "changed"))
    await waitFor([rightPid])
    snapshot = trackSettled(snapshotOn(first, "s"))
  }
  await waitFor([leftPid, rightPid])
  await holder.exec("COMMIT")
  const taken = await settledSnapshot(snapshot.promise)
  const written = await (await write.promise).json() as FileWriteBody
  expect(written.version_id).not.toBe(seed.version_id)

  expect(await pinnedVersion(taken.id, seed.entry.id)).toBe(seed.version_id)
  const after = await changesAfter(taken.changes_cursor)
  expect(after.data.map((change) => [change.entry_id, change.version_id])).toEqual([[seed.entry.id, written.version_id]])
  const text = await left.get("/a.md", `&snapshot=${taken.id}&view=text`)
  expect(await text.json()).toMatchObject({ text: "base", version_id: seed.version_id })
})

test("DELETE takes the lock first: the file is not in the snapshot and no delete event follows the cursor", async () => {
  const seed = await left.write("/a.md", "base")
  const kept = await left.write("/b.md", "kept")
  await holdSpaceLock()
  const removal = trackSettled(Promise.resolve(second.appWithEnv(FILE_ENV).request(fileUrl("/a.md"), {
    method: "DELETE", headers: keyHeaders(admin.token),
  })))
  await waitFor([rightPid])
  const snapshot = trackSettled(snapshotOn(first, "s"))
  await waitFor([leftPid, rightPid])
  await holder.exec("COMMIT")
  expect((await removal.promise).status).toBe(200)
  const taken = await settledSnapshot(snapshot.promise)
  expect(await pinnedVersion(taken.id, seed.entry.id)).toBeUndefined()
  expect(await pinnedVersion(taken.id, kept.entry.id)).toBe(kept.version_id)
  expect((await changesAfter(taken.changes_cursor)).data).toEqual([])
})
