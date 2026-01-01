import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test, vi } from "vitest"

import { ObjectStoreError } from "../object-store/errors.js"
import { captureObjectRefFor } from "../object-store/s3-support.js"
import type { Db, QueryResult, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import type { ExternalObjectStore } from "../entries/external-objects.js"
import { L0Store } from "../entries/l0.js"
import { snapshotKey } from "../ingest/stage-snapshot.js"
import {
  ContentStoragePortError,
  createMirabaseContentStoragePort,
} from "../entries/content-storage.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

type CleanupFixtureRow = {
  tenant: string
  generation_id: string
  space_id: string
  ref: string
  local_key: string
  object_ref: string
  meta_object_ref: string
  attempts: number
  processed: boolean
  claim_token?: string
  claim_expires_at?: number
  last_error?: string
}

async function fixture(objects?: ExternalObjectStore, cleanupRows: CleanupFixtureRow[] = []) {
  const root = await mkdtemp(join(tmpdir(), "mirabase-content-port-"))
  roots.push(root)
  const ownership = new Map<string, Record<string, unknown>>()
  const queryMock = vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<QueryResult> => {
    if (sql.includes("FROM principals")) {
      return params[0] === "principal-a" && params[1] === "tenant-a"
        ? { rows: [{ capabilities: ["knowledge:read", "knowledge:write", "knowledge:manage"] }] }
        : { rows: [] }
    }
    if (sql.includes("FROM collections AS space")) {
      const requested = params[0] as readonly string[]
      return params[1] === "tenant-a" && params[2] === "principal-a"
        ? { rows: requested.map((id) => ({ id, is_default: false, access_role: "owner" })) }
        : { rows: [] }
    }
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] }
    if (sql.includes("FROM host_content_blobs") && !sql.includes("object_ref = $2 OR")) {
      return { rows: [...(ownership.get(`${params[1]}:${params[2]}`) === undefined
        ? []
        : [ownership.get(`${params[1]}:${params[2]}`)])] }
    }
    if (sql.includes("INSERT INTO host_content_blobs")) {
      ownership.set(`${params[1]}:${params[2]}`, {
        local_key: params[3],
        object_ref: params[4],
        meta_object_ref: params[5],
        mime: params[6],
        filename: params[7],
        size_bytes: params[8],
        checksum_sha256: params[9],
      })
      return { rows: [] }
    }
    if (sql.includes("INSERT INTO host_content_blob_cleanup_outbox")) {
      const [tenant, spaceId, ref, oldLocal, oldObject, oldMeta, newLocal, newObject, newMeta] = params
      if ((oldLocal !== newLocal || oldObject !== newObject || oldMeta !== newMeta)
        && !cleanupRows.some((candidate) => candidate.tenant === tenant
          && candidate.generation_id === JSON.stringify([spaceId, ref, oldLocal, oldObject, oldMeta]))) {
        cleanupRows.push({
          tenant: String(tenant),
          generation_id: JSON.stringify([spaceId, ref, oldLocal, oldObject, oldMeta]),
          space_id: String(spaceId),
          ref: String(ref),
          local_key: String(oldLocal),
          object_ref: String(oldObject),
          meta_object_ref: String(oldMeta),
          attempts: 0,
          processed: false,
        })
      }
      return { rows: [] }
    }
    if (sql.includes("SELECT claim_token") && sql.includes("FROM host_content_blob_cleanup_outbox")) {
      return {
        rows: cleanupRows.filter((row) => !row.processed
          && row.tenant === params[0]
          && (row.local_key === params[1] || row.object_ref === params[2] || row.meta_object_ref === params[3]))
          .map((row) => ({ claim_token: row.claim_token ?? null })),
      }
    }
    if (sql.includes("SELECT cleanup.tenant") && sql.includes("FROM host_content_blob_cleanup_outbox")) {
      const tenant = params[0]
      const excluded = new Set(params[1] as readonly string[])
      const row = cleanupRows.find((candidate) => !candidate.processed
        && (tenant === null || candidate.tenant === tenant)
        && !excluded.has(candidate.tenant)
        && (candidate.claim_token === undefined || (candidate.claim_expires_at ?? 0) <= Date.now()))
      return { rows: row === undefined ? [] : [{ tenant: row.tenant }] }
    }
    if (sql.includes("WITH candidate AS") && sql.includes("UPDATE host_content_blob_cleanup_outbox")) {
      const row = cleanupRows.find((candidate) => !candidate.processed
        && candidate.tenant === params[0]
        && (candidate.claim_token === undefined || (candidate.claim_expires_at ?? 0) <= Date.now()))
      if (row === undefined) return { rows: [] }
      row.claim_token = String(params[1])
      row.claim_expires_at = Date.now() + Number(params[2]) * 1_000
      return { rows: [{ ...row }] }
    }
    if (sql.includes("FROM host_content_blobs") && sql.includes("object_ref = $2 OR")) {
      return {
        rows: [...ownership.values()].filter((row) =>
          row.object_ref === params[1] || row.meta_object_ref === params[2] || row.local_key === params[3]),
      }
    }
    if (sql.includes("DELETE FROM host_content_blob_cleanup_outbox")) {
      const index = cleanupRows.findIndex((candidate) => candidate.tenant === params[0]
        && candidate.generation_id === params[1] && candidate.claim_token === params[2])
      if (index < 0) return { rows: [] }
      const [row] = cleanupRows.splice(index, 1)
      return { rows: [{ generation_id: row?.generation_id }] }
    }
    if (sql.includes("UPDATE host_content_blob_cleanup_outbox")) {
      const row = cleanupRows.find((candidate) =>
        candidate.tenant === params[0] && candidate.generation_id === params[1]
          && candidate.claim_token === params[2])
      if (row !== undefined) {
        row.attempts += 1
        row.last_error = String(params[3])
        delete row.claim_token
        delete row.claim_expires_at
      }
      return { rows: row === undefined ? [] : [{ generation_id: row.generation_id }] }
    }
    if (sql.includes("FROM tenant_lifecycle_state") && sql.includes("FOR KEY SHARE")) {
      return { rows: [{ tenant: params[0] }] }
    }
    if (sql.includes("set_config")) return { rows: [] }
    if (sql.includes("mirabase_guard_tenant_lifecycle_write")) return { rows: [] }
    throw new Error(`unexpected query: ${sql}`)
  })
  const query = queryMock as unknown as Db["query"]
  const tx: Transaction = { query, exec: vi.fn(async () => []) }
  let transactionDepth = 0
  const db: Db = {
    ...tx,
    transaction: async (callback) => {
      transactionDepth += 1
      try {
        return await callback(tx)
      } finally {
        transactionDepth -= 1
      }
    },
    close: () => Promise.resolve(),
  }
  const engine = {
    tenant: "bootstrap",
    db,
    l0: new L0Store(root),
    env: { MIRABASE_OBJECT_STORE_KEY_SECRET: "test-key-secret" },
    objects,
  } as unknown as Engine
  return {
    port: createMirabaseContentStoragePort(engine),
    ownership,
    cleanupRows,
    l0: engine.l0,
    transactionDepth: () => transactionDepth,
  }
}

const scope = { tenantId: "tenant-a", principalId: "principal-a", spaceId: "space-a" } as const

test("blob methods own local/external addressing and preserve metadata", async () => {
  const stored = new Map<string, Uint8Array>()
  const objects: ExternalObjectStore = {
    async putObject(input) {
      const ref = captureObjectRefFor("test-key-secret", input.tenantId, input.objectId)
      stored.set(ref, input.body)
      return ref
    },
    async readObject(input) {
      const value = stored.get(input.objectRef)
      if (value === undefined) throw new Error("missing fixture object")
      return value
    },
    async deleteObject(input) {
      stored.delete(input.objectRef)
    },
  }
  const { port } = await fixture(objects)
  const bytes = Buffer.from("host-port-bytes")
  const receipt = await port.putBlob({
    ...scope,
    bytes,
    mimeType: "text/plain",
    filename: "note.txt",
  })
  await expect(port.readBlob({ ...scope, ref: receipt.ref })).resolves.toEqual({
    bytes: expect.any(Uint8Array),
    mimeType: "text/plain",
    filename: "note.txt",
  })
  await expect(port.objectCaptureForBlob({ ...scope, ref: receipt.ref })).resolves.toMatchObject({
    kind: "object",
    fileName: "note.txt",
    mediaType: "text/plain",
    contentLength: bytes.byteLength,
  })
})

test("provider writes and cleanup deletes never run inside a database transaction", async () => {
  let transactionDepth = () => -1
  const observedDepths: number[] = []
  const objects: ExternalObjectStore = {
    async putObject(input) {
      observedDepths.push(transactionDepth())
      return captureObjectRefFor("test-key-secret", input.tenantId, input.objectId)
    },
    async readObject() { return new Uint8Array() },
    async deleteObject() { observedDepths.push(transactionDepth()) },
  }
  const cleanupRows: CleanupFixtureRow[] = []
  const built = await fixture(objects, cleanupRows)
  transactionDepth = built.transactionDepth
  const stored = await built.port.putBlob({ ...scope, bytes: Buffer.from("outside-tx") })
  const live = built.ownership.get(`space-a:${stored.ref}`)
  cleanupRows.push({
    tenant: "tenant-a",
    generation_id: "external-io-depth",
    space_id: "old-space",
    ref: stored.ref,
    local_key: String(live?.local_key),
    object_ref: String(live?.object_ref),
    meta_object_ref: String(live?.meta_object_ref),
    attempts: 0,
    processed: false,
  })
  built.ownership.delete(`space-a:${stored.ref}`)
  await built.port.processBlobCleanup({ ...scope, limit: 1 })
  expect(observedDepths.length).toBeGreaterThan(2)
  expect(observedDepths).toEqual(observedDepths.map(() => 0))
})

test("a committed logical ownership transfer is target-readable and source-not-found", async () => {
  const stored = new Map<string, Uint8Array>()
  const objects: ExternalObjectStore = {
    async putObject(input) {
      const ref = captureObjectRefFor("test-key-secret", input.tenantId, input.objectId)
      stored.set(ref, input.body)
      return ref
    },
    async readObject(input) {
      const value = stored.get(input.objectRef)
      if (value === undefined) throw new ObjectStoreError({
        code: "upload_not_found",
        status: 404,
        message: "missing",
      })
      return value
    },
    async deleteObject(input) { stored.delete(input.objectRef) },
  }
  const { port, ownership, cleanupRows, l0 } = await fixture(objects)
  const receipt = await port.putBlob({ ...scope, bytes: Buffer.from("move-me") })
  const source = ownership.get(`space-a:${receipt.ref}`)
  expect(source).toBeDefined()

  // This is the durable ledger operation committed by the atomic Space transition;
  // physical relocation is deliberately deferred and therefore cannot be mistaken for PG atomicity.
  ownership.set(`space-b:${receipt.ref}`, { ...source })
  ownership.delete(`space-a:${receipt.ref}`)

  await expect(port.readBlob({ ...scope, spaceId: "space-b", ref: receipt.ref }))
    .resolves.toMatchObject({ mimeType: "application/octet-stream" })
  await expect(port.readBlob({ ...scope, spaceId: "space-a", ref: receipt.ref }))
    .rejects.toMatchObject({ code: "not_found", status: 404 })
  const target = ownership.get(`space-b:${receipt.ref}`)
  expect(target?.local_key).not.toBe(source?.local_key)
  expect(target?.object_ref).not.toBe(source?.object_ref)
  expect(target?.meta_object_ref).not.toBe(source?.meta_object_ref)
  expect(cleanupRows).toHaveLength(1)
  expect(cleanupRows[0]).toMatchObject({
    space_id: "space-b",
    ref: receipt.ref,
    local_key: source?.local_key,
    object_ref: source?.object_ref,
    meta_object_ref: source?.meta_object_ref,
  })

  await expect(port.processBlobCleanup({ ...scope })).resolves.toMatchObject({
    claimed: 1,
    processed: 1,
    failed: 0,
  })
  expect(l0.has(String(source?.local_key))).toBe(false)
  expect(stored.has(String(source?.object_ref))).toBe(false)
  expect(stored.has(String(source?.meta_object_ref))).toBe(false)
  expect(l0.has(String(target?.local_key))).toBe(true)
  expect(stored.has(String(target?.object_ref))).toBe(true)
  expect(stored.has(String(target?.meta_object_ref))).toBe(true)

  // A later target purge is a distinct physical generation, so the already-processed old row
  // cannot suppress cleanup of the target-scoped bytes.
  cleanupRows.push({
    tenant: "tenant-a",
    generation_id: "target-generation",
    space_id: "space-b",
    ref: receipt.ref,
    local_key: String(target?.local_key),
    object_ref: String(target?.object_ref),
    meta_object_ref: String(target?.meta_object_ref),
    attempts: 0,
    processed: false,
  })
  ownership.delete(`space-b:${receipt.ref}`)
  await expect(port.processBlobCleanup({ ...scope })).resolves.toMatchObject({
    claimed: 1,
    processed: 1,
    failed: 0,
  })
  expect(l0.has(String(target?.local_key))).toBe(false)
  expect(stored.has(String(target?.object_ref))).toBe(false)
  expect(stored.has(String(target?.meta_object_ref))).toBe(false)
})

test("moved versions, captures, and snapshots are target-readable and source-hidden", async () => {
  const root = await mkdtemp(join(tmpdir(), "mirabase-content-move-"))
  roots.push(root)
  const l0 = new L0Store(root)
  let collectionId = "space-a"
  const queryMock = vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<QueryResult> => {
    if (sql.includes("FROM principals")) {
      return { rows: [{ capabilities: ["knowledge:read", "knowledge:write"] }] }
    }
    if (sql.includes("FROM collections AS space")) {
      const requested = params[0] as readonly string[]
      return { rows: requested.map((id) => ({ id, is_default: false, access_role: "owner" })) }
    }
    if (sql.includes("FROM versions AS version")) {
      return params[0] === "version-a" && params[2] === collectionId
        ? { rows: [{ id: "version-a" }] }
        : { rows: [] }
    }
    if (sql.includes("FROM captures WHERE version_id")) {
      return { rows: [{
        id: "capture-a",
        kind: "content",
        l0_path: "raw/capture-a",
        object_ref: null,
        meta: { filename: "note.txt", apiKey: "must-not-leak", arbitrary: "no" },
        provenance: { source_type: "note", accessToken: "must-not-leak" },
      }] }
    }
    if (sql.includes("SELECT current_version_id, latest_version_id FROM entries")) {
      return params[0] === "entry-a" && params[2] === collectionId
        ? { rows: [{ current_version_id: "version-a", latest_version_id: "version-a" }] }
        : { rows: [] }
    }
    if (sql.includes("mirabase_guard_tenant_lifecycle_write")) return { rows: [] }
    throw new Error(`unexpected query: ${sql}`)
  })
  const query = queryMock as unknown as Db["query"]
  const tx: Transaction = { query, exec: vi.fn(async () => []) }
  const db: Db = { ...tx, transaction: (callback) => callback(tx), close: () => Promise.resolve() }
  const engine = { tenant: "bootstrap", db, l0, env: {} } as unknown as Engine
  const port = createMirabaseContentStoragePort(engine)
  await l0.put("raw/capture-a", "capture text")
  await l0.put(snapshotKey("version-a"), "<html>snapshot</html>")

  collectionId = "space-b"
  await expect(port.readCapture({ ...scope, spaceId: "space-b", versionId: "version-a" }))
    .resolves.toEqual({
      id: "capture-a",
      kind: "content",
      meta: { filename: "note.txt" },
      provenance: { source_type: "note" },
      text: "capture text",
    })
  await expect(port.readSnapshot({ ...scope, spaceId: "space-b", entryId: "entry-a" }))
    .resolves.toEqual({ kind: "html", html: "<html>snapshot</html>" })
  await expect(port.readCapture({ ...scope, spaceId: "space-a", versionId: "version-a" }))
    .rejects.toMatchObject({ code: "not_found", status: 404 })
  await expect(port.readSnapshot({ ...scope, spaceId: "space-a", entryId: "entry-a" }))
    .rejects.toMatchObject({ code: "not_found", status: 404 })
})

test("snapshot provider outages propagate and never masquerade as a missing snapshot job", async () => {
  const root = await mkdtemp(join(tmpdir(), "mirabase-snapshot-outage-"))
  roots.push(root)
  let enqueued = false
  const queryMock = vi.fn(async (sql: string, params: readonly unknown[] = []): Promise<QueryResult> => {
    if (sql.includes("FROM principals")) {
      return { rows: [{ capabilities: ["knowledge:read"] }] }
    }
    if (sql.includes("FROM collections AS space")) {
      return { rows: [{ id: (params[0] as readonly string[])[0], is_default: false, access_role: "owner" }] }
    }
    if (sql.includes("SELECT current_version_id, latest_version_id FROM entries")) {
      return { rows: [{ current_version_id: "version-a", latest_version_id: "version-a" }] }
    }
    if (sql.includes("FROM captures WHERE version_id")) {
      return { rows: [{
        id: "capture-a",
        kind: "url",
        l0_path: null,
        object_ref: "private-object-ref",
        meta: {},
        provenance: {},
      }] }
    }
    if (sql.includes("INSERT INTO jobs")) {
      enqueued = true
      return { rows: [] }
    }
    if (sql.includes("mirabase_guard_tenant_lifecycle_write")) return { rows: [] }
    throw new Error(`unexpected query: ${sql}`)
  })
  const query = queryMock as unknown as Db["query"]
  const tx: Transaction = { query, exec: vi.fn(async () => []) }
  const db: Db = { ...tx, transaction: (callback) => callback(tx), close: () => Promise.resolve() }
  const objects: ExternalObjectStore = {
    async putObject() { return "unused" },
    async readObject() {
      throw Object.assign(new Error("credential contains AKIA..."), { name: "InvalidAccessKeyId" })
    },
    async deleteObject() {},
  }
  const port = createMirabaseContentStoragePort({
    tenant: "bootstrap",
    db,
    l0: new L0Store(root),
    env: {},
    objects,
  } as unknown as Engine)

  await expect(port.readSnapshot({ ...scope, entryId: "entry-a" })).rejects.toMatchObject({
    code: "object_store_request_failed",
    category: "credential",
    message: "object storage request failed",
  })
  expect(enqueued).toBe(false)
})

test("provider causes are classified internally and never exposed by the typed safe error", async () => {
  const cause = Object.assign(new Error("connect ECONNREFUSED secret.internal:443"), { code: "ECONNREFUSED" })
  const objects: ExternalObjectStore = {
    async putObject() {
      throw new ObjectStoreError({
        code: "object_store_request_failed",
        status: 503,
        message: "object storage request failed",
        cause,
      })
    },
    async readObject() {
      throw cause
    },
    async deleteObject() {},
  }
  const { port } = await fixture(objects)
  const error = await port.putBlob({ ...scope, bytes: Buffer.from("x") }).catch((caught: unknown) => caught)
  expect(error).toBeInstanceOf(ContentStoragePortError)
  expect(error).toMatchObject({
    code: "object_store_request_failed",
    status: 503,
    category: "network",
    message: "object storage request failed",
  })
  expect(error).not.toHaveProperty("cause")
  expect(JSON.stringify(error)).not.toContain("secret.internal")
})

test("readBlob awaits external persistence and propagates its sanitized outage", async () => {
  let failWrites = false
  const objects: ExternalObjectStore = {
    async putObject(input) {
      if (failWrites) throw Object.assign(new Error("write to private.bucket failed"), { code: "ECONNRESET" })
      return captureObjectRefFor("test-key-secret", input.tenantId, input.objectId)
    },
    async readObject() { return new Uint8Array() },
    async deleteObject() {},
  }
  const { port } = await fixture(objects)
  const stored = await port.putBlob({ ...scope, bytes: Buffer.from("local") })
  failWrites = true
  await expect(port.readBlob({ ...scope, ref: stored.ref })).rejects.toMatchObject({
    code: "object_store_request_failed",
    category: "network",
    message: "object storage request failed",
  })
})

test("cleanup retries a partial provider outage and only removes an unreferenced local key on success", async () => {
  const deletes: string[] = []
  let failSidecar = true
  const objects: ExternalObjectStore = {
    async putObject() { return "unused" },
    async readObject() { return new Uint8Array() },
    async deleteObject(input) {
      deletes.push(input.objectRef)
      if (input.objectRef === "meta-ref" && failSidecar) {
        failSidecar = false
        throw Object.assign(new Error("socket secret.internal"), { code: "ECONNRESET" })
      }
    },
  }
  const cleanupRows: CleanupFixtureRow[] = [{
    tenant: "tenant-a",
    generation_id: "generation-deleted",
    space_id: "space-deleted",
    ref: "a".repeat(32),
    local_key: "runtime/host-content/deleted/files/blob",
    object_ref: "object-ref",
    meta_object_ref: "meta-ref",
    attempts: 0,
    processed: false,
  }]
  const { port, l0 } = await fixture(objects, cleanupRows)
  const localKey = cleanupRows[0]!.local_key
  await l0.put(localKey, Buffer.from("cleanup"))

  await expect(port.processBlobCleanup({ ...scope, limit: 1 })).resolves.toEqual({
    claimed: 1,
    processed: 0,
    failed: 1,
    failures: [{ code: "object_store_request_failed", category: "network" }],
  })
  expect(l0.has(localKey)).toBe(true)
  expect(cleanupRows[0]).toMatchObject({ attempts: 1, processed: false })
  expect(cleanupRows[0]!.last_error).not.toContain("secret.internal")

  await expect(port.processBlobCleanup({ ...scope, limit: 1 })).resolves.toEqual({
    claimed: 1,
    processed: 1,
    failed: 0,
    failures: [],
  })
  expect(deletes).toEqual(["object-ref", "meta-ref", "object-ref", "meta-ref"])
  expect(l0.has(localKey)).toBe(false)
  expect(cleanupRows).toEqual([])
  await expect(port.processBlobCleanup({ ...scope, limit: 1 })).resolves.toMatchObject({ claimed: 0 })
})

test("cleanup preserves physical keys that a live ownership row still references", async () => {
  const deletes: string[] = []
  const objects: ExternalObjectStore = {
    async putObject(input) {
      return captureObjectRefFor("test-key-secret", input.tenantId, input.objectId)
    },
    async readObject() { return new Uint8Array() },
    async deleteObject(input) { deletes.push(input.objectRef) },
  }
  const cleanupRows: CleanupFixtureRow[] = []
  const { port, ownership, l0 } = await fixture(objects, cleanupRows)
  const stored = await port.putBlob({ ...scope, bytes: Buffer.from("shared") })
  const live = ownership.get(`space-a:${stored.ref}`)
  expect(live).toBeDefined()
  cleanupRows.push({
    tenant: "tenant-a",
    generation_id: "generation-shared",
    space_id: "space-deleted",
    ref: stored.ref,
    local_key: String(live?.local_key),
    object_ref: String(live?.object_ref),
    meta_object_ref: String(live?.meta_object_ref),
    attempts: 0,
    processed: false,
  })

  await expect(port.processBlobCleanup({ ...scope })).resolves.toMatchObject({
    claimed: 1,
    processed: 1,
    failed: 0,
  })
  expect(deletes).toEqual([])
  expect(l0.has(String(live?.local_key))).toBe(true)
})

test("expired cleanup claims are reclaimed and a stale owner cannot finalize a newer claim", async () => {
  const cleanupRows: CleanupFixtureRow[] = [{
    tenant: "tenant-a",
    generation_id: "expired-generation",
    space_id: "old-space",
    ref: "b".repeat(32),
    local_key: "runtime/host-content/expired/files/blob",
    object_ref: "expired-object",
    meta_object_ref: "expired-meta",
    attempts: 0,
    processed: false,
    claim_token: "crashed-owner",
    claim_expires_at: Date.now() - 1,
  }]
  let replaced = false
  const objects: ExternalObjectStore = {
    async putObject() { return "unused" },
    async readObject() { return new Uint8Array() },
    async deleteObject() {
      if (!replaced) {
        replaced = true
        cleanupRows[0]!.claim_token = "newer-owner"
        cleanupRows[0]!.claim_expires_at = Date.now() + 60_000
      }
    },
  }
  const { port, l0 } = await fixture(objects, cleanupRows)
  await l0.put(cleanupRows[0]!.local_key, Buffer.from("expired"))

  await expect(port.processBlobCleanup({ ...scope, limit: 1 })).rejects.toMatchObject({
    code: "operation_in_progress",
    status: 409,
  })
  expect(cleanupRows).toHaveLength(1)
  expect(cleanupRows[0]).toMatchObject({ claim_token: "newer-owner", processed: false })

  cleanupRows[0]!.claim_expires_at = Date.now() - 1
  await expect(port.processBlobCleanup({ ...scope, limit: 1 })).resolves.toMatchObject({
    claimed: 1,
    processed: 1,
    failed: 0,
  })
  expect(cleanupRows).toEqual([])
})
