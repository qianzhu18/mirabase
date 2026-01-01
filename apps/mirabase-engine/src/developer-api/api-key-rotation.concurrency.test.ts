import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "../db/db.js"
import { revokeApiKey, rotateApiKey } from "../cloud-api/api-key-service.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"

// Rotation revokes the old key and issues a new one under a lock on the old key's row, the same lock revocation takes.
// Space and member writes re-check under that lock. Interleavings are fixed with a third connection, not timing.

const SPACE = "col-default-alice"
const ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "rotation-ops-key" } as const
const ADMIN: AuthContext = {
  principal_id: PrincipalIdSchema.parse("principal-alice"),
  tenant_id: TenantIdSchema.parse("tenant-acme"),
  roles: ["tenant_admin"],
  entitlements: [],
  capabilities: ["knowledge:read"],
}

/** The identity of a request made with this key. */
function keyActor(keyId: string): AuthContext {
  return { ...ADMIN, api_key: { key_id: keyId } }
}

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let locker: Db
let poller: Db
let key: SeededApiKey

beforeEach(async () => {
  schema = await openSharedSchema()
  first = await createApiKeyFixture({ dataDir: schema.dataDir })
  second = await createApiKeyFixture({ dataDir: schema.dataDir, provision: false })
  locker = await schema.openUnscoped()
  poller = await schema.open()
  await first.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  key = await first.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
})

afterEach(async () => {
  await second.close()
  await first.close()
  await schema.dispose()
})

test("rotation waits while a write transaction holds the key's shared lock, and only then does the old key become invalid", async () => {
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("SELECT 1 FROM api_keys WHERE id = $1 FOR SHARE", [key.id])

  const pid = await backendPidOf(first.engine.db)
  const rotating = trackSettled(rotateApiKey(first.engine, ADMIN, key.id, undefined))
  await waitUntil("轮换停在 api_keys 行锁上", async () => (await lockWaitingPids(poller, [pid])).length === 1)
  expect(rotating.settled()).toBe(false)
  // Uses the other Db: the connection of `first` is held by this rotation, and a query on the same Db would queue
  // behind it.
  const unchanged = await second.admin.query<{ readonly revoked_at: unknown }>("SELECT revoked_at FROM api_keys WHERE id = $1", [key.id])
  expect(unchanged.rows).toEqual([{ revoked_at: null }])

  await locker.exec("COMMIT")
  expect((await rotating.promise).token).toEqual(expect.any(String))
  const revoked = await first.admin.query("SELECT 1 FROM api_keys WHERE id = $1 AND revoked_at IS NOT NULL", [key.id])
  expect(revoked.rows).toHaveLength(1)
})

test("two rotations of the same key: only one gets a new key, the other gets 409, and the key does not fork into two", async () => {
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("SELECT 1 FROM api_keys WHERE id = $1 FOR SHARE", [key.id])

  const pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
  const racing = [
    trackSettled(rotateApiKey(first.engine, ADMIN, key.id, undefined)),
    trackSettled(rotateApiKey(second.engine, ADMIN, key.id, undefined)),
  ]
  await waitUntil("两个轮换都停在 api_keys 行锁上", async () => (await lockWaitingPids(poller, pids)).length === 2)

  await locker.exec("COMMIT")
  const settled = await Promise.allSettled(racing.map((rotation) => rotation.promise))
  const fulfilled = settled.filter((result) => result.status === "fulfilled")
  const rejected = settled.filter((result) => result.status === "rejected")
  expect(fulfilled).toHaveLength(1)
  expect(rejected).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: "api_key_not_live", status: 409 }) })])

  const live = await first.admin.query(
    "SELECT id FROM api_keys WHERE principal_id = 'principal-alice' AND revoked_at IS NULL")
  expect(live.rows).toHaveLength(1)
})

test("a key revoking itself twice concurrently: one succeeds, the other gets 401, without a deadlock", async () => {
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("SELECT 1 FROM api_keys WHERE id = $1 FOR SHARE", [key.id])

  const pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
  const racing = [
    trackSettled(revokeApiKey(first.engine, keyActor(key.id), key.id)),
    trackSettled(revokeApiKey(second.engine, keyActor(key.id), key.id)),
  ]
  await waitUntil("两边都停在 api_keys 行锁上", async () => (await lockWaitingPids(poller, pids)).length === 2)

  await locker.exec("COMMIT")
  const settled = await Promise.allSettled(racing.map((command) => command.promise))
  expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(settled.filter((result) => result.status === "rejected"))
    .toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 401 }) })])
})

test("a key revoking itself while rotating another key: the lock upgrade on the same row does not deadlock and the loser gets 401", async () => {
  const other = await first.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("SELECT 1 FROM api_keys WHERE id = $1 FOR SHARE", [key.id])

  const pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
  const racing = [
    trackSettled(rotateApiKey(first.engine, keyActor(key.id), other.id, undefined)),
    trackSettled(revokeApiKey(second.engine, keyActor(key.id), key.id)),
  ]
  await waitUntil("两边都停在 api_keys 行锁上", async () => (await lockWaitingPids(poller, pids)).length === 2)

  await locker.exec("COMMIT")
  const settled = await Promise.allSettled(racing.map((command) => command.promise))
  expect(settled.filter((result) => result.status === "fulfilled").length).toBeGreaterThanOrEqual(1)
  for (const result of settled.filter((item) => item.status === "rejected")) {
    expect(result).toEqual(expect.objectContaining({ reason: expect.objectContaining({ status: 401 }) }))
  }
  const revoked = await first.admin.query("SELECT 1 FROM api_keys WHERE id = $1 AND revoked_at IS NOT NULL", [key.id])
  expect(revoked.rows).toHaveLength(1)
})

test("two keys rotating each other: locks are taken in id order, so no cycle forms", async () => {
  const other = await first.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("SELECT 1 FROM api_keys WHERE id = ANY($1::text[]) ORDER BY id FOR SHARE", [[key.id, other.id]])

  const pids = [await backendPidOf(first.engine.db), await backendPidOf(second.engine.db)]
  const racing = [
    trackSettled(rotateApiKey(first.engine, keyActor(key.id), other.id, undefined)),
    trackSettled(rotateApiKey(second.engine, keyActor(other.id), key.id, undefined)),
  ]
  await waitUntil("两个轮换都停在 api_keys 行锁上", async () => (await lockWaitingPids(poller, pids)).length === 2)

  await locker.exec("COMMIT")
  const settled = await Promise.allSettled(racing.map((rotation) => rotation.promise))
  expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  expect(settled.filter((result) => result.status === "rejected"))
    .toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 401 }) })])
})

test.each([
  ["改名", "PATCH", `/v2/spaces/${SPACE}`, { name: "吊销之后" }],
  ["改成员", "PUT", `/v2/spaces/${SPACE}/members/principal-carol`, { role: "viewer" }],
])("revocation takes the row lock first: %s waits, re-checks after the commit, gets 401 and writes nothing", async (_label, method, path, body) => {
  const wide = await first.seedKey({ principalId: "principal-alice" })
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [wide.id])

  // The verifier's read is not blocked by the uncommitted UPDATE, so the request passes authentication and waits on the
  // write transaction's FOR SHARE.
  const pid = await backendPidOf(first.engine.db)
  const app = first.appWithEnv(ENV)
  const tracked = trackSettled(Promise.resolve(app.request(path, {
    method, headers: keyHeaders(wide.token), body: JSON.stringify(body),
  })))
  await waitUntil("写事务停在 api_keys 行锁上", async () => (await lockWaitingPids(poller, [pid])).length === 1)
  expect(tracked.settled()).toBe(false)

  await locker.exec("COMMIT")
  expect((await tracked.promise).status).toBe(401)
  const space = await first.admin.query("SELECT name FROM collections WHERE id = $1", [SPACE])
  expect(space.rows).toEqual([{ name: "My Knowledge" }])
  expect((await first.admin.query("SELECT 1 FROM space_acl WHERE space_id = $1 AND principal_id = 'principal-carol'", [SPACE])).rows).toEqual([])
})
