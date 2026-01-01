import { createHash } from "node:crypto"

import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { spaceWriteTransaction } from "../cloud-api/space-write-transaction.js"
import { withEngineTenant } from "../engine.js"
import { preparePurge } from "../lifecycle/purge-candidates.js"
import { completeRelationalPurge } from "../lifecycle/purge-relational.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type FileWriteBody } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Two engines on the same data. Interleavings are confirmed with `pg_stat_activity`: a request is released only once it
// is really waiting on the Space row lock.

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let objectStore: MemoryObjectStore
let admin: SeededApiKey
let holder: Db
let poller: Db
let left: FileClient
let right: FileClient
let leftPid: number
let rightPid: number

beforeEach(async () => {
  schema = await openSharedSchema()
  objectStore = createMemoryObjectStore()
  first = await createApiKeyFixture({ objectStore, engineEnv: FILE_ENV, dataDir: schema.dataDir })
  second = await createApiKeyFixture({ objectStore, engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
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

function post(fixture: ApiKeyFixture, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(fixture.appWithEnv(FILE_ENV).request(path, {
    method: "POST", headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function holdSpaceLock(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
}

async function waitFor(pids: readonly number[]): Promise<void> {
  await waitUntil("请求停在 Space 行锁上", async () => (await lockWaitingPids(poller, pids)).length === pids.length)
}

async function storedBytes(): Promise<number> {
  const row = (await poller.query<{ used: number }>("SELECT COALESCE(sum(used), 0)::bigint AS used FROM api_usage_counters WHERE metric = 'storage_bytes'")).rows[0]
  return Number(row?.used ?? 0)
}

test("two purges at once get the same job, storage is returned once and one audit row is written", async () => {
  const kept = await left.write("/kept.md", "12345")
  const target = await left.write("/a.md", "abc")
  await holdSpaceLock()
  const a = trackSettled(post(first, `/v2/entries/${target.entry.id}/purge`))
  await waitFor([leftPid])
  const b = trackSettled(post(second, `/v2/entries/${target.entry.id}/purge`))
  await waitFor([leftPid, rightPid])
  await holder.exec("COMMIT")
  const responses = await Promise.all([a.promise, b.promise])
  expect(responses.map((response) => response.status)).toEqual([202, 202])
  const [one, two] = await Promise.all(responses.map((response) => response.json() as Promise<{ job_id: string }>))
  expect(one?.job_id).toBe(two?.job_id)
  expect(await storedBytes()).toBe(5)
  expect((await poller.query("SELECT 1 FROM access_events WHERE action = 'entry.purge'")).rows).toHaveLength(1)
  expect(kept.entry.file?.path).toBe("/kept.md")
})

test("rollback interleaved with PUT: the version chain stays linear and the later write has the earlier as its predecessor", async () => {
  const base = await left.write("/a.md", "base")
  const second_ = await left.write("/a.md", "second")
  await holdSpaceLock()
  const revert = trackSettled(post(first, `/v2/entries/${base.entry.id}/revert`, { version_id: base.version_id }))
  await waitFor([leftPid])
  const put = trackSettled(right.put("/a.md", "third"))
  await waitFor([leftPid, rightPid])
  await holder.exec("COMMIT")
  const [reverted, written] = await Promise.all([revert.promise, put.promise])
  expect(reverted?.status).toBe(200)
  expect(written?.status).toBe(200)
  const versions = await poller.query<{ id: string; parent_version_ids: readonly string[] }>(
    "SELECT id, parent_version_ids FROM versions WHERE entry_id = $1", [base.entry.id],
  )
  expect(versions.rows).toHaveLength(4)
  const parents = versions.rows.flatMap((row) => row.parent_version_ids)
  expect(new Set(parents).size).toBe(3)
  expect(parents).toContain(second_.version_id)
})

test("restore by id racing a new file for one path: the path ends with one file and the loser leaves no trace", async () => {
  const old = await left.write("/a.md", "old")
  await left.remove("/a.md")
  await holdSpaceLock()
  const restore = trackSettled(post(first, `/v2/entries/${old.entry.id}/restore`))
  await waitFor([leftPid])
  const put = trackSettled(right.put("/a.md", "new"))
  await waitFor([leftPid, rightPid])
  await holder.exec("COMMIT")
  const [restored, written] = await Promise.all([restore.promise, put.promise])
  const statuses = [restored?.status, written?.status]
  const nodes = await poller.query<{ entry_id: string }>("SELECT entry_id FROM path_nodes WHERE kind = 'file'")
  expect(nodes.rows).toHaveLength(1)
  const live = await poller.query("SELECT 1 FROM entries WHERE id = $1 AND deleted = FALSE", [old.entry.id])
  // If restore wins the path it is 200 and the PUT becomes its new version; if the PUT wins, restore is 409 and the old
  // file stays in trash.
  expect(statuses).toEqual(live.rows.length === 1 ? [200, 200] : [409, 201])
  if (live.rows.length === 1) expect(nodes.rows[0]?.entry_id).toBe(old.entry.id)
})

test("one upload completed twice at once: both get the same version, there is one version and it counts once", async () => {
  const size = MULTIPART_THRESHOLD_BYTES + 10
  const bytes = Buffer.alloc(size, 3)
  const created = await post(first, `/v2/spaces/${TREE_SPACE}/uploads`, {
    path: "/big.bin", size, media_type: "application/pdf", checksum_sha256: createHash("sha256").update(bytes).digest("base64"),
  })
  const upload = await created.json() as { readonly id: string; readonly part_size: number }
  const session = (await poller.query<{ multipart_upload_id: string }>("SELECT multipart_upload_id FROM upload_ledger WHERE id = $1", [upload.id])).rows[0]
  const parts = []
  for (let index = 0; index * upload.part_size < size; index += 1) {
    const slice = bytes.subarray(index * upload.part_size, (index + 1) * upload.part_size)
    const { eTag } = await objectStore.putMultipartPart({ multipartUploadId: session?.multipart_upload_id ?? "", partNumber: index + 1, bytes: slice })
    parts.push({ part_number: index + 1, etag: eTag })
  }
  await holdSpaceLock()
  const a = trackSettled(post(first, `/v2/uploads/${upload.id}/complete`, { parts }))
  await waitFor([leftPid])
  const b = trackSettled(post(second, `/v2/uploads/${upload.id}/complete`, { parts }))
  await waitFor([leftPid, rightPid])
  await holder.exec("COMMIT")
  const responses = await Promise.all([a.promise, b.promise])
  expect(responses.map((response) => response.status)).toEqual([200, 200])
  const bodies = await Promise.all(responses.map((response) => response.json() as Promise<FileWriteBody>))
  expect(bodies[0]?.version_id).toBe(bodies[1]?.version_id)
  expect((await poller.query("SELECT 1 FROM versions")).rows).toHaveLength(1)
  expect(await storedBytes()).toBe(size)
})

test("purge does not hold the path node while waiting for the Space: /v2 writes lock the Space before the node, so no cycle forms", async () => {
  // An unprocessed file has no chunks or vectors, whose deletion would otherwise lock the Space first.
  const target = await left.write("/d/a.md", "abc")
  expect((await post(first, `/v2/entries/${target.entry.id}/purge`)).status).toBe(202)
  const scoped = withEngineTenant(first.engine, TREE_TENANT)
  const identity = await preparePurge(scoped, TREE_TENANT, target.entry.id)
  await holdSpaceLock()
  const purge = trackSettled(completeRelationalPurge(scoped, identity))
  await waitFor([leftPid])
  // This acts as a tree/operations move of the parent directory: it holds the Space and then touches the node. If this
  // statement blocked, it would be a deadlock.
  const moved = await holder.query("UPDATE path_nodes SET updated_at = now() WHERE entry_id = $1 RETURNING id", [target.entry.id])
  expect(moved.rows).toHaveLength(1)
  await holder.exec("COMMIT")
  await purge.promise
  expect((await poller.query("SELECT 1 FROM path_nodes WHERE entry_id = $1", [target.entry.id])).rows).toEqual([])
})

test("a deadlock victim gets space_busy, not 500", async () => {
  await expect(spaceWriteTransaction(first.engine, async () => {
    throw Object.assign(new Error("deadlock detected"), { code: "40P01" })
  })).rejects.toMatchObject({ code: "space_busy", status: 409, retryable: true })
})

async function expectSpaceBusy(response: Response): Promise<void> {
  expect(response.status, await response.clone().text()).toBe(409)
  expect(response.headers.get("retry-after")).toBe("1")
  expect(await errorOf(response)).toMatchObject({ code: "space_busy", retryable: true, remediation: { action: "wait_and_retry" } })
}

function send(method: string, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(first.appWithEnv(FILE_ENV).request(path, { method, headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
}

test("the Space lock is unavailable: creating an upload, re-signing parts and changing members answer space_busy after 2 seconds without holding the connection", async () => {
  const size = MULTIPART_THRESHOLD_BYTES + 10
  const body = (path: string) => ({ path, size, media_type: "application/pdf", checksum_sha256: `${"A".repeat(43)}=` })
  const uploads = `/v2/spaces/${TREE_SPACE}/uploads`
  const created = await post(first, uploads, body("/open.bin"))
  const upload = await created.json() as { readonly id: string }
  await holdSpaceLock()
  await expectSpaceBusy(await post(first, uploads, body("/blocked.bin")))
  await expectSpaceBusy(await post(first, `/v2/uploads/${upload.id}/parts`, { part_numbers: [1] }))
  await expectSpaceBusy(await send("PATCH", `/v2/spaces/${TREE_SPACE}`, { name: "改名" }))
  await expectSpaceBusy(await send("PUT", `/v2/spaces/${TREE_SPACE}/members/principal-bob`, { role: "viewer" }))
  await holder.exec("COMMIT")
})

test("metadata change, version note change, rollback and delete by id meeting a worker that holds the entry: each succeeds after the worker commits", async () => {
  const first_ = await left.write("/a.md", "one")
  const write = await left.write("/a.md", "two")
  const backingOff = (): Promise<void> => waitUntil("请求撞过条目行锁、退回去了", async () => (await poller.query<{ readonly backing_off: boolean }>(
    "SELECT (state = 'idle' AND query ILIKE 'ROLLBACK%') AS backing_off FROM pg_stat_activity WHERE pid = $1", [leftPid])).rows[0]?.backing_off === true)
  for (const act of [
    () => send("PATCH", `/v2/entries/${write.entry.id}`, { metadata_patch: { stage: "draft" } }),
    () => send("PATCH", `/v2/entries/${write.entry.id}/versions/${write.version_id}/message`, { message: "说明" }),
    () => send("POST", `/v2/entries/${write.entry.id}/revert`, { version_id: first_.version_id }),
    () => first.appWithEnv(FILE_ENV).request(`/v2/entries/${write.entry.id}`, { method: "DELETE", headers: keyHeaders(admin.token) }),
  ]) {
    await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
    await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [write.entry.id])
    const request = trackSettled(Promise.resolve(act()))
    await backingOff()
    expect(request.settled()).toBe(false)
    await holder.exec("COMMIT")
    const response = await request.promise
    expect(response.status, await response.clone().text()).toBe(200)
  }
})

test("recording last use does not block authentication: when another transaction holds the key row it is skipped and the request passes", async () => {
  // Write transactions read the key back with `FOR SHARE`; recording the time needs `FOR NO KEY UPDATE`, and waiting
  // for it would stall authentication.
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM api_keys WHERE id = $1 FOR SHARE", [admin.id])
  const started = performance.now()
  const response = await first.appWithEnv(FILE_ENV).request("/v2/whoami", { headers: keyHeaders(admin.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  expect(performance.now() - started).toBeLessThan(1_500)
  await holder.exec("COMMIT")
  expect((await poller.query("SELECT last_used_at FROM api_keys WHERE id = $1", [admin.id])).rows).toEqual([{ last_used_at: null }])
  // Once released, the next request records it.
  expect((await first.appWithEnv(FILE_ENV).request("/v2/whoami", { headers: keyHeaders(admin.token) })).status).toBe(200)
  expect((await poller.query<{ readonly used: boolean }>("SELECT last_used_at IS NOT NULL AS used FROM api_keys WHERE id = $1", [admin.id])).rows).toEqual([{ used: true }])
})

test("a version note change meeting a worker that is committing the entry: space_busy, the same response as PUT", async () => {
  const write = await left.write("/a.md", "abc")
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [write.entry.id])
  await expectSpaceBusy(await send("PATCH", `/v2/entries/${write.entry.id}/versions/${write.version_id}/message`, { message: "说明" }))
  await holder.exec("COMMIT")
  expect((await send("PATCH", `/v2/entries/${write.entry.id}/versions/${write.version_id}/message`, { message: "说明" })).status).toBe(200)
})
