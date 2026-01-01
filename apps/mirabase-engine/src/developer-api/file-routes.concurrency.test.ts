import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type FileWriteBody } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Two engines on the same data. Interleavings are confirmed with `pg_stat_activity`: a request is released only once it
// is really waiting on the lock. No sleeps.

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
  // Fetched in advance: while a request is in flight the transaction holds this connection's gate, and reading the pid
  // would wait for it to end.
  leftPid = await backendPidOf(first.engine.db)
  rightPid = await backendPidOf(second.engine.db)
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

async function holdSpaceLock(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
}

async function waitForBoth(): Promise<void> {
  const pids = [leftPid, rightPid]
  await waitUntil("两个请求都停在 Space 行锁上", async () => (await lockWaitingPids(poller, pids)).length === pids.length)
}

async function waitForLeft(): Promise<void> {
  await waitUntil("请求停在 Space 行锁上", async () => (await lockWaitingPids(poller, [leftPid])).length === 1)
}

test("two PUTs racing for one new path: one creates, one updates, the version chain is linear and no extra entry appears", async () => {
  await holdSpaceLock()
  const a = trackSettled(left.put("/a.md", "from left"))
  const b = trackSettled(right.put("/a.md", "from right"))
  await waitForBoth()
  await holder.exec("COMMIT")
  const responses = await Promise.all([a.promise, b.promise])
  expect(responses.map((response) => response.status).sort()).toEqual([200, 201])
  const bodies = await Promise.all(responses.map((response) => response.json() as Promise<FileWriteBody>))
  expect(new Set(bodies.map((body) => body.entry.id)).size).toBe(1)
  const created = bodies.find((body) => body.previous_version_id === undefined)
  const updated = bodies.find((body) => body.previous_version_id !== undefined)
  expect(updated?.previous_version_id).toBe(created?.version_id)
  const nodes = await poller.query("SELECT 1 FROM path_nodes")
  expect(nodes.rows).toHaveLength(1)
  const latest = await poller.query<{ latest_version_id: string }>("SELECT latest_version_id FROM entries")
  expect(latest.rows).toEqual([{ latest_version_id: updated?.version_id }])
})

test("two If-None-Match: * racing for one path: one 201, one 412, and the winner's content stays", async () => {
  await holdSpaceLock()
  const a = trackSettled(left.put("/a.md", "from left", { "if-none-match": "*" }))
  const b = trackSettled(right.put("/a.md", "from right", { "if-none-match": "*" }))
  await waitForBoth()
  await holder.exec("COMMIT")
  const responses = await Promise.all([a.promise, b.promise])
  expect(responses.map((response) => response.status).sort()).toEqual([201, 412])
  const winner = responses.find((response) => response.status === 201)
  const winnerBody = await winner?.json() as FileWriteBody
  const loser = await errorOf(responses.find((response) => response.status === 412) ?? new Response("{}"))
  expect(loser["current_version_id"]).toBe(winnerBody.version_id)
  expect((await poller.query("SELECT 1 FROM versions")).rows).toHaveLength(1)
})

test("two updates with the same If-Match: only one succeeds", async () => {
  const seed = await left.write("/a.md", "base")
  const ifMatch = { "if-match": `"${seed.version_id}"` }
  await holdSpaceLock()
  const a = trackSettled(left.put("/a.md", "from left", ifMatch))
  const b = trackSettled(right.put("/a.md", "from right", ifMatch))
  await waitForBoth()
  await holder.exec("COMMIT")
  const statuses = (await Promise.all([a.promise, b.promise])).map((response) => response.status).sort()
  expect(statuses).toEqual([200, 412])
})

test("PUT interleaved with DELETE: the later one is judged against the earlier commit, and no version grows on a tombstone", async () => {
  const seed = await left.write("/a.md", "base")
  await holdSpaceLock()
  const removal = trackSettled(left.remove("/a.md"))
  await waitForLeft()
  const write = trackSettled(right.put("/a.md", "after", { "if-match": `"${seed.version_id}"` }))
  await waitForBoth()
  await holder.exec("COMMIT")
  const [deleted, written] = await Promise.all([removal.promise, write.promise])
  expect(deleted?.status).toBe(200)
  // The PUT's first attempt comes after the delete: the file is gone and `If-Match` fails.
  expect(written?.status).toBe(412)
  const versions = await poller.query("SELECT 1 FROM versions WHERE entry_id = $1", [seed.entry.id])
  expect(versions.rows).toHaveLength(1)
})

test("without the Space lock the response is 409 space_busy after 2 seconds with Retry-After, and no original is left behind", async () => {
  await holdSpaceLock()
  const response = await left.put("/a.md", "blocked")
  await holder.exec("ROLLBACK")
  expect(response.status).toBe(409)
  expect(response.headers.get("retry-after")).toBe("1")
  expect(await errorOf(response)).toMatchObject({ code: "space_busy", retryable: true, remediation: { action: "wait_and_retry" } })
  expect((await poller.query("SELECT 1 FROM captures")).rows).toEqual([])
})

test("one batch item hits space_busy: the receipt is not recorded, and a resend with the same key replays the committed items and writes this one", async () => {
  const seed = await left.write("/b.md", "old")
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [seed.entry.id])
  const key = { "idempotency-key": "batch-busy" }
  const items = [{ op: "put", path: "/a.md", content: "one" }, { op: "put", path: "/b.md", content: "new" }]
  type Batch = { data: { status: number; write?: FileWriteBody; error?: Record<string, unknown> }[] }
  const first = await (await left.batch(items, key)).json() as Batch
  await holder.exec("ROLLBACK")
  expect(first.data.map((item) => item.status)).toEqual([201, 409])
  expect(first.data[1]?.error).toMatchObject({ code: "space_busy", retryable: true, remediation: { action: "wait_and_retry" } })
  const second = await (await left.batch(items, key)).json() as Batch
  expect(second.data[0]).toEqual(first.data[0])
  expect(second.data[1]).toMatchObject({ status: 200, write: { previous_version_id: seed.version_id, version_created: true } })
  expect(await (await left.batch(items, key)).json()).toEqual(second)
  expect((await poller.query("SELECT 1 FROM versions WHERE entry_id = $1", [seed.entry.id])).rows).toHaveLength(2)
})

/**
 * The request has hit the entry row lock once and backed off. It does not join the lock wait queue (the whole command
 * rolls back and retries), so this checks the last statement on its connection: during the 25 ms backoff that is the
 * rollback.
 */
async function waitForLeftBackingOff(): Promise<void> {
  await waitUntil("请求撞过条目行锁、退回去了", async () => (await poller.query<{ readonly backing_off: boolean }>(
    "SELECT (state = 'idle' AND query ILIKE 'ROLLBACK%') AS backing_off FROM pg_stat_activity WHERE pid = $1", [leftPid])).rows[0]?.backing_off === true)
}

test("a worker holds the entry row and commits soon: the write waits and does not answer 409", async () => {
  // Just after a file is written, the worker holds this row briefly each time it commits a processing stage, so an
  // immediate change to the same file must wait instead of answering 409 `space_busy`.
  const seed = await left.write("/a.md", "base")
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [seed.entry.id])
  const write = trackSettled(left.put("/a.md", "after the worker"))
  await waitForLeftBackingOff()
  expect(write.settled()).toBe(false)
  // The request holds nothing while backing off: the side holding the entry row can still take the Space row, which the
  // worker's publish trigger needs.
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
  await holder.exec("COMMIT")
  const response = await write.promise
  expect(response.status, await response.clone().text()).toBe(200)
  expect(await response.json()).toMatchObject({ previous_version_id: seed.version_id, version_created: true })
  expect((await poller.query("SELECT 1 FROM versions WHERE entry_id = $1", [seed.entry.id])).rows).toHaveLength(2)
})

test("update and delete wait the same way: each succeeds after the worker commits", async () => {
  const seed = await left.write("/a.md", "base text")
  for (const act of [
    () => left.patch("/a.md", [{ old_text: "base", new_text: "edited" }]),
    () => left.remove("/a.md"),
  ]) {
    await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
    await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [seed.entry.id])
    const request = trackSettled(act())
    await waitForLeftBackingOff()
    await holder.exec("COMMIT")
    expect((await request.promise).status).toBe(200)
  }
})

test("a worker keeps holding the entry row: after a short wait the response is 409 space_busy instead of waiting forever", async () => {
  const seed = await left.write("/a.md", "base")
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [seed.entry.id])
  const started = performance.now()
  const response = await left.put("/a.md", "blocked")
  const waited = performance.now() - started
  await holder.exec("ROLLBACK")
  expect(response.status).toBe(409)
  expect(response.headers.get("retry-after")).toBe("1")
  expect(await errorOf(response)).toMatchObject({ code: "space_busy" })
  // It waited, but only for the patience period (600 ms), far less than the 2 seconds of the Space lock.
  expect(waited).toBeGreaterThan(550)
  // Giving up leaves nothing behind: the transaction holding the Space rolled back, and the next write works.
  expect((await left.put("/b.md", "next")).status).toBe(201)
})

test("the entry to lock does not exist: no wait, still 404", async () => {
  const started = performance.now()
  const response = await first.appWithEnv(FILE_ENV).request(`/v2/entries/ent_does_not_exist/versions/ver_x/message`, {
    method: "PATCH", headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" }, body: JSON.stringify({ message: "x" }),
  })
  expect(response.status).toBe(404)
  expect(performance.now() - started).toBeLessThan(350)
})
