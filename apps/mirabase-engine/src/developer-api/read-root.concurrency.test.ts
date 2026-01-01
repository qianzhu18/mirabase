import { afterEach, beforeEach, expect, test, vi } from "vitest"

import type { Db } from "@mirabase/database"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Read root and an in-flight `changes?wait`. Reads take no lock and the predicate is in the same statement that reads
// events, so when the root changes during a wait, events committed afterwards are judged by the new root.
// A third connection holds the Space lock: the out-of-root write blocks on `lockWriteSpaces`, `pg_stat_activity`
// confirms it, then the same lock-holding transaction changes the root and commits. The call to `enter` confirms that
// the waiter is in the hub. No sleeping.

const CHANGES = `/v2/spaces/${TREE_SPACE}/changes`

type Change = { readonly op: string; readonly entry_id: string; readonly path?: string }
type Page = { readonly data: readonly Change[]; readonly cursor: string }

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let carol: SeededApiKey
let owner: FileClient
let blocked: FileClient
let holder: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  first = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir })
  second = await createApiKeyFixture({ engineEnv: FILE_ENV, dataDir: schema.dataDir, provision: false })
  await first.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await first.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'editor')", [TREE_TENANT, TREE_SPACE])
  admin = await first.seedKey({ principalId: "principal-alice" })
  carol = await first.seedKey({ principalId: "principal-carol" })
  owner = fileClient(first.appWithEnv(FILE_ENV), () => admin.token)
  blocked = fileClient(second.appWithEnv(FILE_ENV), () => admin.token)
  await owner.write("/team/a.md", "inside")
  await owner.write("/outside.md", "outside")
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

function carolGet(path: string): Promise<Response> {
  return Promise.resolve(first.appWithEnv(FILE_ENV).request(path, { headers: keyHeaders(carol.token) }))
}

async function cursorNow(): Promise<string> {
  return (await (await carolGet(CHANGES)).json() as Page).cursor
}

/** Starts a long poll and returns once it is registered in the hub. */
async function startWaiting(cursor: string) {
  const enter = vi.spyOn(first.engine.changeFeed.waiters, "enter")
  const waiting = trackSettled(carolGet(`${CHANGES}?cursor=${encodeURIComponent(cursor)}&wait=25`))
  await waitUntil("长轮询进了 Hub", () => Promise.resolve(enter.mock.calls.length > 0))
  return waiting
}

/**
 * The out-of-root write blocks on the Space row lock. The connection holding the lock changes the read root and
 * commits, which makes the member API commit first.
 */
async function writeAfterRootChange(path: string, root: string | null): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
  const write = trackSettled(blocked.put(path, `changed ${String(Date.now())}`))
  const pid = await backendPidOf(second.engine.db)
  await waitUntil("写入停在 Space 行锁上", async () => (await lockWaitingPids(poller, [pid])).length === 1)
  await holder.query(
    `UPDATE space_acl SET read_root_node_id = (
       SELECT id FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND parent_id IS NULL AND name_key = $3)
      WHERE tenant = $1 AND space_id = $2 AND principal_id = 'principal-carol'`,
    [TREE_TENANT, TREE_SPACE, root],
  )
  await holder.exec("COMMIT")
  expect((await write.promise).status).toBe(200)
}

test("read root narrowed during a wait: later out-of-root events are withheld and the wait continues until an in-root event", async () => {
  const cursor = await cursorNow()
  const waiting = await startWaiting(cursor)
  await writeAfterRootChange("/outside.md", "team")
  const inside = await owner.write("/team/b.md", "later")
  const page = await (await waiting.promise).json() as Page
  expect(page.data.map((change) => change.entry_id)).toEqual([inside.entry.id])
})

test("read root cleared during a wait: later out-of-root events are delivered", async () => {
  await first.admin.query(
    `UPDATE space_acl SET read_root_node_id = (SELECT id FROM path_nodes WHERE tenant = $1 AND name_key = 'team')
      WHERE tenant = $1 AND space_id = $2 AND principal_id = 'principal-carol'`,
    [TREE_TENANT, TREE_SPACE],
  )
  const cursor = await cursorNow()
  const waiting = await startWaiting(cursor)
  await writeAfterRootChange("/outside.md", null)
  // A write from another process does not wake this process's hub (the test has no listener connection); this
  // in-process write wakes it and both events are read at once.
  const inside = await owner.write("/team/b.md", "later")
  const page = await (await waiting.promise).json() as Page
  const outside = (await first.admin.query<{ id: string }>(
    "SELECT entry_id AS id FROM path_nodes WHERE tenant = $1 AND name_key = 'outside.md'", [TREE_TENANT],
  )).rows[0]?.id
  expect(page.data.map((change) => change.entry_id)).toEqual([outside, inside.entry.id])
})
