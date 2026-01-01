import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The write root is read after the Space lock, so the first write after a root change is judged by the new root. A
// third connection holds the Space lock and pins the write on `lockWriteSpaces`; `pg_stat_activity` confirms it is
// blocked, then the same lock-holding transaction changes the root and commits. No sleeping.

const MEMBERS = `/v2/spaces/${TREE_SPACE}/members`
const OPERATIONS = `/v2/spaces/${TREE_SPACE}/tree/operations`

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let carol: SeededApiKey
let owner: FileClient
let scoped: FileClient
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
  scoped = fileClient(first.appWithEnv(FILE_ENV), () => carol.token)
  await owner.write("/team/a.md", "inside")
  await owner.write("/outside.md", "outside")
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

async function holdSpaceLock(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM collections WHERE tenant = $1 AND id = $2 FOR UPDATE", [TREE_TENANT, TREE_SPACE])
}

async function waitFor(fixtures: readonly ApiKeyFixture[], label: string): Promise<void> {
  const pids = await Promise.all(fixtures.map((fixture) => backendPidOf(fixture.engine.db)))
  await waitUntil(label, async () => (await lockWaitingPids(poller, pids)).length === pids.length)
}

/**
 * The lock-holding connection changes the root itself. The member API also takes this lock before changing it, so this
 * is the member API committing first.
 */
async function setRootWhileHolding(path: string | null): Promise<void> {
  await holder.query(
    `UPDATE space_acl SET write_root_node_id = (
       SELECT id FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND parent_id IS NULL AND name_key = $3)
      WHERE tenant = $1 AND space_id = $2 AND principal_id = 'principal-carol'`,
    [TREE_TENANT, TREE_SPACE, path],
  )
}

test("write root narrowed while a write waits on the Space lock: after release it is judged by the new root and returns 403 outside_write_root", async () => {
  await holdSpaceLock()
  const write = trackSettled(scoped.put("/outside.md", "changed while waiting"))
  await waitFor([first], "写入停在 Space 行锁上")
  await setRootWhileHolding("team")
  await holder.exec("COMMIT")
  const response = await write.promise
  expect(response.status, await response.clone().text()).toBe(403)
  expect(await errorOf(response)).toMatchObject({ code: "outside_write_root" })
  expect(await (await owner.get("/outside.md")).text()).toBe("outside")
})

test("write root cleared while a write waits on the Space lock: after release the write succeeds", async () => {
  await first.admin.query(
    `UPDATE space_acl SET write_root_node_id = (SELECT id FROM path_nodes WHERE tenant = $1 AND name_key = 'team')
      WHERE tenant = $1 AND space_id = $2 AND principal_id = 'principal-carol'`,
    [TREE_TENANT, TREE_SPACE],
  )
  expect((await scoped.put("/outside.md", "refused")).status).toBe(403)
  await holdSpaceLock()
  const write = trackSettled(scoped.put("/outside.md", "allowed after the change"))
  await waitFor([first], "写入停在 Space 行锁上")
  await setRootWhileHolding(null)
  await holder.exec("COMMIT")
  expect((await write.promise).status).toBe(200)
})

test("setting a root and deleting the same directory concurrently: either the root is set and the delete returns 409, or the delete wins and the root returns 404; the foreign key is never the last line of defense", async () => {
  await holdSpaceLock()
  const set = trackSettled(Promise.resolve(first.appWithEnv(FILE_ENV).request(`${MEMBERS}/principal-carol`, {
    method: "PUT", headers: keyHeaders(admin.token), body: JSON.stringify({ role: "editor", write_root: "/team" }),
  })))
  const remove = trackSettled(Promise.resolve(second.appWithEnv(FILE_ENV).request(OPERATIONS, {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ operations: [{ op: "delete", path: "/team", recursive: true }] }),
  })))
  await waitFor([first, second], "两个请求都停在 Space 行锁上")
  await holder.exec("COMMIT")
  const [setResponse, removeResponse] = await Promise.all([set.promise, remove.promise])
  const outcome = [setResponse.status, removeResponse.status]
  expect([[200, 409], [404, 200]]).toContainEqual(outcome)
  const root = await poller.query<{ readonly root: string | null }>(
    "SELECT write_root_node_id AS root FROM space_acl WHERE tenant = $1 AND space_id = $2 AND principal_id = 'principal-carol'",
    [TREE_TENANT, TREE_SPACE],
  )
  const team = await poller.query("SELECT 1 FROM path_nodes WHERE tenant = $1 AND name_key = 'team'", [TREE_TENANT])
  if (outcome[0] === 200) {
    expect(await errorOf(removeResponse)).toMatchObject({ code: "directory_is_write_root" })
    expect(root.rows[0]?.root).not.toBeNull()
    expect(team.rows).toHaveLength(1)
  } else {
    expect(await errorOf(setResponse)).toMatchObject({ code: "not_found", field: "write_root" })
    expect(root.rows[0]?.root).toBeNull()
    expect(team.rows).toEqual([])
  }
})
