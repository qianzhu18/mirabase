import { createHash } from "node:crypto"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Hono } from "hono"
import { afterEach, beforeEach, expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema } from "../access/auth/model.js"
import { createObjectStoreFromEnv, isObjectStoreAvailable, objectStoreConfigProblem } from "./factory.js"
import { createLocalObjectStore, LocalObjectStore } from "./local.js"
import { registerLocalObjectRoutes } from "../cloud-api/object-store/local-routes.js"
import { MULTIPART_PART_SIZE_BYTES, MULTIPART_THRESHOLD_BYTES } from "./validation.js"

const TENANT = TenantIdSchema.parse("tenant-acme")
const OTHER_TENANT = TenantIdSchema.parse("tenant-other")
const PRINCIPAL = PrincipalIdSchema.parse("principal-alice")
const BYTES = Buffer.from("knowledge upload", "utf8")
const CHECKSUM = createHash("sha256").update(BYTES).digest("base64")
const BASE = "http://engine.test"

let root: string
let clock: Date
let store: LocalObjectStore
let app: Hono<{ Variables: { requestId: string } }>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mirabase-local-objects-"))
  clock = new Date("2026-11-25T00:00:00Z")
  store = createLocalObjectStore({ root, keySecret: "key-secret", publicBaseUrl: `${BASE}/`, now: () => clock })
  app = new Hono<{ Variables: { requestId: string } }>()
  app.use("*", async (context, next) => {
    context.set("requestId", "req_test")
    await next()
  })
  registerLocalObjectRoutes(app, store)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function path(url: string): string {
  expect(url.startsWith(`${BASE}/local-objects/`)).toBe(true)
  return url.slice(BASE.length)
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text()
}

test("server-side put, read, ranged stream and delete", async () => {
  const objectRef = await store.putObject({ tenantId: TENANT, objectId: "cap_1", body: BYTES, mediaType: "text/plain" })
  expect(objectRef).toBe(store.objectRefFor({ tenantId: TENANT, objectId: "cap_1" }))
  expect(Buffer.from(await store.readObject({ tenantId: TENANT, objectRef })).toString("utf8")).toBe("knowledge upload")

  const whole = await store.streamObject({ tenantId: TENANT, objectRef })
  expect(whole.contentLength).toBe(BYTES.byteLength)
  expect(whole.mediaType).toBe("text/plain")
  expect(whole.range).toBeUndefined()
  expect(await text(whole.body)).toBe("knowledge upload")

  const ranged = await store.streamObject({ tenantId: TENANT, objectRef, range: { start: 10, end: 9999 } })
  expect(ranged.range).toEqual({ start: 10, end: BYTES.byteLength - 1 })
  expect(ranged.contentLength).toBe(BYTES.byteLength)
  expect(await text(ranged.body)).toBe("upload")

  await store.deleteUpload({ tenantId: TENANT, objectRef })
  await store.deleteUpload({ tenantId: TENANT, objectRef })
  await expect(store.readObject({ tenantId: TENANT, objectRef })).rejects.toMatchObject({ code: "upload_not_found" })
})

test("an overwrite replaces the object and a read limit is checked before the bytes are read", async () => {
  await store.putObject({ tenantId: TENANT, objectId: "cap_1", body: BYTES, mediaType: "text/plain" })
  const objectRef = await store.putObject({ tenantId: TENANT, objectId: "cap_1", body: Buffer.from("v2"), mediaType: "text/plain" })
  expect(Buffer.from(await store.readObject({ tenantId: TENANT, objectRef })).toString("utf8")).toBe("v2")
  await expect(store.readObject({ tenantId: TENANT, objectRef, maxBytes: 1 })).rejects.toMatchObject({ status: 413 })
})

test("another tenant's reference and a reference shaped like a path are not found", async () => {
  const objectRef = await store.putObject({ tenantId: TENANT, objectId: "cap_1", body: BYTES, mediaType: "text/plain" })
  await expect(store.readObject({ tenantId: OTHER_TENANT, objectRef })).rejects.toMatchObject({ code: "upload_not_found" })
  const prefix = objectRef.slice(0, objectRef.indexOf("/c/") + 1)
  for (const crafted of [`${prefix}../../../../etc/passwd`, `${prefix}c/aa/../../x`, `${prefix}c/aa/${"a".repeat(64)}.meta`]) {
    await expect(store.readObject({ tenantId: TENANT, objectRef: crafted })).rejects.toMatchObject({ code: "upload_not_found" })
    await expect(store.streamObject({ tenantId: TENANT, objectRef: crafted })).rejects.toMatchObject({ code: "upload_not_found" })
  }
})

test("a signed upload is accepted by the engine route and completed from its metadata", async () => {
  const upload = await store.initiateUpload({
    tenantId: TENANT, principalId: PRINCIPAL, uploadId: "upl_1", fileName: "notes.txt", mediaType: "text/plain",
    contentLength: BYTES.byteLength, checksumSha256: CHECKSUM,
  })
  expect(upload.method).toBe("PUT")
  const response = await app.request(path(upload.uploadUrl), { method: "PUT", headers: upload.requiredHeaders, body: BYTES })
  expect(response.status).toBe(200)
  const completed = await store.completeUpload({
    tenantId: TENANT, principalId: PRINCIPAL, objectRef: upload.objectRef, expectedMediaType: "text/plain",
    expectedContentLength: BYTES.byteLength, expectedChecksumSha256: CHECKSUM,
  })
  expect(completed).toEqual({ objectRef: upload.objectRef, mediaType: "text/plain", contentLength: BYTES.byteLength, checksumSha256: CHECKSUM })
  await expect(store.completeUpload({
    tenantId: TENANT, principalId: PRINCIPAL, objectRef: upload.objectRef, expectedMediaType: "text/plain", expectedContentLength: 3,
  })).rejects.toMatchObject({ code: "upload_size_mismatch" })
})

test("a signed upload rejects bytes, type or checksum other than the signed ones, and leaves nothing behind", async () => {
  const upload = await store.initiateUpload({
    tenantId: TENANT, principalId: PRINCIPAL, uploadId: "upl_1", fileName: "notes.txt", mediaType: "text/plain",
    contentLength: BYTES.byteLength, checksumSha256: CHECKSUM,
  })
  const put = (headers: Record<string, string>, body: Buffer<ArrayBuffer>) => app.request(path(upload.uploadUrl), { method: "PUT", headers, body })
  expect((await put({ ...upload.requiredHeaders, "content-type": "application/pdf" }, BYTES)).status).toBe(415)
  expect((await put({ ...upload.requiredHeaders, "content-length": "3" }, Buffer.from("abc"))).status).toBe(422)
  const sameLength = Buffer.from("KNOWLEDGE UPLOAD", "utf8")
  const wrongBytes = await put(upload.requiredHeaders, sameLength)
  expect(wrongBytes.status).toBe(422)
  expect(await wrongBytes.json()).toMatchObject({ error: { code: "upload_integrity_mismatch" } })
  await expect(store.completeUpload({
    tenantId: TENANT, principalId: PRINCIPAL, objectRef: upload.objectRef, expectedMediaType: "text/plain", expectedContentLength: BYTES.byteLength,
  })).rejects.toMatchObject({ code: "upload_not_found" })
  expect(await readdir(join(root, "staging"))).toEqual([])
})

test("a forged, altered or expired signed URL answers 404 or 422 and says nothing about the object", async () => {
  const objectRef = await store.putObject({ tenantId: TENANT, objectId: "cap_1", body: BYTES, mediaType: "text/plain" })
  const download = await store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 60, mediaType: "text/plain" })
  const good = path(download.url)
  expect((await app.request(good)).status).toBe(200)

  const [payload = "", signature = ""] = good.slice("/local-objects/d/".length).split(".")
  const grant = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>
  const widened = Buffer.from(JSON.stringify({ ...grant, e: 9_999_999_999 }), "utf8").toString("base64url")
  for (const tampered of [`/local-objects/d/${widened}.${signature}`, `/local-objects/d/${payload}.${"A".repeat(signature.length)}`, "/local-objects/d/x"]) {
    const response = await app.request(tampered)
    expect(response.status).toBe(404)
    expect(JSON.stringify(await response.json())).not.toContain(objectRef)
  }
  // A download token is not an upload token.
  expect((await app.request(`/local-objects/u/${payload}.${signature}`, { method: "PUT", headers: { "content-type": "text/plain" }, body: BYTES })).status).toBe(404)

  clock = new Date(clock.getTime() + 61_000)
  expect((await app.request(good)).status).toBe(422)
})

test("a signed download serves the signed media type as an attachment and honors a byte range", async () => {
  const objectRef = await store.putObject({ tenantId: TENANT, objectId: "cap_1", body: BYTES, mediaType: "text/html" })
  const download = await store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 60, mediaType: "application/octet-stream" })
  const whole = await app.request(path(download.url))
  expect(whole.headers.get("content-type")).toBe("application/octet-stream")
  expect(whole.headers.get("content-disposition")).toBe("attachment")
  expect(whole.headers.get("cache-control")).toBe("private, no-store")
  expect(await whole.text()).toBe("knowledge upload")
  const part = await app.request(path(download.url), { headers: { range: "bytes=0-8" } })
  expect(part.status).toBe(206)
  expect(part.headers.get("content-range")).toBe(`bytes 0-8/${BYTES.byteLength}`)
  expect(await part.text()).toBe("knowledge")
  await expect(store.presignDownload({ tenantId: OTHER_TENANT, objectRef, expiresInSeconds: 60, mediaType: "text/plain" }))
    .rejects.toMatchObject({ code: "upload_not_found" })
})

test("multipart: parts arrive through signed URLs, resign reports received parts, completion checks ETags", async () => {
  const contentLength = MULTIPART_THRESHOLD_BYTES + 5
  const first = Buffer.alloc(MULTIPART_PART_SIZE_BYTES, 0x61)
  const second = Buffer.from("tail!", "utf8")
  const input = { tenantId: TENANT, principalId: PRINCIPAL, uploadId: "upl_big", fileName: "big.bin", mediaType: "application/pdf", contentLength }
  const session = await store.initiateMultipartUpload(input)
  expect(session.parts.map((part) => part.partNumber)).toEqual([1, 2])
  expect(await store.openMultipartSessionCount()).toBe(1)

  const send = (partNumber: number, body: Buffer<ArrayBuffer>) =>
    app.request(path(session.parts[partNumber - 1]?.uploadUrl ?? ""), { method: "PUT", headers: session.requiredHeaders, body })
  expect((await send(2, Buffer.from("too long for the tail"))).status).toBe(422)
  const firstResponse = await send(1, first)
  expect(firstResponse.status).toBe(200)
  const firstETag = firstResponse.headers.get("etag") ?? ""
  expect(firstETag).toBe(`"${createHash("sha256").update(first).digest("hex")}"`)

  const resigned = await store.resignMultipartUploadParts({
    ...input, objectRef: session.objectRef, multipartUploadId: session.multipartUploadId, partNumbers: [1, 2],
    sessionExpiresAt: new Date(clock.getTime() + 600_000),
  })
  expect(resigned.received).toEqual([{ partNumber: 1, eTag: firstETag.replaceAll('"', "") }])
  expect(resigned.parts.map((part) => part.partNumber)).toEqual([2])
  const secondResponse = await app.request(path(resigned.parts[0]?.uploadUrl ?? ""), { method: "PUT", headers: resigned.requiredHeaders, body: second })
  const secondETag = secondResponse.headers.get("etag") ?? ""

  const complete = (parts: readonly { partNumber: number; eTag: string }[]) => store.completeMultipartUpload({
    tenantId: TENANT, principalId: PRINCIPAL, objectRef: session.objectRef, multipartUploadId: session.multipartUploadId,
    parts, expectedMediaType: "application/pdf", expectedContentLength: contentLength,
  })
  await expect(complete([{ partNumber: 1, eTag: firstETag }, { partNumber: 2, eTag: "wrong" }])).rejects.toMatchObject({ code: "upload_integrity_mismatch" })
  const done = await complete([{ partNumber: 2, eTag: secondETag }, { partNumber: 1, eTag: firstETag }])
  expect(done).toMatchObject({ contentLength, mediaType: "application/pdf" })
  expect(await store.openMultipartSessionCount()).toBe(0)
  // The response of the merge was lost and the caller completes again: the stored object is the answer.
  expect(await complete([{ partNumber: 1, eTag: firstETag }, { partNumber: 2, eTag: secondETag }])).toMatchObject({ contentLength })
  const tail = await store.streamObject({ tenantId: TENANT, objectRef: session.objectRef, range: { start: MULTIPART_PART_SIZE_BYTES, end: contentLength } })
  expect(await text(tail.body)).toBe("tail!")
})

test("an aborted multipart session takes no more parts", async () => {
  const input = { tenantId: TENANT, principalId: PRINCIPAL, uploadId: "upl_big", fileName: "big.bin", mediaType: "application/pdf", contentLength: MULTIPART_THRESHOLD_BYTES + 5 }
  const session = await store.initiateMultipartUpload(input)
  await store.abortMultipartUpload({ tenantId: TENANT, objectRef: session.objectRef, multipartUploadId: session.multipartUploadId })
  await store.abortMultipartUpload({ tenantId: TENANT, objectRef: session.objectRef, multipartUploadId: session.multipartUploadId })
  const response = await app.request(path(session.parts[1]?.uploadUrl ?? ""), { method: "PUT", headers: session.requiredHeaders, body: Buffer.from("tail!") })
  expect(response.status).toBe(404)
  expect(await store.openMultipartSessionCount()).toBe(0)
})

test("a server-written object appears only on completion, and an abort removes it", async () => {
  const writer = await store.openServerObjectWriter({ tenantId: TENANT, objectId: "job_1:nonce", mediaType: "application/gzip" })
  await writer.write(Buffer.from("part one, "))
  await writer.write(Buffer.from("part two"))
  await expect(store.readObject({ tenantId: TENANT, objectRef: writer.objectRef })).rejects.toMatchObject({ code: "upload_not_found" })
  expect(await writer.complete()).toEqual({ contentLength: 18 })
  expect(Buffer.from(await store.readObject({ tenantId: TENANT, objectRef: writer.objectRef })).toString("utf8")).toBe("part one, part two")
  await store.abortServerObject({ tenantId: TENANT, objectRef: writer.objectRef, uploadId: writer.uploadId })
  await expect(store.readObject({ tenantId: TENANT, objectRef: writer.objectRef })).rejects.toMatchObject({ code: "upload_not_found" })

  const abandoned = await store.openServerObjectWriter({ tenantId: TENANT, objectId: "job_2:nonce", mediaType: "application/gzip" })
  await abandoned.write(Buffer.from("x"))
  await abandoned.abort()
  expect(await readdir(join(root, "server"))).toEqual([])
})

test("cleanup deletes only the expired candidates it is given", async () => {
  const kept = await store.putObject({ tenantId: TENANT, objectId: "kept", body: BYTES, mediaType: "text/plain" })
  const expired = await store.putObject({ tenantId: TENANT, objectId: "expired", body: BYTES, mediaType: "text/plain" })
  const result = await store.cleanupExpiredUploads({ uploads: [
    { tenantId: TENANT, objectRef: kept, expiresAt: new Date(clock.getTime() + 1000) },
    { tenantId: TENANT, objectRef: expired, expiresAt: new Date(clock.getTime() - 1000) },
  ] })
  expect(result).toEqual({ examined: 2, deleted: 1 })
  await expect(store.readObject({ tenantId: TENANT, objectRef: expired })).rejects.toMatchObject({ code: "upload_not_found" })
  expect((await store.readObject({ tenantId: TENANT, objectRef: kept })).byteLength).toBe(BYTES.byteLength)
})

test("the local driver is selected by configuration and names what is missing", () => {
  expect(objectStoreConfigProblem({ MIRABASE_OBJECT_STORE_DRIVER: "local" })).toBe(
    "missing object storage configuration: MIRABASE_OBJECT_STORE_LOCAL_DIR; MIRABASE_OBJECT_STORE_KEY_SECRET; "
      + "MIRABASE_PUBLIC_BASE_URL (the local driver serves signed upload and download URLs from the engine itself)",
  )
  expect(isObjectStoreAvailable(createObjectStoreFromEnv({ MIRABASE_OBJECT_STORE_DRIVER: "local" }))).toBe(false)
  const env = {
    MIRABASE_OBJECT_STORE_DRIVER: "local", MIRABASE_OBJECT_STORE_LOCAL_DIR: root, MIRABASE_OBJECT_STORE_KEY_SECRET: "s",
    MIRABASE_PUBLIC_BASE_URL: "http://127.0.0.1:4010",
  }
  expect(objectStoreConfigProblem(env)).toBeUndefined()
  expect(createObjectStoreFromEnv(env)).toBeInstanceOf(LocalObjectStore)
  expect(objectStoreConfigProblem({ ...env, MIRABASE_PUBLIC_BASE_URL: "ftp://x" })).toContain("MIRABASE_PUBLIC_BASE_URL (must be")
  expect(objectStoreConfigProblem({ MIRABASE_OBJECT_STORE_DRIVER: "gcs" })).toContain("is not a supported driver (s3 and local are implemented")
})
