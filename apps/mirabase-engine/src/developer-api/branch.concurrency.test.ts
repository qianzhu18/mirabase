import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { branchClient, bytesOf, type BranchClient } from "./branch-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Two engines on the same data. Branch writes and merges take the Space write lock first; interleavings are confirmed
// with `pg_stat_activity`, not sleeps.

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db
let leftFiles: FileClient
let left: BranchClient
let right: BranchClient
let rightFiles: FileClient
let pids: readonly number[]

beforeEach(async () => {
  schema = await openSharedSchema()
  first = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
  admin = await first.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
  const leftApp = first.appWithEnv(FILE_ENV)
  const rightApp = second.appWithEnv(FILE_ENV)
  leftFiles = fileClient(leftApp, () => admin.token)
  rightFiles = fileClient(rightApp, () => admin.token)
  left = branchClient(() => leftApp, () => admin.token)
  right = branchClient(() => rightApp, () => admin.token)
  pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

/** Releases only after both sides are confirmed waiting on the Space row lock. */
async function racing<A, B>(a: () => Promise<A>, b: () => Promise<B>): Promise<readonly [A, B]> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
  const left = trackSettled(a())
  const right = trackSettled(b())
  await waitUntil("两个请求都停在 Space 行锁上", async () => (await lockWaitingPids(poller, pids)).length === pids.length)
  await holder.exec("COMMIT")
  return [await left.promise, await right.promise]
}

test("two merges of one branch with different idempotency keys at once: one succeeds, the other gets 409, and the main line gains one version", async () => {
  await leftFiles.write("/a.md", "base")
  const branch = await left.create("race")
  await left.write(branch.id, "/a.md", "branch")
  const before = (await first.admin.query("SELECT 1 FROM versions")).rows.length

  const results = await racing(() => left.merge(branch.id, { message: "one" }), () => right.merge(branch.id, { message: "two" }))
  expect(results.map((response) => response.status).sort()).toEqual([200, 409])
  expect((await first.admin.query("SELECT 1 FROM versions")).rows).toHaveLength(before + 1)
  expect((await bytesOf(await leftFiles.get("/a.md"))).toString()).toBe("branch")
})

test("a main line write racing a merge: whichever takes the lock first, the merge never overwrites a main line version it has not seen", async () => {
  await leftFiles.write("/a.md", "base")
  const branch = await left.create("main-race")
  await left.write(branch.id, "/a.md", "branch")
  const [merge, put] = await racing(() => left.merge(branch.id, { message: "m" }), () => rightFiles.put("/a.md", "main"))
  expect(put.status).toBe(200)
  // Main line first: the merge sees a conflict and returns 409. Merge first: `PUT` is last write wins and lands on top
  // of the merge. Either way the main line ends as main.
  expect([200, 409]).toContain(merge.status)
  expect((await bytesOf(await leftFiles.get("/a.md"))).toString()).toBe("main")
  const versions = (await first.admin.query("SELECT 1 FROM versions")).rows.length
  expect(versions).toBe(merge.status === 200 ? 3 : 2)
})

test("concurrent branch writes to one path land serially: a read sees the complete bytes of one of them and storage counts only what remains", async () => {
  const branch = await left.create("writes")
  const [one, two] = await racing(() => left.put(branch.id, "/a.md", "aaaa"), () => right.put(branch.id, "/a.md", "bbbbbb"))
  expect([one.status, two.status].sort()).toEqual([200, 201])
  const final = (await bytesOf(await left.read(branch.id, "/a.md"))).toString()
  expect(["aaaa", "bbbbbb"]).toContain(final)
  const used = await first.admin.query<{ used: string }>("SELECT used::text AS used FROM api_usage_counters WHERE metric = 'storage_bytes'")
  expect(Number(used.rows[0]?.used)).toBe(final.length)
})
