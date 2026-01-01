import { Readable } from "node:stream"
import { HttpResponse } from "@smithy/protocol-http"
import type { HttpRequest } from "@smithy/types"
import { expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema } from "../access/auth/model.js"
import { createMemoryObjectStore } from "./memory.js"
import { createS3ObjectStore } from "./factory.js"
import { MULTIPART_PART_SIZE_BYTES } from "./validation.js"

const TENANT = TenantIdSchema.parse("tenant-resign")
const INPUT = {
  tenantId: TENANT,
  principalId: PrincipalIdSchema.parse("principal-resign"),
  uploadId: "upl-resign",
  fileName: "video.mp4",
  mediaType: "video/mp4",
  contentLength: MULTIPART_PART_SIZE_BYTES + 10,
}
const START = new Date("2026-11-02T00:00:00Z")
const DEADLINE = new Date("2026-11-02T04:00:00Z")

test("expired part URLs can be renewed without losing uploaded parts or their ETags", async () => {
  let now = START
  const store = createMemoryObjectStore({ now: () => now })
  const upload = await store.initiateMultipartUpload(INPUT)
  const first = await store.putMultipartPart({ multipartUploadId: upload.multipartUploadId, partNumber: 1, bytes: Buffer.alloc(MULTIPART_PART_SIZE_BYTES, 1) })
  now = new Date("2026-11-02T02:30:00Z")
  expect(now.getTime()).toBeGreaterThan(upload.expiresAt.getTime())
  const renewed = await store.resignMultipartUploadParts({
    ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
    partNumbers: [1, 2], sessionExpiresAt: DEADLINE,
  })
  expect(renewed.parts.map((part) => part.partNumber)).toEqual([2])
  expect(renewed.parts[0]?.uploadUrl).not.toBe(upload.parts[1]?.uploadUrl)
  expect(renewed.expiresAt.toISOString()).toBe("2026-11-02T02:40:00.000Z")
  expect(renewed.requiredHeaders).toEqual(upload.requiredHeaders)
  const last = await store.putMultipartPart({ multipartUploadId: upload.multipartUploadId, partNumber: 2, bytes: Buffer.alloc(10, 2) })
  expect(await store.completeMultipartUpload({
    tenantId: TENANT, principalId: INPUT.principalId, objectRef: upload.objectRef,
    multipartUploadId: upload.multipartUploadId, expectedMediaType: INPUT.mediaType,
    expectedContentLength: INPUT.contentLength, parts: [{ partNumber: 1, eTag: first.eTag }, { partNumber: 2, eTag: last.eTag }],
  })).toMatchObject({ contentLength: INPUT.contentLength })
  await expect(store.resignMultipartUploadParts({
    ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
    partNumbers: [2], sessionExpiresAt: DEADLINE,
  })).rejects.toMatchObject({ code: "upload_conflict" })
})

test("renewal caps URL expiry at the fixed deadline and rejects expired or aborted sessions", async () => {
  let now = START
  const store = createMemoryObjectStore({ now: () => now })
  const upload = await store.initiateMultipartUpload(INPUT)
  const input = { ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId, partNumbers: [2], sessionExpiresAt: DEADLINE }
  now = new Date("2026-11-02T03:59:59Z")
  expect((await store.resignMultipartUploadParts(input)).expiresAt).toEqual(DEADLINE)
  now = DEADLINE
  await expect(store.resignMultipartUploadParts(input)).rejects.toMatchObject({ code: "upload_expired" })
  now = START
  await store.abortMultipartUpload(input)
  await expect(store.resignMultipartUploadParts(input)).rejects.toMatchObject({ code: "upload_conflict" })
})

test.each([[], [0], [3], [1.5], [1, 1], Array.from({ length: 129 }, (_, i) => i + 1)].map((partNumbers) => ({ partNumbers })))(
  "renewal rejects invalid, duplicate, or oversized part selections: $partNumbers", async ({ partNumbers }) => {
    const store = createMemoryObjectStore({ now: () => START })
    const upload = await store.initiateMultipartUpload(INPUT)
    await expect(store.resignMultipartUploadParts({
      ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
      partNumbers, sessionExpiresAt: DEADLINE,
    })).rejects.toMatchObject({ code: "upload_invalid", field: "part_numbers" })
  },
)

test("renewal rejects another tenant before signing any URL", async () => {
  const store = createMemoryObjectStore({ now: () => START })
  const upload = await store.initiateMultipartUpload(INPUT)
  await expect(store.resignMultipartUploadParts({
    ...INPUT, tenantId: TenantIdSchema.parse("tenant-other"), objectRef: upload.objectRef,
    multipartUploadId: upload.multipartUploadId, partNumbers: [2], sessionExpiresAt: DEADLINE,
  })).rejects.toMatchObject({ status: 404 })
})

test("a 2 GiB video can renew all 128 missing parts without replacing its session", async () => {
  const store = createMemoryObjectStore({ now: () => START })
  const declaration = { ...INPUT, contentLength: 2 * 1024 * 1024 * 1024 }
  const upload = await store.initiateMultipartUpload(declaration)
  const partNumbers = Array.from({ length: 128 }, (_, index) => index + 1)
  const request = {
    ...declaration, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
    partNumbers, sessionExpiresAt: DEADLINE,
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const renewed = await store.resignMultipartUploadParts(request)
    expect(renewed.parts.map((part) => part.partNumber)).toEqual(partNumbers)
    expect(renewed.parts.every((part) => part.uploadUrl.includes(upload.multipartUploadId))).toBe(true)
  }
})

function xml(body: string, statusCode = 200): HttpResponse {
  return new HttpResponse({ statusCode, headers: { "content-type": "application/xml" }, body: Readable.from([Buffer.from(body)]) })
}

const S3_CONFIG = {
  endpoint: "https://s3.example.test", bucket: "test", region: "us-east-1",
  accessKeyId: "test-key", secretAccessKey: "test-secret", keySecret: "test-object-key",
}

test("S3 renewal lists every provider page, filters uploaded parts, and signs the exact remaining length", async () => {
  let now = START
  const requests: HttpRequest[] = []
  const store = createS3ObjectStore({ ...S3_CONFIG, now: () => now, requestHandler: {
    async handle(request: HttpRequest) {
      requests.push(request)
      if (request.method === "POST") return { response: xml("<InitiateMultipartUploadResult><UploadId>session-1</UploadId></InitiateMultipartUploadResult>") }
      expect(request.method).toBe("GET")
      expect(request.query?.["uploadId"]).toBe("session-1")
      return { response: request.query?.["part-number-marker"] === "1"
        ? xml("<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>")
        : xml("<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker><Part><PartNumber>1</PartNumber><ETag>kept-etag</ETag></Part></ListPartsResult>") }
    },
  } })
  const upload = await store.initiateMultipartUpload(INPUT)
  now = new Date("2026-11-02T03:59:30Z")
  const renewed = await store.resignMultipartUploadParts({
    ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
    partNumbers: [1, 2], sessionExpiresAt: DEADLINE,
  })
  expect(requests.map((request) => request.method)).toEqual(["POST", "GET", "GET"])
  expect(renewed.parts.map((part) => part.partNumber)).toEqual([2])
  expect(renewed.requiredHeaders).toEqual({ "content-type": "video/mp4" })
  expect(renewed.expiresAt).toEqual(DEADLINE)
  const url = new URL(renewed.parts[0]!.uploadUrl)
  expect(url.searchParams.get("uploadId")).toBe("session-1")
  expect(url.searchParams.get("partNumber")).toBe("2")
  expect(url.searchParams.get("X-Amz-Expires")).toBe("30")
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain("content-length")
})

test.each([0, 901, 1.5])("renewal keeps the existing URL TTL bounds (%s)", async (expiresInSeconds) => {
  const store = createMemoryObjectStore({ now: () => START })
  const upload = await store.initiateMultipartUpload(INPUT)
  await expect(store.resignMultipartUploadParts({
    ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
    partNumbers: [2], sessionExpiresAt: DEADLINE, expiresInSeconds,
  })).rejects.toMatchObject({ code: "upload_invalid" })
})

test.each(["closed", "bad-cursor", "expires-during-list"] as const)("S3 renewal fails closed on %s", async (failure) => {
  let now = START
  const store = createS3ObjectStore({ ...S3_CONFIG, now: () => now, requestHandler: {
    async handle(request: HttpRequest) {
      if (request.method === "POST") return { response: xml("<InitiateMultipartUploadResult><UploadId>session-1</UploadId></InitiateMultipartUploadResult>") }
      if (failure === "closed") return { response: xml("<Error><Code>NoSuchUpload</Code></Error>", 404) }
      if (failure === "bad-cursor") return { response: xml("<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>0</NextPartNumberMarker></ListPartsResult>") }
      now = DEADLINE
      return { response: xml("<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>") }
    },
  } })
  const upload = await store.initiateMultipartUpload(INPUT)
  await expect(store.resignMultipartUploadParts({
    ...INPUT, objectRef: upload.objectRef, multipartUploadId: upload.multipartUploadId,
    partNumbers: [2], sessionExpiresAt: DEADLINE,
  })).rejects.toMatchObject({ code: failure === "closed" ? "upload_conflict" : failure === "bad-cursor" ? "object_store_request_failed" : "upload_expired" })
})

test("with a public endpoint, URLs for clients are signed for it while the engine's requests use the private endpoint", async () => {
  const requests: HttpRequest[] = []
  const store = createS3ObjectStore({ ...S3_CONFIG, publicEndpoint: "https://objects.example.org:8333", now: () => START, requestHandler: {
    async handle(request: HttpRequest) {
      requests.push(request)
      return { response: xml("<InitiateMultipartUploadResult><UploadId>session-2</UploadId></InitiateMultipartUploadResult>") }
    },
  } })
  const upload = await store.initiateMultipartUpload(INPUT)
  expect(requests.map((request) => request.hostname)).toEqual(["s3.example.test"])
  for (const part of upload.parts) expect(new URL(part.uploadUrl).host).toBe("objects.example.org:8333")
  const download = await store.presignDownload({
    tenantId: INPUT.tenantId, objectRef: upload.objectRef, mediaType: "video/mp4", expiresInSeconds: 60,
  })
  expect(new URL(download.url).host).toBe("objects.example.org:8333")
})

test("a public endpoint that is not HTTPS is refused", () => {
  expect(() => createS3ObjectStore({ ...S3_CONFIG, publicEndpoint: "http://objects.example.org" })).toThrow(/HTTPS/u)
})
