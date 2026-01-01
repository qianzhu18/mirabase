import { createHash } from "node:crypto"

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { cloudHeaders } from "../cloud-api/test-fixture.js"
import { createMemoryObjectStore, type MemoryObjectStore } from "../object-store/index.js"
import { MULTIPART_THRESHOLD_BYTES } from "../object-store/validation.js"
import { TenantIdSchema } from "../access/auth/model.js"
import { processUntilIdle } from "../ingest.js"
import { sweepExpiredBranches } from "../lifecycle/branch-retention.js"
import { createMirabaseTenantLifecyclePort, processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { BRANCHES, branchClient, bytesOf, mainBytes, SPACE_ROOT, type BranchClient } from "./branch-test-support.js"
import { errorOf, FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Branch quotas, expiry reclaim and deletion coverage. Bytes live in a real L0 or an in-memory bucket, and the tests
// check whether the bytes themselves still exist.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let branches: BranchClient
let store: MemoryObjectStore


function open(env: Readonly<Record<string, string>> = {}): void {
  app = fixture.appWithEnv({ ...FILE_ENV, ...env })
  files = fileClient(app, () => admin.token)
}

async function setUp(mode: "l0" | "object"): Promise<void> {
  store = createMemoryObjectStore()
  fixture = await createApiKeyFixture({
    objectStore: store, engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    ...(mode === "object" ? { captureOriginStore: "object" as const } : {}),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  open()
  branches = branchClient(() => app, () => admin.token)
}

beforeEach(async () => { await setUp("l0") })

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

async function usage(metric: string): Promise<number> {
  const rows = await fixture.admin.query<{ used: string }>(
    "SELECT used::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = $2 ORDER BY window_start DESC LIMIT 1",
    [TREE_SPACE, metric],
  )
  return Number(rows.rows[0]?.used ?? 0)
}

async function nodeBlob(branchId: string, path: string): Promise<{ readonly l0_path: string | null; readonly object_ref: string | null }> {
  const rows = await fixture.admin.query<{ l0_path: string | null; object_ref: string | null }>(
    "SELECT l0_path, object_ref FROM branch_nodes WHERE branch_id = $1 AND path = $2", [branchId, path],
  )
  const row = rows.rows[0]
  if (row === undefined) throw new Error(`no node at ${path}`)
  return row
}

const tenantId = TenantIdSchema.parse(TREE_TENANT)

async function exists(blob: { readonly l0_path: string | null; readonly object_ref: string | null }): Promise<boolean> {
  try {
    if (blob.l0_path !== null) await fixture.engine.l0.getBytes(blob.l0_path)
    else await store.readObject({ tenantId, objectRef: blob.object_ref ?? "" })
    return true
  } catch {
    return false
  }
}

async function count(sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await fixture.admin.query(sql, params)).rows.length
}

const sweep = () => sweepExpiredBranches(fixture.engine)

async function ageClosed(branchId: string, days = 8): Promise<void> {
  await fixture.admin.query(`UPDATE branches SET closed_at = now() - interval '${String(days)} days' WHERE id = $1`, [branchId])
}

async function abandon(branchId: string): Promise<void> {
  await app.request(`${BRANCHES}/${branchId}`, { method: "DELETE", headers: keyHeaders(admin.token) })
}

describe("quotas", () => {
  test("bytes count toward storage_bytes, the same sha256 counts once per branch, overwrites give bytes back and checkpoint-held bytes are kept", async () => {
    const branch = await branches.create("meter")
    await branches.write(branch.id, "/a.md", "12345")
    expect(await usage("storage_bytes")).toBe(5)
    await branches.write(branch.id, "/copy.md", "12345")
    expect(await usage("storage_bytes")).toBe(5)
    expect((await fixture.admin.query<{ n: number }>("SELECT count(DISTINCT l0_path)::int AS n FROM branch_nodes WHERE branch_id = $1", [branch.id])).rows[0]?.n).toBe(1)

    await branches.write(branch.id, "/copy.md", "123")
    expect(await usage("storage_bytes")).toBe(8)
    await branches.write(branch.id, "/copy.md", "1234567")
    expect(await usage("storage_bytes")).toBe(12)
    await branches.checkpoint(branch.id, "hold")
    await branches.write(branch.id, "/copy.md", "x")
    expect(await usage("storage_bytes")).toBe(13)
    await branches.remove(branch.id, "/a.md")
    expect(await usage("storage_bytes")).toBe(13)
    // Branch writes do not consume `writes`; merges do.
    expect(await usage("writes")).toBe(0)
  })

  describe("tenant-wide gate", () => {
    /** Other Spaces use 15 of the tenant's storage total of 20; this Space's own quota is still wide. */
    async function fillTenant(): Promise<void> {
      await fixture.admin.query(
        `INSERT INTO api_usage_counters (tenant, space_id, metric, window_start, used)
         VALUES ($1, 'col-default-carol', 'storage_bytes', 'epoch', 15)`, [TREE_TENANT],
      )
    }

    beforeEach(() => { open({ MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES: "20" }) })

    test("moving main line files into a branch or changing their mode is 429 when the tenant has no headroom", async () => {
      await files.write("/main.bin", "1234567890")
      const branch = await branches.create("gate")
      await fillTenant()
      for (const op of [{ op: "move", from: "/main.bin", to: "/moved.bin" }, { op: "chmod", path: "/main.bin", mode: "755" }]) {
        const refused = await branches.ops(branch.id, [op])
        expect(refused.status, JSON.stringify(op)).toBe(429)
        expect(await errorOf(refused)).toMatchObject({ code: "quota_exceeded" })
      }
    })

    test("bytes the branch already holds are not checked again", async () => {
      await files.write("/main.bin", "1234567890")
      const branch = await branches.create("held")
      expect((await branches.ops(branch.id, [{ op: "chmod", path: "/main.bin", mode: "755" }])).status).toBe(200)
      await fillTenant()
      expect((await branches.ops(branch.id, [{ op: "move", from: "/main.bin", to: "/moved.bin" }])).status).toBe(200)
    })

    test("copying a child branch from its parent is 429 when the tenant has no headroom, and no child branch is left behind", async () => {
      const parent = await branches.create("parent")
      await branches.write(parent.id, "/a.bin", "1234567890")
      await fillTenant()
      const refused = await branches.post(BRANCHES, { name: "child", from: parent.id })
      expect(refused.status).toBe(429)
      expect(await errorOf(refused)).toMatchObject({ code: "quota_exceeded" })
      expect((await fixture.admin.query("SELECT 1 FROM branches WHERE name = 'child'")).rows).toEqual([])
    })
  })

  test("over the storage quota is 429 quota_exceeded with no row written; the quota returns after abandon and reclaim", async () => {
    open({ MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES: "10" })
    const branch = await branches.create("quota")
    await branches.write(branch.id, "/a.md", "1234567890")
    const over = await branches.put(branch.id, "/b.md", "1")
    expect(over.status).toBe(429)
    expect(await errorOf(over)).toMatchObject({ code: "quota_exceeded" })
    expect((await branches.read(branch.id, "/b.md")).status).toBe(404)
    await abandon(branch.id)
    await ageClosed(branch.id)
    expect(await sweep()).toMatchObject({ reclaimed: 1 })
    expect(await usage("storage_bytes")).toBe(0)
    expect((await files.put("/main.md", "1234567890")).status).toBe(201)
  })

  test("limits are configurable: active branches, paths per branch and checkpoints", async () => {
    open({ MIRABASE_DEVELOPER_SPACE_ACTIVE_BRANCHES: "1", MIRABASE_DEVELOPER_BRANCH_PATHS: "2", MIRABASE_DEVELOPER_BRANCH_CHECKPOINTS: "1" })
    const branch = await branches.create("one")
    expect(await errorOf(await branches.post(BRANCHES, { name: "two" }))).toMatchObject({ code: "branch_limit_reached" })
    await branches.write(branch.id, "/a.md", "a")
    await branches.write(branch.id, "/b.md", "b")
    expect(await errorOf(await branches.put(branch.id, "/c.md", "c"))).toMatchObject({ code: "branch_too_large" })
    // Changing an existing row takes no new slot.
    expect((await branches.put(branch.id, "/a.md", "aa")).status).toBe(200)
    await branches.checkpoint(branch.id, "c1")
    expect(await errorOf(await branches.post(`${BRANCHES}/${branch.id}/checkpoints`, { name: "c2" }))).toMatchObject({ code: "checkpoint_limit_reached" })
    await abandon(branch.id)
    expect((await branches.create("again")).state).toBe("active")
    const limits = await (await branches.get("/v2/limits")).json() as { data: readonly { name: string; value: number }[] }
    expect(limits.data).toEqual(expect.arrayContaining([
      { name: "space_active_branches", value: 1 }, { name: "branch_paths", value: 2 }, { name: "branch_checkpoints", value: 1 },
      { name: "branch_ttl_days", value: 30 }, { name: "branch_reclaim_days", value: 7 },
    ]))
  })
})

describe("expiry reclaim", () => {
  test("30 days by default, extended by writes; writes fail right at expiry, the sweep marks it abandoned, and 7 days later bytes, checkpoints and nodes are reclaimed", async () => {
    const branch = await branches.create("expiring")
    expect(Date.parse(branch.expires_at) - Date.now()).toBeGreaterThan(29 * 24 * 3600 * 1000)
    await fixture.admin.query("UPDATE branches SET expires_at = now() + interval '1 day' WHERE id = $1", [branch.id])
    await branches.write(branch.id, "/a.md", "bytes")
    const renewed = (await fixture.admin.query<{ days: number }>(
      "SELECT extract(day FROM expires_at - now())::int AS days FROM branches WHERE id = $1", [branch.id],
    )).rows[0]?.days
    expect(renewed).toBeGreaterThanOrEqual(29)
    await branches.checkpoint(branch.id, "c")
    const blob = await nodeBlob(branch.id, "/a.md")
    expect(await exists(blob)).toBe(true)

    await fixture.admin.query("UPDATE branches SET expires_at = now() - interval '1 minute' WHERE id = $1", [branch.id])
    expect(await errorOf(await branches.put(branch.id, "/b.md", "x"))).toMatchObject({ code: "branch_not_active" })
    expect(await (await branches.get(`${BRANCHES}/${branch.id}`)).json()).toMatchObject({ state: "abandoned" })

    expect(await sweep()).toMatchObject({ abandoned: 1, reclaimed: 0 })
    expect((await fixture.admin.query<{ state: string }>("SELECT state FROM branches WHERE id = $1", [branch.id])).rows[0]?.state).toBe("abandoned")
    // Readable within the retention period; the bytes still exist.
    expect((await bytesOf(await branches.read(branch.id, "/a.md"))).toString()).toBe("bytes")
    await ageClosed(branch.id, 6)
    expect(await sweep()).toMatchObject({ reclaimed: 0 })

    await ageClosed(branch.id)
    expect(await sweep()).toMatchObject({ reclaimed: 1 })
    expect(await exists(blob)).toBe(false)
    expect(await count("SELECT 1 FROM branches")).toBe(0)
    expect(await count("SELECT 1 FROM branch_nodes")).toBe(0)
    expect(await count("SELECT 1 FROM branch_checkpoints")).toBe(0)
    expect(await count("SELECT 1 FROM branch_checkpoint_nodes")).toBe(0)
    expect((await branches.get(`${BRANCHES}/${branch.id}`)).status).toBe(404)
    expect(await sweep()).toEqual({ abandoned: 0, reclaimed: 0, released: 0 })
  })

  test("the sweep deletes bytes released by overwrites and rollbacks and keeps those a checkpoint still holds", async () => {
    const branch = await branches.create("release")
    await branches.write(branch.id, "/a.md", "first")
    const first = await nodeBlob(branch.id, "/a.md")
    await branches.write(branch.id, "/a.md", "second")
    const second = await nodeBlob(branch.id, "/a.md")
    expect(await count("SELECT 1 FROM branch_released_blobs")).toBe(1)
    expect(await sweep()).toMatchObject({ released: 1 })
    expect(await exists(first)).toBe(false)
    expect(await exists(second)).toBe(true)

    const checkpoint = await branches.checkpoint(branch.id, "keep second")
    await branches.write(branch.id, "/a.md", "third")
    const third = await nodeBlob(branch.id, "/a.md")
    expect(await count("SELECT 1 FROM branch_released_blobs")).toBe(0)
    await branches.rollback(branch.id, checkpoint.id)
    await sweep()
    expect(await exists(third)).toBe(false)
    expect(await exists(second)).toBe(true)
    expect((await bytesOf(await branches.read(branch.id, "/a.md"))).toString()).toBe("second")
    expect(await usage("storage_bytes")).toBe(6)
  })

  test("a second pass with unchanged content leaves no orphans", async () => {
    const put = vi.spyOn(fixture.engine.l0, "put")
    const branch = await branches.create("same")
    await branches.write(branch.id, "/a.md", "same")
    await branches.write(branch.id, "/a.md", "same")
    expect(put).toHaveBeenCalledTimes(1)
  })

  test("a child branch shares its parent's bytes: reclaiming the parent keeps what the child still uses", async () => {
    const parent = await branches.create("parent")
    await branches.write(parent.id, "/a.md", "shared")
    const child = await branches.create("child", { from: parent.id })
    await abandon(parent.id)
    await ageClosed(parent.id)
    expect(await sweep()).toMatchObject({ reclaimed: 1 })
    expect((await bytesOf(await branches.read(child.id, "/a.md"))).toString()).toBe("shared")
    expect(await usage("storage_bytes")).toBe(6)
  })

  test("after merge and branch reclaim the main line original is readable; bytes of a renamed main line file survive branch reclaim", async () => {
    await files.write("/main.md", "main bytes")
    const branch = await branches.create("merged")
    await branches.ops(branch.id, [{ op: "move", from: "/main.md", to: "/renamed.md" }])
    await branches.write(branch.id, "/new.md", "new bytes")
    const abandoned = await branches.create("abandoned")
    await branches.ops(abandoned.id, [{ op: "move", from: "/main.md", to: "/other.md" }])
    expect((await branches.merge(abandoned.id, { message: "m", paths: ["/other.md"] })).status).toBe(200)
    const response = await branches.merge(branch.id, { message: "m", on_conflict: "keep_branch" })
    expect(response.status, await response.clone().text()).toBe(200)
    await processUntilIdle(fixture.engine)
    await ageClosed(branch.id)
    await sweep()
    expect((await mainBytes(files, "/new.md")).toString()).toBe("new bytes")
    expect((await mainBytes(files, "/renamed.md")).toString()).toBe("main bytes")
    expect((await mainBytes(files, "/other.md")).toString()).toBe("main bytes")
  })

  test("the sweep is a no-op when the switch is off", async () => {
    const branch = await branches.create("off")
    await fixture.admin.query("UPDATE branches SET expires_at = now() - interval '1 day' WHERE id = $1", [branch.id])
    const disabled = { ...fixture.engine, changeFeed: { ...fixture.engine.changeFeed, enabled: false } }
    expect(await sweepExpiredBranches(disabled)).toEqual({ abandoned: 0, reclaimed: 0, released: 0 })
    expect((await fixture.admin.query<{ state: string }>("SELECT state FROM branches WHERE id = $1", [branch.id])).rows[0]?.state).toBe("active")
  })
})

describe("purge", () => {
  test("purging an entry removes branch and checkpoint rows based on it with identical bytes, along with the bytes; other branch content is untouched", async () => {
    const write = await files.write("/secret.md", "绝密内容")
    const branch = await branches.create("purge")
    await branches.write(branch.id, "/secret.md", "分支改过的绝密")
    await branches.write(branch.id, "/copy.md", "绝密内容")
    await branches.write(branch.id, "/innocent.md", "无关内容")
    await branches.checkpoint(branch.id, "c")
    const edited = await nodeBlob(branch.id, "/secret.md")
    const copied = await nodeBlob(branch.id, "/copy.md")
    const innocent = await nodeBlob(branch.id, "/innocent.md")
    const before = await usage("storage_bytes")

    const purged = await branches.post(`/v2/entries/${write.entry.id}/purge`)
    expect(purged.status, await purged.clone().text()).toBe(202)
    await processUntilIdle(fixture.engine)

    expect(await exists(edited)).toBe(false)
    expect(await exists(copied)).toBe(false)
    expect(await exists(innocent)).toBe(true)
    expect((await branches.read(branch.id, "/secret.md")).status).toBe(404)
    expect((await branches.read(branch.id, "/copy.md")).status).toBe(404)
    expect((await bytesOf(await branches.read(branch.id, "/innocent.md"))).toString()).toBe("无关内容")
    const paths = await fixture.admin.query<{ path: string }>("SELECT path FROM branch_nodes UNION ALL SELECT path FROM branch_checkpoint_nodes")
    expect(new Set(paths.rows.map((row) => row.path))).toEqual(new Set(["/innocent.md"]))
    expect(await usage("storage_bytes")).toBeLessThan(before)
    // Rows were deleted, so an old cursor must not appear to continue.
    expect((await fixture.admin.query<{ reset_seq: string }>("SELECT reset_seq::text AS reset_seq FROM branches WHERE id = $1", [branch.id])).rows[0]?.reset_seq).not.toBe("0")
  })
})

describe("object store", () => {
  beforeEach(async () => {
    await fixture.close()
    await setUp("object")
  })

  test("a purge on main keeps an original that a branch row of something else still names", async () => {
    const write = await files.write("/main.md", "主线原件")
    const original = (await fixture.admin.query<{ object_ref: string }>(
      "SELECT c.object_ref FROM captures c JOIN versions v ON v.id = c.version_id WHERE v.entry_id = $1", [write.entry.id],
    )).rows[0]?.object_ref ?? ""
    expect(original).not.toBe("")
    const branch = await branches.create("keeps")
    await branches.write(branch.id, "/other.md", "别的内容")
    // A branch row that is neither based on the purged entry nor has its bytes, yet points at main's original (nodes
    // reference main's capture without copying it). The erase does not match it; the release must not delete the bytes.
    await fixture.admin.query("UPDATE branch_nodes SET object_ref = $1, l0_path = NULL WHERE branch_id = $2 AND path = '/other.md'", [original, branch.id])
    const purged = await branches.post(`/v2/entries/${write.entry.id}/purge`)
    expect(purged.status, await purged.clone().text()).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await exists({ l0_path: null, object_ref: original })).toBe(true)
    expect((await branches.read(branch.id, "/other.md")).status).toBe(200)
  })

  test("tenant deletion leaves no branches, checkpoints or released objects pending deletion", async () => {
    const branch = await branches.create("tenant")
    await branches.write(branch.id, "/released.md", "will be replaced")
    const released = await nodeBlob(branch.id, "/released.md")
    await branches.write(branch.id, "/released.md", "current")
    const current = await nodeBlob(branch.id, "/released.md")
    await branches.write(branch.id, "/checkpoint.md", "held by checkpoint only")
    const held = await nodeBlob(branch.id, "/checkpoint.md")
    await branches.checkpoint(branch.id, "c")
    await branches.remove(branch.id, "/checkpoint.md")
    for (const blob of [released, current, held]) expect(blob.object_ref).not.toBeNull()
    expect(await exists(released)).toBe(true)

    await createMirabaseTenantLifecyclePort(fixture.engine).deleteTenant({ tenantId: TREE_TENANT })
    await processPendingTenantDeletionCleanupForWorker(fixture.engine)

    for (const blob of [released, current, held]) expect(await exists(blob)).toBe(false)
    for (const table of ["branches", "branch_nodes", "branch_checkpoints", "branch_checkpoint_nodes", "branch_objects", "branch_released_blobs"]) {
      expect(await count(`SELECT 1 FROM ${table}`)).toBe(0)
    }
  })

  test("a multipart upload lands in the branch and is readable; on merge the object becomes the original and branch reclaim keeps it", async () => {
    const size = MULTIPART_THRESHOLD_BYTES + 10
    const bytes = Buffer.alloc(size, 7)
    const checksum = createHash("sha256").update(bytes).digest("base64")
    const branch = await branches.create("upload")
    const body = { path: "/big/a.bin", size, media_type: "application/octet-stream", checksum_sha256: checksum }

    const ready = async (idempotency: string): Promise<Json> => {
      const created = await branches.post(`${SPACE_ROOT}/uploads?branch=${branch.id}&mode=755`, body, { "idempotency-key": idempotency })
      expect(created.status, await created.clone().text()).toBe(201)
      const upload = await created.json() as { id: string; part_size: number }
      const session = (await fixture.admin.query<{ multipart_upload_id: string }>("SELECT multipart_upload_id FROM upload_ledger WHERE id = $1", [upload.id])).rows[0]?.multipart_upload_id ?? ""
      const parts: Json[] = []
      for (let index = 0; index * upload.part_size < size; index += 1) {
        const { eTag } = await store.putMultipartPart({
          multipartUploadId: session, partNumber: index + 1, bytes: bytes.subarray(index * upload.part_size, (index + 1) * upload.part_size),
        })
        parts.push({ part_number: index + 1, etag: eTag })
      }
      const completed = await branches.post(`/v2/uploads/${upload.id}/complete`, { parts })
      expect(completed.status, await completed.clone().text()).toBeLessThan(300)
      const write = await completed.json() as Json
      const replay = await branches.post(`/v2/uploads/${upload.id}/complete`, { parts })
      expect(await replay.json()).toEqual(write)
      return { id: upload.id, write }
    }

    const modeOf = (id: string) => fixture.admin.query<{ target_mode: string | null }>("SELECT target_mode FROM upload_ledger WHERE id = $1", [id])
    const first = await ready("up-1") as { id: string; write: Json }
    expect((await modeOf(first.id)).rows[0]?.target_mode).toBe("755")
    expect(first.write).toMatchObject({ mode: "755" })
    expect(first.write).toMatchObject({ branch_id: branch.id, path: "/big/a.bin", size, created: true })
    expect(await count("SELECT 1 FROM versions")).toBe(0)
    const read = await branches.read(branch.id, "/big/a.bin", "", { range: "bytes=0-3" })
    expect(read.status).toBe(206)
    expect(await bytesOf(read)).toEqual(Buffer.alloc(4, 7))
    const blob = await nodeBlob(branch.id, "/big/a.bin")

    // The same content uploaded again: no node uses this object, so the ledger reclaims it.
    const second = await ready("up-2") as { id: string; write: Json }
    expect(second.write).toMatchObject({ created: false, changed: false })
    expect((await fixture.admin.query<{ unused_origin: boolean }>("SELECT unused_origin FROM upload_ledger WHERE id = $1", [second.id])).rows[0]?.unused_origin).toBe(true)
    expect((await fixture.admin.query<{ unused_origin: boolean }>("SELECT unused_origin FROM upload_ledger WHERE id = $1", [first.id])).rows[0]?.unused_origin).toBe(false)

    const merged = await branches.merge(branch.id, { message: "大文件" })
    expect(merged.status, await merged.clone().text()).toBe(200)
    const capture = await fixture.admin.query<{ object_ref: string }>("SELECT object_ref FROM captures")
    expect(capture.rows.map((row) => row.object_ref)).toEqual([blob.object_ref])
    await ageClosed(branch.id)
    await sweep()
    expect(await exists(blob)).toBe(true)
    // Do not use `toEqual` on a dozen MiB: element-wise comparison plus the failure diff can exhaust the heap.
    expect((await bytesOf(await files.get("/big/a.bin"))).equals(bytes)).toBe(true)
  })

  test("a closed branch accepts no uploads", async () => {
    const branch = await branches.create("closed")
    await abandon(branch.id)
    const size = MULTIPART_THRESHOLD_BYTES + 10
    const response = await branches.post(`${SPACE_ROOT}/uploads?branch=${branch.id}`, {
      path: "/a.bin", size, media_type: "application/octet-stream", checksum_sha256: Buffer.alloc(32).toString("base64"),
    })
    expect(await errorOf(response)).toMatchObject({ code: "branch_not_active" })
  })
})

test("OIDC sessions use branches the same way", async () => {
  const response = await app.request(BRANCHES, { method: "POST", headers: cloudHeaders("alice"), body: JSON.stringify({ name: "session" }) })
  expect(response.status).toBe(201)
})
