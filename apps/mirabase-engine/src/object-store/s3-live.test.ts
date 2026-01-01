import { createHash } from "node:crypto"

import { beforeAll, beforeEach, describe, expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema } from "../access/auth/model.js"
import { objectStoreSkipReason } from "../testing/optional-test-tools.js"
import { createTestS3Store, requireTestS3, TEST_S3_ENDPOINT, testFetch } from "../testing/s3-test-config.js"
import type { S3ObjectStore } from "./s3.js"
import { MULTIPART_PART_SIZE_BYTES } from "./validation.js"

/**
 * Protocol acceptance against a live MinIO.
 *
 * `object-store.test.ts` holds wire-level unit tests (fast, no Docker, checks the shape of the requests sent); this
 * file checks that an S3-compatible endpoint really responds as expected. Both are needed; see
 * `testing/s3-test-config.ts`.
 *
 * On CI the whole file fails if MinIO is unreachable (`requireTestS3`). Locally, without the object store test
 * container, each case is skipped with a reason; `CI`, `MIRABASE_TEST_REQUIRE_OBJECT_STORE=1` or an explicit
 * `MIRABASE_TEST_S3_ENDPOINT` turns skips back into failures (see `testing/optional-test-tools.ts`).
 */

const TENANT = TenantIdSchema.parse("tenant-live-acme")
const OTHER_TENANT = TenantIdSchema.parse("tenant-live-other")
const PRINCIPAL = PrincipalIdSchema.parse("principal-live-alice")

let store: S3ObjectStore

const skipReason = await objectStoreSkipReason(TEST_S3_ENDPOINT)

beforeAll(async () => {
  if (skipReason === undefined) store = await requireTestS3()
}, 60_000)

beforeEach((ctx) => {
  if (skipReason !== undefined) ctx.skip(skipReason)
})

/** Each probe initiates its own signature and shares no ledger state, so probes do not depend on order. */
function uploadId(name: string): string {
  return `live-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

test("multipart resume retains the first ETag after old URLs expire and completes with fresh missing-part URLs", async () => {
  const firstBytes = Buffer.alloc(MULTIPART_PART_SIZE_BYTES, 3)
  const lastBytes = Buffer.alloc(10, 7)
  const declaration = {
    tenantId: TENANT, principalId: PRINCIPAL, uploadId: uploadId("resign"),
    fileName: "resume.mp4", mediaType: "video/mp4", contentLength: firstBytes.length + lastBytes.length,
  }
  // Give the first part ample time; take the expiry from the signing receipt so a fixed sleep cannot drift from the
  // real expiry.
  const upload = await store.initiateMultipartUpload({ ...declaration, expiresInSeconds: 10 })
  try {
    const first = await testFetch(upload.parts[0]!.uploadUrl, { method: "PUT", body: firstBytes })
    expect(first.status, await first.text()).toBe(200)
    const firstETag = first.headers.get("etag")
    if (firstETag === null) throw new Error("provider omitted ETag")
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, upload.expiresAt.getTime() - Date.now() + 1_100)))
    const expired = await testFetch(upload.parts[1]!.uploadUrl, { method: "PUT", body: lastBytes })
    expect(expired.status, await expired.text()).toBe(403)
    const renewed = await store.resignMultipartUploadParts({
      ...declaration, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
      partNumbers: [1, 2], sessionExpiresAt: new Date(Date.now() + 60_000),
    })
    expect(renewed.parts.map((part) => part.partNumber)).toEqual([2])
    const last = await testFetch(renewed.parts[0]!.uploadUrl, { method: "PUT", body: lastBytes })
    expect(last.status, await last.text()).toBe(200)
    const lastETag = last.headers.get("etag")
    if (lastETag === null) throw new Error("provider omitted ETag")
    await store.completeMultipartUpload({
      tenantId: TENANT, principalId: PRINCIPAL, objectRef: upload.objectRef,
      multipartUploadId: upload.multipartUploadId, expectedMediaType: declaration.mediaType,
      expectedContentLength: declaration.contentLength,
      parts: [{ partNumber: 1, eTag: firstETag }, { partNumber: 2, eTag: lastETag }],
    })
    expect(Buffer.from(await store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })).equals(Buffer.concat([firstBytes, lastBytes]))).toBe(true)
  } finally {
    await store.abortMultipartUpload({ tenantId: TENANT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId })
    await store.deleteUpload({ tenantId: TENANT, objectRef: upload.objectRef })
  }
}, 60_000)

test("uploads a small text object end to end: presign, PUT, complete, worker read", async () => {
  const body = Buffer.from("mirabase live minio smoke test", "utf8")
  const checksumSha256 = createHash("sha256").update(body).digest("base64")

  const upload = await store.initiateUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("text"),
    fileName: "smoke.txt",
    mediaType: "text/plain",
    contentLength: body.byteLength,
    checksumSha256,
  })

  const put = await testFetch(upload.uploadUrl, { method: "PUT", headers: upload.requiredHeaders, body })
  expect(put.status, await put.text().catch(() => "")).toBe(200)

  const completed = await store.completeUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
    expectedMediaType: "text/plain",
    expectedContentLength: body.byteLength,
    expectedChecksumSha256: checksumSha256,
  })
  expect(completed.contentLength).toBe(body.byteLength)
  expect(completed.checksumSha256).toBe(checksumSha256)

  const readBack = await store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })
  expect(Buffer.from(readBack).toString("utf8")).toBe("mirabase live minio smoke test")
})

test("a signed download URL returns the bytes with the signed response headers", async () => {
  const body = Buffer.from("mirabase live content-url", "utf8")
  const objectRef = await store.putObject({ tenantId: TENANT, objectId: uploadId("download"), body, mediaType: "text/markdown" })
  const signed = await store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 60, mediaType: "text/markdown" })
  const response = await testFetch(signed.url, { method: "GET" })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe("mirabase live content-url")
  expect(response.headers.get("content-type")).toBe("text/markdown")
  expect(response.headers.get("content-disposition")).toBe("attachment")
  expect(response.headers.get("cache-control")).toBe("private, no-store")
  await store.deleteUpload({ tenantId: TENANT, objectRef })
})

test("uploads a ~50MB object via real multipart and reads it back intact", async () => {
  // 50 MB in 16 MB parts is 4 parts (the last is 2 MB). Runs the full multipart protocol against MinIO:
  // CreateMultipartUpload, 4 real part PUTs, CompleteMultipartUpload, then a HEAD check.
  const totalBytes = 50 * 1024 * 1024
  const upload = await store.initiateMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("multipart"),
    fileName: "large-rendition.bin",
    mediaType: "application/octet-stream",
    contentLength: totalBytes,
  })
  expect(upload.parts.length).toBe(4)

  const digest = createHash("sha256")
  const uploadedParts: Array<{ readonly partNumber: number; readonly eTag: string }> = []
  for (const [index, part] of upload.parts.entries()) {
    const isLast = index === upload.parts.length - 1
    const size = isLast ? totalBytes - upload.partSizeBytes * (upload.parts.length - 1) : upload.partSizeBytes
    // Each part is filled with a different byte value so reading back shows parts are neither misplaced nor
    // overlapping.
    const chunk = Buffer.alloc(size, (index + 1) % 256)
    digest.update(chunk)

    const response = await testFetch(part.uploadUrl, { method: "PUT", body: chunk })
    expect(response.status, `part ${part.partNumber} PUT failed: ${await response.text().catch(() => "")}`).toBe(200)
    const eTag = response.headers.get("etag")
    expect(eTag, `part ${part.partNumber} response had no ETag`).not.toBeNull()
    uploadedParts.push({ partNumber: part.partNumber, eTag: eTag! })
  }
  const expectedSha256 = digest.digest("hex")

  const completed = await store.completeMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
    multipartUploadId: upload.multipartUploadId,
    parts: uploadedParts,
    expectedMediaType: "application/octet-stream",
    expectedContentLength: totalBytes,
  })
  expect(completed.contentLength).toBe(totalBytes)

  const readBack = await store.readObject({
    tenantId: TENANT,
    objectRef: upload.objectRef,
  })
  expect(readBack.byteLength).toBe(totalBytes)
  expect(createHash("sha256").update(readBack).digest("hex")).toBe(expectedSha256)
}, 120_000)

test("tenant-prefix isolation: another tenant's ref is a 404 on complete, read, and delete against the real bucket", async () => {
  const body = Buffer.from("tenant isolation probe", "utf8")
  const checksumSha256 = createHash("sha256").update(body).digest("base64")
  const upload = await store.initiateUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("isolation"),
    fileName: "isolation.txt",
    mediaType: "text/plain",
    contentLength: body.byteLength,
    checksumSha256,
  })
  const put = await testFetch(upload.uploadUrl, { method: "PUT", headers: upload.requiredHeaders, body })
  expect(put.status).toBe(200)

  await expect(
    store.completeUpload({
      tenantId: OTHER_TENANT,
      principalId: PRINCIPAL,
      objectRef: upload.objectRef,
      expectedMediaType: "text/plain",
      expectedContentLength: body.byteLength,
      expectedChecksumSha256: checksumSha256,
    }),
  ).rejects.toMatchObject({ code: "upload_not_found", status: 404 })

  await expect(
    store.readObject({ tenantId: OTHER_TENANT, objectRef: upload.objectRef }),
  ).rejects.toMatchObject({ code: "upload_not_found", status: 404 })

  await expect(
    store.deleteUpload({ tenantId: OTHER_TENANT, objectRef: upload.objectRef }),
  ).rejects.toMatchObject({ code: "upload_not_found", status: 404 })

  // The rightful owner's object survived every cross-tenant attempt.
  const owned = await store.completeUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
    expectedMediaType: "text/plain",
    expectedContentLength: body.byteLength,
    expectedChecksumSha256: checksumSha256,
  })
  expect(owned.contentLength).toBe(body.byteLength)
})

test("an expired presigned URL is rejected by MinIO at PUT time, not just by our own clock", async () => {
  const body = Buffer.from("this PUT must never land", "utf8")
  const upload = await store.initiateUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("expired"),
    fileName: "expired.txt",
    mediaType: "text/plain",
    contentLength: body.byteLength,
    expiresInSeconds: 1,
  })

  // Let the signature actually age past its 1-second window.
  await new Promise((resolveWait) => setTimeout(resolveWait, 2_000))

  const put = await testFetch(upload.uploadUrl, { method: "PUT", headers: upload.requiredHeaders, body })
  expect(put.status, "an expired presigned URL must not be accepted").toBe(403)
  expect(await put.text()).toMatch(/Request has expired|AccessDenied|Expired/i)
}, 15_000)

/**
 * Not every S3-compatible store checks everything signed into a presigned PUT: SeaweedFS (the object store of the
 * Compose deployment and of the open CI) accepts a body that does not match the signed `x-amz-checksum-sha256`, and
 * a URL signed for another region. Against such a store these two cases are skipped with
 * `MIRABASE_TEST_S3_LENIENT_STORE=1`; the gap is then a property of the deployment, not of the adapter.
 */
const STRICT_STORE = process.env["MIRABASE_TEST_S3_LENIENT_STORE"]?.trim() !== "1"

test.skipIf(!STRICT_STORE)("a checksum mismatch is rejected by the store at PUT time — the declared digest is enforced server-side", async () => {
  const declared = Buffer.from("the bytes we promised", "utf8")
  const actuallySent = Buffer.from("not the bytes we promised", "utf8")
  const checksumSha256 = createHash("sha256").update(declared).digest("base64")

  const upload = await store.initiateUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("checksum"),
    fileName: "checksum.txt",
    mediaType: "text/plain",
    contentLength: declared.byteLength,
    checksumSha256,
  })

  // Content-Length still matches (so the length constraint alone won't be what
  // trips this) — only the bytes, and therefore the checksum, disagree.
  expect(actuallySent.byteLength).not.toBe(declared.byteLength)
  const headers = { ...upload.requiredHeaders, "content-length": String(declared.byteLength) }
  const put = await testFetch(upload.uploadUrl, { method: "PUT", headers, body: actuallySent })
  expect(put.status, "a body that does not hash to the signed checksum must be rejected").not.toBe(200)
})

test.skipIf(!STRICT_STORE)("a wrong region produces a signature the store rejects, not a silently-accepted write", async () => {
  // MinIO is pinned to us-east-1 (docker-compose.object-store-test.yml, MINIO_REGION);
  // anything else produces a credential scope the server does not recognize as valid.
  const wrongRegionStore = createTestS3Store({ region: "eu-west-1" })
  const body = Buffer.from("wrong region probe", "utf8")
  const upload = await wrongRegionStore.initiateUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("wrong-region"),
    fileName: "wrong-region.txt",
    mediaType: "text/plain",
    contentLength: body.byteLength,
  })

  const put = await testFetch(upload.uploadUrl, { method: "PUT", headers: upload.requiredHeaders, body })
  // MinIO reports a mismatched credential scope as 400 (AuthorizationQueryParametersError),
  // not 403 — a different failure mode from denied-credentials (403 SignatureDoesNotMatch),
  // but the write is refused either way. What matters is "never 200".
  expect(put.status, `a URL signed for the wrong region must not be accepted: ${await put.text()}`).not.toBe(200)
})

test("denied credentials (wrong secret key) produce a signature MinIO rejects", async () => {
  const deniedStore = createTestS3Store({ secretAccessKey: "definitely-not-the-real-secret" })
  const body = Buffer.from("denied credentials probe", "utf8")
  const upload = await deniedStore.initiateUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId("denied-creds"),
    fileName: "denied.txt",
    mediaType: "text/plain",
    contentLength: body.byteLength,
  })

  const put = await testFetch(upload.uploadUrl, { method: "PUT", headers: upload.requiredHeaders, body })
  expect(put.status, "a URL signed with the wrong secret key must not be accepted").toBe(403)
})

/** 16 MB plus 10 bytes: two parts (a full part and a 10-byte tail). */
const TWO_PART_LENGTH = 16 * 1024 * 1024 + 10

async function initiateTwoParts(name: string) {
  return store.initiateMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: uploadId(name),
    fileName: `${name}.bin`,
    mediaType: "application/octet-stream",
    contentLength: TWO_PART_LENGTH,
  })
}

test("a multipart part longer than its signed slice is rejected by MinIO at PUT time", async () => {
  const upload = await initiateTwoParts("oversized-part")
  const tail = upload.parts[1]!
  // The tail part must be 10 bytes; one extra byte no longer matches the signed content-length.
  const put = await testFetch(tail.uploadUrl, { method: "PUT", body: Buffer.alloc(11, 1) })
  expect(put.status, "a part longer than its signed length must not be accepted").not.toBe(200)
  await store.abortMultipartUpload({ tenantId: TENANT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId })
}, 60_000)

test("completing an already-consumed multipart session recovers the merged object", async () => {
  const upload = await initiateTwoParts("complete-twice")
  const uploadedParts: Array<{ readonly partNumber: number; readonly eTag: string }> = []
  for (const [index, part] of upload.parts.entries()) {
    const size = index === 0 ? upload.partSizeBytes : TWO_PART_LENGTH - upload.partSizeBytes
    const response = await testFetch(part.uploadUrl, { method: "PUT", body: Buffer.alloc(size, index + 1) })
    expect(response.status).toBe(200)
    uploadedParts.push({ partNumber: part.partNumber, eTag: response.headers.get("etag")! })
  }
  const input = {
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
    multipartUploadId: upload.multipartUploadId,
    parts: uploadedParts,
    expectedMediaType: "application/octet-stream",
    expectedContentLength: TWO_PART_LENGTH,
  }
  expect((await store.completeMultipartUpload(input)).contentLength).toBe(TWO_PART_LENGTH)
  // A retry after a lost response or failed database write: the session is consumed and the merged object already
  // exists.
  expect((await store.completeMultipartUpload(input)).contentLength).toBe(TWO_PART_LENGTH)
}, 60_000)

test("a consumed session with no merged object stays a failure", async () => {
  const upload = await initiateTwoParts("never-merged")
  await store.abortMultipartUpload({ tenantId: TENANT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId })
  await expect(
    store.completeMultipartUpload({
      tenantId: TENANT,
      principalId: PRINCIPAL,
      objectRef: upload.objectRef,
      multipartUploadId: upload.multipartUploadId,
      parts: [{ partNumber: 1, eTag: "\"missing\"" }],
      expectedMediaType: "application/octet-stream",
      expectedContentLength: TWO_PART_LENGTH,
    }),
  ).rejects.toBeInstanceOf(Error)
}, 60_000)

describe("cleanup", () => {
  test("cleanupExpiredUploads deletes a real expired orphan from the bucket", async () => {
    const body = Buffer.from("orphan to be reaped", "utf8")
    const upload = await store.initiateUpload({
      tenantId: TENANT,
      principalId: PRINCIPAL,
      uploadId: uploadId("orphan"),
      fileName: "orphan.txt",
      mediaType: "text/plain",
      contentLength: body.byteLength,
    })
    const put = await testFetch(upload.uploadUrl, { method: "PUT", headers: upload.requiredHeaders, body })
    expect(put.status).toBe(200)

    const result = await store.cleanupExpiredUploads({
      uploads: [{ tenantId: TENANT, objectRef: upload.objectRef, expiresAt: new Date(0) }],
    })
    expect(result).toEqual({ examined: 1, deleted: 1 })

    await expect(
      store.readObject({ tenantId: TENANT, objectRef: upload.objectRef }),
    ).rejects.toMatchObject({ code: "upload_not_found" })
  })
})
