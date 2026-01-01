import { createHash } from "node:crypto"

import { afterEach, beforeEach, expect, test } from "vitest"

import { TenantIdSchema } from "../access/auth/model.js"
import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { sweepExpiredBranches } from "../lifecycle/branch-retention.js"
import { createMirabaseTenantLifecyclePort, processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { BRANCHES, branchClient, bytesOf, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Opaque branch objects: the bytes of Git bundles and overlays. Objects live in an in-memory bucket, and the tests
// check whether the bytes themselves still exist.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let branches: BranchClient
let store: MemoryObjectStore

beforeEach(async () => {
  store = createMemoryObjectStore()
  fixture = await createApiKeyFixture({
    objectStore: store, captureOriginStore: "object", engineEnv: FILE_ENV,
    searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  files = fileClient(app, () => admin.token)
  branches = branchClient(() => app, () => admin.token)
})

afterEach(async () => { await fixture.close() })

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const url = (branchId: string, name: string): string => `${BRANCHES}/${branchId}/objects/${name}`

function put(branchId: string, name: string, body: Uint8Array, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(url(branchId, name), {
    method: "PUT", headers: keyHeaders(token, { "content-type": "application/octet-stream" }), body: Uint8Array.from(body),
  }))
}

function head(branchId: string, name: string, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(url(branchId, name), { method: "HEAD", headers: keyHeaders(token) }))
}

async function usage(): Promise<number> {
  const rows = await fixture.admin.query<{ used: string }>("SELECT used::text AS used FROM api_usage_counters WHERE metric = 'storage_bytes'")
  return Number(rows.rows[0]?.used ?? 0)
}

async function locationOf(branchId: string, name: string): Promise<string> {
  const row = (await fixture.admin.query<{ object_ref: string }>("SELECT object_ref FROM branch_objects WHERE branch_id = $1 AND sha256 = $2", [branchId, name])).rows[0]
  if (row === undefined) throw new Error("no object row")
  return row.object_ref
}

async function inBucket(objectRef: string): Promise<boolean> {
  try {
    await store.readObject({ tenantId: TenantIdSchema.parse(TREE_TENANT), objectRef })
    return true
  } catch {
    return false
  }
}

const BYTES = Buffer.from([0, 1, 2, 0xff, 0xfe, 0x0d, 0x0a])
const NAME = sha(BYTES)

test("a write is 201, repeats are harmless, HEAD tests existence, GET returns the exact bytes, Range works; storage_bytes counts it once", async () => {
  const branch = await branches.create("objects")
  const missing = await head(branch.id, NAME)
  expect(missing.status).toBe(404)

  const created = await put(branch.id, NAME, BYTES)
  expect(created.status, await created.clone().text()).toBe(201)
  expect(await created.json()).toEqual({ branch_id: branch.id, sha256: NAME, size: BYTES.byteLength, created: true })
  const again = await put(branch.id, NAME, BYTES)
  expect(again.status).toBe(200)
  expect(await again.json()).toMatchObject({ created: false })
  expect(await usage()).toBe(BYTES.byteLength)

  const found = await head(branch.id, NAME)
  expect(found.status).toBe(200)
  expect(found.headers.get("content-length")).toBe(String(BYTES.byteLength))
  const read = await branches.get(url(branch.id, NAME))
  expect(read.headers.get("content-length")).toBe(String(BYTES.byteLength))
  expect(await bytesOf(read)).toEqual(BYTES)
  const part = await Promise.resolve(app.request(url(branch.id, NAME), { headers: keyHeaders(admin.token, { range: "bytes=1-2" }) }))
  expect(part.status).toBe(206)
  expect(await bytesOf(part)).toEqual(BYTES.subarray(1, 3))
  expect(await errorOf(await branches.get(url(branch.id, "a".repeat(64))))).toMatchObject({ code: "object_not_found" })
})

test("a name that does not match the content is 422 checksum_mismatch, a name that is not a sha256 is 422, over 16 MiB is 413, and none store bytes", async () => {
  const branch = await branches.create("bad")
  const mismatch = await put(branch.id, "a".repeat(64), BYTES)
  expect(mismatch.status).toBe(422)
  expect(await errorOf(mismatch)).toMatchObject({ code: "checksum_mismatch", remediation: { action: "fix_request" } })
  expect((await put(branch.id, "NOT-A-SHA", BYTES)).status).toBe(422)
  expect((await put(branch.id, NAME.toUpperCase(), BYTES)).status).toBe(422)
  const huge = Buffer.alloc(16 * 1024 * 1024 + 1)
  expect((await put(branch.id, sha(huge), huge)).status).toBe(413)
  expect((await fixture.admin.query("SELECT 1 FROM branch_objects")).rows).toEqual([])
  expect(await usage()).toBe(0)
})

test("objects stay out of tree, changes, merges and the index; a write extends the expiry", async () => {
  const branch = await branches.create("opaque")
  await fixture.admin.query("UPDATE branches SET expires_at = now() + interval '1 day' WHERE id = $1", [branch.id])
  const { changes_cursor: cursor } = await branches.tree(branch.id)
  expect((await put(branch.id, NAME, BYTES)).status).toBe(201)
  expect((await branches.tree(branch.id)).data).toEqual([])
  const days = (await fixture.admin.query<{ days: number }>("SELECT extract(day FROM expires_at - now())::int AS days FROM branches WHERE id = $1", [branch.id])).rows[0]?.days
  expect(days).toBeGreaterThanOrEqual(29)
  const feed = await (await branches.get(`/v2/spaces/${TREE_SPACE}/changes?branch=${branch.id}&cursor=${cursor}`)).json() as { data: readonly Json[] }
  expect(feed.data).toEqual([])

  const merged = await branches.merge(branch.id, { message: "空合并" })
  expect(merged.status, await merged.clone().text()).toBe(200)
  await processUntilIdle(fixture.engine)
  expect(await merged.json()).toMatchObject({ merged: [], skipped: [] })
  expect((await fixture.admin.query("SELECT 1 FROM entries")).rows).toEqual([])
  expect((await fixture.admin.query("SELECT 1 FROM jobs")).rows).toEqual([])
})

test("a closed branch rejects writes with 409 and still reads; reclaim returns bytes and quota; a child opened before reclaim keeps the objects", async () => {
  const parent = await branches.create("parent")
  expect((await put(parent.id, NAME, BYTES)).status).toBe(201)
  const checkpoint = await branches.checkpoint(parent.id, "c", { git: { bundles: [{ objects: [NAME] }] } })
  const child = await branches.create("child", { checkpoint_id: checkpoint.id })
  await app.request(`${BRANCHES}/${parent.id}`, { method: "DELETE", headers: keyHeaders(admin.token) })

  const other = Buffer.from("other")
  expect(await errorOf(await put(parent.id, sha(other), other))).toMatchObject({ code: "branch_not_active" })
  expect((await head(parent.id, NAME)).status).toBe(200)
  const ref = await locationOf(parent.id, NAME)

  await fixture.admin.query("UPDATE branches SET closed_at = now() - interval '8 days' WHERE id = $1", [parent.id])
  await sweepExpiredBranches(fixture.engine)
  expect((await branches.get(url(parent.id, NAME))).status).toBe(404)
  // The child branch carries the object and the bytes still exist; they are deleted only after the child is reclaimed
  // too.
  expect(await bytesOf(await branches.get(url(child.id, NAME)))).toEqual(BYTES)
  await app.request(`${BRANCHES}/${child.id}`, { method: "DELETE", headers: keyHeaders(admin.token) })
  await fixture.admin.query("UPDATE branches SET closed_at = now() - interval '8 days' WHERE id = $1", [child.id])
  await sweepExpiredBranches(fixture.engine)
  expect(await inBucket(ref)).toBe(false)
  expect(await usage()).toBe(0)
})

test("a file and an object with the same content share bytes: overwriting the file returns no quota and deletes no bytes", async () => {
  const branch = await branches.create("shared")
  expect((await put(branch.id, NAME, BYTES)).status).toBe(201)
  await branches.write(branch.id, "/a.bin", BYTES, { "content-type": "application/octet-stream" })
  expect(await usage()).toBe(BYTES.byteLength)
  await branches.write(branch.id, "/a.bin", "other")
  await sweepExpiredBranches(fixture.engine)
  expect(await usage()).toBe(BYTES.byteLength + 5)
  expect(await bytesOf(await branches.get(url(branch.id, NAME)))).toEqual(BYTES)
})

test("purge: objects with the same bytes as the entry are deleted with it; objects with no visible link stay until branch reclaim", async () => {
  const write = await files.write("/secret.bin", BYTES, { "content-type": "application/octet-stream" })
  const branch = await branches.create("purge")
  const unrelated = Buffer.from("bundle bytes")
  expect((await put(branch.id, NAME, BYTES)).status).toBe(201)
  expect((await put(branch.id, sha(unrelated), unrelated)).status).toBe(201)
  const ref = await locationOf(branch.id, NAME)

  expect((await branches.post(`/v2/entries/${write.entry.id}/purge`)).status).toBe(202)
  await processUntilIdle(fixture.engine)
  expect((await head(branch.id, NAME)).status).toBe(404)
  expect(await inBucket(ref)).toBe(false)
  expect((await head(branch.id, sha(unrelated))).status).toBe(200)
})

test("tenant deletion leaves no objects", async () => {
  const branch = await branches.create("tenant")
  expect((await put(branch.id, NAME, BYTES)).status).toBe(201)
  const ref = await locationOf(branch.id, NAME)
  await createMirabaseTenantLifecyclePort(fixture.engine).deleteTenant({ tenantId: TREE_TENANT })
  await processPendingTenantDeletionCleanupForWorker(fixture.engine)
  expect(await inBucket(ref)).toBe(false)
  expect((await fixture.admin.query("SELECT 1 FROM branch_objects")).rows).toEqual([])
})

test("permissions: outside the narrowed scope is 404, and a viewer can read but not write", async () => {
  const branch = await branches.create("guarded")
  expect((await put(branch.id, NAME, BYTES)).status).toBe(201)
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-other"] })
  expect((await head(branch.id, NAME, narrowed.token)).status).toBe(404)
  expect((await branches.get(url(branch.id, NAME), narrowed.token)).status).toBe(404)
  const other = Buffer.from("x")
  expect((await put(branch.id, sha(other), other, narrowed.token)).status).toBe(404)
  await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ($1, $2, 'principal-carol', 'viewer')", [TREE_TENANT, TREE_SPACE])
  const viewer = await fixture.seedKey({ principalId: "principal-carol" })
  expect((await head(branch.id, NAME, viewer.token)).status).toBe(200)
  expect((await put(branch.id, sha(other), other, viewer.token)).status).toBe(403)
})
