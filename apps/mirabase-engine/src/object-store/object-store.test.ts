import { createHash } from "node:crypto"
import { Readable } from "node:stream"

import { HttpResponse } from "@smithy/protocol-http"
import type { HttpRequest } from "@smithy/types"
import { expect, test, vi } from "vitest"

import { PrincipalIdSchema, TenantIdSchema } from "../access/auth/model.js"
import { ObjectStoreUnavailableError } from "./errors.js"
import { createMemoryObjectStore } from "./memory.js"
import { createObjectStoreFromEnv, createS3ObjectStore, objectStoreConfigProblem } from "./factory.js"
import { objectRefFor } from "./s3-support.js"
import { DEFAULT_OBJECT_STORE_MAX_BYTES, MAX_VIDEO_UPLOAD_BYTES, MULTIPART_THRESHOLD_BYTES } from "./validation.js"

const TENANT = TenantIdSchema.parse("tenant-acme")
const OTHER_TENANT = TenantIdSchema.parse("tenant-other")
const PRINCIPAL = PrincipalIdSchema.parse("principal-alice")
const BYTES = Buffer.from("knowledge upload", "utf8")
const CHECKSUM = createHash("sha256").update(BYTES).digest("base64")

const S3_CONFIG = {
  endpoint: "https://account.s3-compatible.example.com",
  bucket: "mirabase",
  region: "us-east-1",
  accessKeyId: "access-key-id",
  secretAccessKey: "secret-access-key",
  keySecret: "object-key-derivation-secret",
} as const

function initiateInput(overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: "upload-opaque-1",
    fileName: "notes.txt",
    mediaType: "text/plain",
    contentLength: BYTES.byteLength,
    checksumSha256: CHECKSUM,
    ...overrides,
  }
}

function completeInput(objectRef: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef,
    expectedMediaType: "text/plain",
    expectedContentLength: BYTES.byteLength,
    expectedChecksumSha256: CHECKSUM,
    ...overrides,
  }
}

type RecordedCall = { readonly method: string; readonly path: string }

/**
 * Transport double injected as the S3 client's `requestHandler`. Assertions are made at this layer rather than above
 * the SDK because they guard properties of real wire requests, such as "completion sends one HEAD and no GET".
 *
 * A type alias rather than an interface: the SDK's `requestHandler` slot accepts `Record<string, unknown>`, and
 * TypeScript infers an implicit index signature only for object literal types.
 */
type TransportDouble = {
  handle: (request: HttpRequest) => Promise<{ response: HttpResponse }>
}

function recordingHandler(
  calls: RecordedCall[],
  respond: (method: string) => HttpResponse,
): TransportDouble {
  return {
    async handle(request) {
      calls.push({ method: request.method, path: request.path })
      return { response: respond(request.method) }
    },
  }
}

function headOk(): HttpResponse {
  return new HttpResponse({
    statusCode: 200,
    headers: {
      "content-length": String(BYTES.byteLength),
      "content-type": "text/plain",
      "x-amz-checksum-sha256": CHECKSUM,
    },
  })
}

function sizeLimitStore(kind: "memory" | "S3", mediaType = "video/mp4", contentLength = MAX_VIDEO_UPLOAD_BYTES, maxBytes?: number) {
  if (kind === "memory") return createMemoryObjectStore(maxBytes === undefined ? {} : { maxBytes })
  return createS3ObjectStore({
    ...S3_CONFIG,
    ...(maxBytes === undefined ? {} : { maxBytes }),
    requestHandler: recordingHandler([], (method) => method === "HEAD"
      ? new HttpResponse({ statusCode: 200, headers: { "content-type": mediaType, "content-length": String(contentLength) } })
      : new HttpResponse({
        statusCode: 200,
        headers: { "content-type": "application/xml" },
        body: Readable.from([Buffer.from("<InitiateMultipartUploadResult><UploadId>size-limit-session</UploadId></InitiateMultipartUploadResult>")]),
      })),
  })
}

test.each(["memory", "S3"] as const)("%s upload paths give only video MIME types the 2 GiB allowance", async (kind) => {
  const store = sizeLimitStore(kind)
  for (const initiate of [store.initiateUpload.bind(store), store.initiateMultipartUpload.bind(store)]) {
    for (const mediaType of ["application/pdf", "application/epub+zip", "application/x-mobipocket-ebook", "application/octet-stream"]) {
      await expect(initiate(initiateInput({ fileName: "movie.mp4", mediaType, contentLength: DEFAULT_OBJECT_STORE_MAX_BYTES + 1 })))
        .rejects.toMatchObject({ code: "upload_invalid", status: 413 })
    }
    for (const contentLength of [MAX_VIDEO_UPLOAD_BYTES - 1, MAX_VIDEO_UPLOAD_BYTES]) {
      await expect(initiate(initiateInput({ uploadId: `video-${contentLength}`, fileName: "movie.mp4", mediaType: "video/mp4", contentLength })))
        .resolves.toMatchObject({ requiredHeaders: { "content-type": "video/mp4" } })
    }
    await expect(initiate(initiateInput({ fileName: "movie.mp4", mediaType: "video/mp4", contentLength: MAX_VIDEO_UPLOAD_BYTES + 1 })))
      .rejects.toMatchObject({ code: "upload_invalid", status: 413 })
  }
})

test.each(["memory", "S3"] as const)("%s completion enforces the same per-type limits before touching the stored object", async (kind) => {
  const store = sizeLimitStore(kind)
  const upload = await store.initiateUpload(initiateInput())
  for (const [expectedMediaType, expectedContentLength] of [
    ["application/pdf", DEFAULT_OBJECT_STORE_MAX_BYTES + 1],
    ["application/epub+zip", DEFAULT_OBJECT_STORE_MAX_BYTES + 1],
    ["video/mp4", MAX_VIDEO_UPLOAD_BYTES + 1],
  ] as const) {
    const input = { ...completeInput(upload.objectRef), expectedMediaType, expectedContentLength }
    await expect(store.completeUpload(input)).rejects.toMatchObject({ code: "upload_invalid", status: 413 })
    await expect(store.completeMultipartUpload({ ...input, multipartUploadId: "size-limit-session", parts: [{ partNumber: 1, eTag: "part" }] }))
      .rejects.toMatchObject({ code: "upload_invalid", status: 413 })
  }
})

test("S3 completion accepts video metadata at 2 GiB without downloading its body", async () => {
  const store = sizeLimitStore("S3")
  const upload = await store.initiateUpload(initiateInput({ fileName: "movie.mp4", mediaType: "video/mp4", contentLength: MAX_VIDEO_UPLOAD_BYTES }))
  const input = { ...completeInput(upload.objectRef), expectedMediaType: "video/mp4", expectedContentLength: MAX_VIDEO_UPLOAD_BYTES }
  await expect(store.completeUpload(input)).resolves.toMatchObject({ contentLength: MAX_VIDEO_UPLOAD_BYTES })
  await expect(store.completeMultipartUpload({ ...input, multipartUploadId: "size-limit-session", parts: [{ partNumber: 1, eTag: "part" }] }))
    .resolves.toMatchObject({ contentLength: MAX_VIDEO_UPLOAD_BYTES })
})

test("memory completion accepts video metadata at 2 GiB for single and replayed multipart uploads", async () => {
  const store = createMemoryObjectStore()
  // Keep the backing allocation tiny while exercising completion's stored length guard.
  const stored = Object.defineProperty(new Uint8Array([1]), "byteLength", { value: MAX_VIDEO_UPLOAD_BYTES })
  const copy = vi.spyOn(Uint8Array, "from").mockReturnValue(stored)
  let objectRef: string
  try {
    objectRef = await store.putObject({ tenantId: TENANT, objectId: "large-video-metadata", mediaType: "video/mp4", body: new Uint8Array([1]) })
  } finally {
    copy.mockRestore()
  }
  const input = { tenantId: TENANT, principalId: PRINCIPAL, objectRef, expectedMediaType: "video/mp4", expectedContentLength: MAX_VIDEO_UPLOAD_BYTES }
  await expect(store.completeUpload(input)).resolves.toMatchObject({ contentLength: MAX_VIDEO_UPLOAD_BYTES })
  await expect(store.completeMultipartUpload({ ...input, multipartUploadId: "consumed-session", parts: [{ partNumber: 1, eTag: "part" }] }))
    .resolves.toMatchObject({ contentLength: MAX_VIDEO_UPLOAD_BYTES })
})

test.each(["memory", "S3"] as const)("%s server-side putObject uses per-type limits and honors explicit smaller caps", async (kind) => {
  // Inflate only the boundary metadata; a limit test must not allocate a multi-GiB body.
  const bodyWithLength = (byteLength: number): Uint8Array => Object.defineProperty(new Uint8Array([1]), "byteLength", { value: byteLength })
  const store = sizeLimitStore(kind)
  const put = (mediaType: string, byteLength: number) => store.putObject({ tenantId: TENANT, objectId: "size-limit-put", mediaType, body: bodyWithLength(byteLength) })
  await expect(put("application/pdf", DEFAULT_OBJECT_STORE_MAX_BYTES + 1)).rejects.toMatchObject({ code: "upload_invalid", status: 413 })
  await expect(put("video/mp4", MAX_VIDEO_UPLOAD_BYTES - 1)).resolves.toMatch(/^t\//)
  await expect(put("video/mp4", MAX_VIDEO_UPLOAD_BYTES)).resolves.toMatch(/^t\//)
  await expect(put("video/mp4", MAX_VIDEO_UPLOAD_BYTES + 1)).rejects.toMatchObject({ code: "upload_invalid", status: 413 })
  const capped = sizeLimitStore(kind, "video/mp4", 9, 8)
  await expect(capped.putObject({ tenantId: TENANT, objectId: "capped-put", mediaType: "video/mp4", body: new Uint8Array(9) }))
    .rejects.toMatchObject({ code: "upload_invalid", status: 413 })
})

test("memory object store returns tenant-scoped short-lived upload credentials", async () => {
  // Given: an explicitly injected test store and a tenant-scoped upload request.
  const now = new Date("2026-08-09T12:00:00.000Z")
  const store = createMemoryObjectStore({ now: () => now, defaultExpirySeconds: 120 })

  // When: the server initiates the upload.
  const upload = await store.initiateUpload(initiateInput())

  // Then: the client sees only an opaque URL and constrained upload headers.
  expect(upload.method).toBe("PUT")
  expect(upload.uploadUrl).toMatch(/^memory:\/\//)
  expect(upload.uploadUrl).not.toContain(TENANT)
  expect(upload.objectRef).not.toContain(TENANT)
  expect(upload.objectRef).not.toContain(PRINCIPAL)
  expect(upload.requiredHeaders).toEqual({
    "content-length": String(BYTES.byteLength),
    "content-type": "text/plain",
    "x-amz-checksum-sha256": CHECKSUM,
  })
  expect(upload.expiresAt.toISOString()).toBe("2026-08-09T12:02:00.000Z")
  expect(Object.keys(upload)).not.toContain("accessKeyId")
  expect(Object.keys(upload)).not.toContain("provider")
})

test("object refs are deterministic per upload and disjoint across tenants", async () => {
  // Given: the same logical upload id issued to two different tenants.
  const store = createMemoryObjectStore()

  // When: each tenant initiates its own upload.
  const mine = await store.initiateUpload(initiateInput())
  const repeat = await store.initiateUpload(initiateInput())
  const theirs = await store.initiateUpload(initiateInput({ tenantId: OTHER_TENANT }))

  // Then: re-initiation is idempotent, but tenants never share an object key.
  expect(repeat.objectRef).toBe(mine.objectRef)
  expect(theirs.objectRef).not.toBe(mine.objectRef)
  // And: the key carries a tenant prefix so bucket policy and audits can see it.
  expect(mine.objectRef).toMatch(/^t\/[0-9a-f]{32}\/u\//)
})

test("memory object store completes from stored metadata and never returns bytes", async () => {
  // Given: a pending upload whose body was written through the test adapter seam.
  const store = createMemoryObjectStore()
  const upload = await store.initiateUpload(initiateInput())
  await store.putUpload({
    tenantId: TENANT,
    objectRef: upload.objectRef,
    bytes: BYTES,
    mediaType: "text/plain",
  })

  // When: the owner completes the upload with the original constraints.
  const completed = await store.completeUpload(completeInput(upload.objectRef))

  // Then: completion yields metadata plus the durable ref — the API never handles content.
  expect(completed.objectRef).toBe(upload.objectRef)
  expect(completed.contentLength).toBe(BYTES.byteLength)
  expect(completed.mediaType).toBe("text/plain")
  expect(completed.checksumSha256).toBe(CHECKSUM)
  expect(Object.keys(completed)).not.toContain("bytes")

  // When: the worker later materializes the object for parsing.
  const bytes = await store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })

  // Then: content is reachable only through the worker-only seam.
  expect(Buffer.from(bytes).toString("utf8")).toBe("knowledge upload")
})

test("memory readObject rejects an oversized stored object before copying it", async () => {
  const store = createMemoryObjectStore()
  const objectRef = await store.putObject({
    tenantId: TENANT,
    objectId: "memory-read-oversize",
    body: Buffer.alloc(9),
    mediaType: "application/octet-stream",
  })

  await expect(store.readObject({ tenantId: TENANT, objectRef, maxBytes: 8 }))
    .rejects.toMatchObject({ code: "upload_invalid", status: 413 })
})

test("an object ref minted for one tenant is not addressable by another", async () => {
  // Given: a completed upload owned by one tenant.
  const store = createMemoryObjectStore()
  const upload = await store.initiateUpload(initiateInput())
  await store.putUpload({
    tenantId: TENANT,
    objectRef: upload.objectRef,
    bytes: BYTES,
    mediaType: "text/plain",
  })

  // When: another tenant replays the exact opaque ref against every content seam.
  const complete = store.completeUpload(completeInput(upload.objectRef, { tenantId: OTHER_TENANT }))
  const read = store.readObject({ tenantId: OTHER_TENANT, objectRef: upload.objectRef })
  const stream = store.streamObject({
    tenantId: OTHER_TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
  })
  const remove = store.deleteUpload({ tenantId: OTHER_TENANT, objectRef: upload.objectRef })

  // Then: each one fails closed as "not found" — existence itself is not disclosed.
  await expect(complete).rejects.toMatchObject({ code: "upload_not_found", status: 404 })
  await expect(read).rejects.toMatchObject({ code: "upload_not_found", status: 404 })
  await expect(stream).rejects.toMatchObject({ code: "upload_not_found", status: 404 })
  await expect(remove).rejects.toMatchObject({ code: "upload_not_found", status: 404 })

  // And: the owner's object survived the cross-tenant delete attempt.
  await expect(store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })).resolves.toBeInstanceOf(Uint8Array)
})

test("memory object store rejects a PUT body that violates the declared constraints", async () => {
  // Given: an initiated upload and a PUT body with the wrong media type.
  const store = createMemoryObjectStore()
  const upload = await store.initiateUpload(initiateInput())

  // When: the adapter receives the body through its test-only PUT seam.
  const put = store.putUpload({
    tenantId: TENANT,
    objectRef: upload.objectRef,
    bytes: BYTES,
    mediaType: "application/pdf",
  })

  // Then: the failure is a typed media mismatch rather than an accepted object.
  await expect(put).rejects.toMatchObject({ code: "upload_media_type_mismatch", status: 415 })
})

test("S3 adapter signs a real SigV4 PUT URL and completes on HEAD alone", async () => {
  // Given: a production-shaped S3 adapter with a wire-level HTTP fixture.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    now: () => new Date("2026-08-09T12:00:00.000Z"),
    requestHandler: recordingHandler(calls, (method) =>
      (method === "HEAD" ? headOk() : new HttpResponse({ statusCode: 204 }))),
  })

  // When: the server creates and then completes an upload.
  const upload = await store.initiateUpload(initiateInput())
  const completed = await store.completeUpload(completeInput(upload.objectRef))

  // Then: the presigned URL uses SigV4 query credentials and leaks no secret/provider fields.
  const signedUrl = new URL(upload.uploadUrl)
  expect(signedUrl.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256")
  // Every declared constraint is signed, so S3 rejects a non-conforming PUT at upload time.
  expect(signedUrl.searchParams.get("X-Amz-SignedHeaders")).toContain("content-length")
  expect(signedUrl.searchParams.get("X-Amz-SignedHeaders")).toContain("content-type")
  expect(signedUrl.searchParams.get("X-Amz-SignedHeaders")).toContain("x-amz-checksum-sha256")
  expect(upload.uploadUrl).not.toContain("secret-access-key")
  expect(Object.keys(upload)).not.toContain("bucket")
  // And: addressing is path-style — S3-compatible endpoints in path-style mode have no virtual-hosted bucket subdomains.
  expect(signedUrl.pathname).toBe(`/mirabase/${upload.objectRef}`)

  // And: completion issued exactly one HEAD — the API process never downloads the object.
  expect(calls.map((call) => call.method)).toEqual(["HEAD"])
  expect(completed.checksumSha256).toBe(CHECKSUM)
  expect(completed.contentLength).toBe(BYTES.byteLength)
})

test("S3 presigned credential scope matches the configured region, never a stringified undefined", async () => {
  // Given: an adapter created with the required explicit region.
  const store = createS3ObjectStore({ ...S3_CONFIG, now: () => new Date("2026-08-09T12:00:00.000Z") })

  // When: a presigned upload URL is produced.
  const upload = await store.initiateUpload(initiateInput())
  const credential = new URL(upload.uploadUrl).searchParams.get("X-Amz-Credential")

  // Then: the advertised scope is the configured region — region is mandatory now
  // (see s3-support.ts), so there is no "auto" default left to fall back to.
  // A mismatch here signs correctly-looking URLs that S3 rejects with 403 at PUT time.
  expect(credential).toBe(`access-key-id/20260809/${S3_CONFIG.region}/s3/aws4_request`)
  expect(upload.uploadUrl).not.toContain("undefined")
})

test("S3 signs no checksum the caller never declared", async () => {
  // Given: an upload initiated without a client-supplied digest.
  const store = createS3ObjectStore({ ...S3_CONFIG, now: () => new Date("2026-08-09T12:00:00.000Z") })

  // When: the presigned URL is produced.
  const upload = await store.initiateUpload(initiateInput({ checksumSha256: undefined }))
  const signedUrl = new URL(upload.uploadUrl)

  // Then: no checksum constraint is attached at all. An invented one (the SDK will
  // happily hash an empty body) would be enforced by S3 against the real bytes,
  // failing every upload on this path with a digest the caller never asked for.
  expect(upload.requiredHeaders).not.toHaveProperty("x-amz-checksum-sha256")
  expect([...signedUrl.searchParams.keys()].filter((key) => key.toLowerCase().startsWith("x-amz-checksum-")))
    .toEqual([])
  expect(signedUrl.searchParams.get("X-Amz-SignedHeaders")).not.toContain("x-amz-checksum")
})

test("S3 completion rejects HEAD metadata mismatches without fetching content", async () => {
  // Given: a valid S3 adapter whose HEAD response advertises a wrong object length.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler(calls, () =>
      new HttpResponse({ statusCode: 200, headers: { "content-length": "1", "content-type": "text/plain" } })),
  })
  const upload = await store.initiateUpload(initiateInput())

  // When: completion checks the remote object metadata.
  const completion = store.completeUpload(completeInput(upload.objectRef))

  // Then: it fails on the HEAD result and issues no further provider calls.
  await expect(completion).rejects.toMatchObject({ code: "upload_size_mismatch", status: 422 })
  expect(calls).toHaveLength(1)
  expect(calls[0]?.method).toBe("HEAD")
})

test("S3 completion reports a missing object as upload_not_found", async () => {
  // Given: an upload whose object was never actually PUT by the client.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler(calls, () => new HttpResponse({ statusCode: 404 })),
  })
  const upload = await store.initiateUpload(initiateInput())

  // When: the client calls complete anyway.
  const completion = store.completeUpload(completeInput(upload.objectRef))

  // Then: the caller gets a typed 404 rather than a provider status leak.
  await expect(completion).rejects.toMatchObject({ code: "upload_not_found", status: 404 })
})

test("S3 worker read materializes the object bytes through a single GET", async () => {
  // Given: an adapter whose provider returns the stored object as a streamed body.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler(calls, () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": String(BYTES.byteLength), "content-type": "text/plain" },
      body: Readable.from([BYTES]),
    })),
  })
  const upload = await store.initiateUpload(initiateInput())

  // When: the worker materializes the original for parsing.
  const bytes = await store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })

  // Then: the bytes arrive whole, over exactly one provider round trip.
  expect(Buffer.from(bytes).toString("utf8")).toBe("knowledge upload")
  expect(calls.map((call) => call.method)).toEqual(["GET"])
})

async function consumeStream(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    chunks.push(next.value)
    length += next.value.byteLength
  }
  const joined = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

test("S3 request-path read stays streaming and cancellation destroys the provider body", async () => {
  let pushed = false
  let destroyed = false
  const providerBody = new Readable({
    read() {
      if (pushed) return
      pushed = true
      this.push(BYTES.subarray(0, 4))
    },
    destroy(error, callback) {
      destroyed = true
      callback(error)
    },
  })
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": String(BYTES.byteLength), "content-type": "text/plain" },
      body: providerBody,
    })),
  })
  const upload = await store.initiateUpload(initiateInput())

  const opened = await store.streamObject({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
  })
  const reader = opened.body.getReader()
  expect(Buffer.from((await reader.read()).value!).toString("utf8")).toBe("know")
  expect(destroyed).toBe(false)
  await reader.cancel("caller stopped reading")

  expect(destroyed).toBe(true)
})

test("S3 request-path read rejects short and long provider bodies with a distinct integrity error", async () => {
  const readWith = async (declaredLength: number, body: Uint8Array) => {
    const store = createS3ObjectStore({
      ...S3_CONFIG,
      requestHandler: recordingHandler([], () => new HttpResponse({
        statusCode: 200,
        headers: { "content-length": String(declaredLength), "content-type": "text/plain" },
        body: Readable.from([body]),
      })),
    })
    const upload = await store.initiateUpload(initiateInput())
    const opened = await store.streamObject({
      tenantId: TENANT,
      principalId: PRINCIPAL,
      objectRef: upload.objectRef,
    })
    return consumeStream(opened.body)
  }

  await expect(readWith(BYTES.byteLength + 1, BYTES)).rejects.toMatchObject({
    code: "object_stream_integrity_mismatch",
    status: 503,
  })
  await expect(readWith(BYTES.byteLength - 1, BYTES)).rejects.toMatchObject({
    code: "object_stream_integrity_mismatch",
    status: 503,
  })
})

test("S3 request-path integrity failure destroys a provider body that is still live", async () => {
  let destroyed = false
  let sent = false
  const providerBody = new Readable({
    read() {
      if (sent) return
      sent = true
      this.push(Buffer.from("too long"))
    },
    destroy(error, callback) {
      destroyed = true
      callback(error)
    },
  })
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": "1", "content-type": "text/plain" },
      body: providerBody,
    })),
  })
  const upload = await store.initiateUpload(initiateInput())
  const opened = await store.streamObject({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
  })

  await expect(consumeStream(opened.body)).rejects.toMatchObject({
    code: "object_stream_integrity_mismatch",
    status: 503,
  })
  expect(destroyed).toBe(true)
})

test("S3 request-path source read failure is typed and releases the provider", async () => {
  let destroyed = false
  const providerBody = new Readable({
    read() {
      this.destroy(new Error("provider read failed"))
    },
    destroy(error, callback) {
      destroyed = true
      callback(error)
    },
  })
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": "1", "content-type": "text/plain" },
      body: providerBody,
    })),
  })
  const upload = await store.initiateUpload(initiateInput())
  const opened = await store.streamObject({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
  })

  await expect(consumeStream(opened.body)).rejects.toMatchObject({
    code: "object_store_request_failed",
    status: 503,
  })
  expect(destroyed).toBe(true)
})

test("S3 request-path read rejects an oversized declared object before consuming provider bytes", async () => {
  let consumed = false
  const providerBody = Readable.from((async function* () {
    consumed = true
    yield Buffer.alloc(9)
  })())
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    maxBytes: 8,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": "9", "content-type": "application/octet-stream" },
      body: providerBody,
    })),
  })
  const upload = await store.initiateUpload(initiateInput({ contentLength: 8 }))

  await expect(store.streamObject({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
  })).rejects.toMatchObject({ code: "upload_invalid", status: 413 })
  expect(consumed).toBe(false)
})

test.each([
  ["application/pdf", DEFAULT_OBJECT_STORE_MAX_BYTES + 1],
  ["video/mp4", MAX_VIDEO_UPLOAD_BYTES + 1],
] as const)("S3 buffered and streaming reads enforce the default %s limit from object metadata", async (mediaType, contentLength) => {
  let consumed = false
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": String(contentLength), "content-type": mediaType },
      body: Readable.from((async function* () {
        consumed = true
        yield BYTES
      })()),
    })),
  })
  const upload = await store.initiateUpload(initiateInput())
  await expect(store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })).rejects.toMatchObject({ status: 413 })
  await expect(store.streamObject({ tenantId: TENANT, principalId: PRINCIPAL, objectRef: upload.objectRef })).rejects.toMatchObject({ status: 413 })
  expect(consumed).toBe(false)
})

test("S3 streaming read accepts a video at 2 GiB and can cancel without materializing its body", async () => {
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": String(MAX_VIDEO_UPLOAD_BYTES), "content-type": "video/mp4" },
      body: new Readable({ read() {} }),
    })),
  })
  const upload = await store.initiateUpload(initiateInput())
  const opened = await store.streamObject({ tenantId: TENANT, principalId: PRINCIPAL, objectRef: upload.objectRef })
  expect(opened.contentLength).toBe(MAX_VIDEO_UPLOAD_BYTES)
  await opened.body.cancel()
})

test("S3 request-path startup failure is a provider-neutral typed 503", async () => {
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: {
      handle: async () => Promise.reject(new Error("secret-provider-ref")),
    },
  })
  const upload = await store.initiateUpload(initiateInput())

  await expect(store.streamObject({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
  })).rejects.toMatchObject({
    code: "object_store_request_failed",
    status: 503,
    message: "object storage request failed",
  })
})

test("S3 read refuses an object larger than the configured limit before buffering it", async () => {
  // Given: an adapter with a small read ceiling facing an oversized object.
  let consumed = false
  const providerBody = Readable.from((async function* () {
    consumed = true
    yield Buffer.alloc(4096)
  })())
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    maxBytes: 8,
    requestHandler: recordingHandler([], () => new HttpResponse({
      statusCode: 200,
      headers: { "content-length": "4096", "content-type": "text/plain" },
      body: providerBody,
    })),
  })
  const upload = await store.initiateUpload(initiateInput({ contentLength: 8 }))

  // When: the worker tries to read it.
  const read = store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })

  // Then: the declared length alone is enough to refuse — the body is never buffered.
  await expect(read).rejects.toMatchObject({ code: "upload_invalid", status: 413 })
  expect(consumed).toBe(false)
})

test("S3 cleanup deletes only the expired orphans supplied by the durable ledger", async () => {
  // Given: two ledger candidates, one expired and one still live.
  const now = new Date("2026-08-09T12:00:00.000Z")
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    now: () => now,
    requestHandler: recordingHandler(calls, () => new HttpResponse({ statusCode: 204 })),
  })
  const expired = await store.initiateUpload(initiateInput())
  const live = await store.initiateUpload(initiateInput({ uploadId: "upload-opaque-2" }))

  // When: the scheduled orphan cleanup runs over the ledger rows.
  const cleanup = await store.cleanupExpiredUploads({
    uploads: [
      { tenantId: TENANT, objectRef: expired.objectRef, expiresAt: new Date("2026-08-09T11:59:00.000Z") },
      { tenantId: TENANT, objectRef: live.objectRef, expiresAt: new Date("2026-08-09T12:05:00.000Z") },
    ],
  })

  // Then: only the expired object is deleted, using server credentials.
  expect(cleanup).toEqual({ examined: 2, deleted: 1 })
  expect(calls).toHaveLength(1)
  expect(calls[0]?.method).toBe("DELETE")
})

test("cleanup without ledger candidates never enumerates the bucket", async () => {
  // Given: an adapter that would record any provider traffic.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler(calls, () => new HttpResponse({ statusCode: 204 })),
  })

  // When: cleanup runs with no candidates supplied.
  const cleanup = await store.cleanupExpiredUploads()

  // Then: it is a no-op — the adapter holds no upload state of its own to scan.
  expect(cleanup).toEqual({ examined: 0, deleted: 0 })
  expect(calls).toHaveLength(0)
})

test("production object store configuration fails closed with 503 when S3 is not configured", async () => {
  // Given: a production environment without any object-storage credentials.
  const store = createObjectStoreFromEnv({ NODE_ENV: "production" })

  // When: routes attempt to use any seam.
  const initiation = store.initiateUpload(initiateInput())
  const read = store.readObject({ tenantId: TENANT, objectRef: "t/deadbeef/u/00/whatever" })

  // Then: the missing S3 capability is an explicit 503, never a memory/local fallback.
  await expect(initiation).rejects.toBeInstanceOf(ObjectStoreUnavailableError)
  await expect(initiation).rejects.toMatchObject({ code: "object_store_unavailable", status: 503 })
  await expect(read).rejects.toBeInstanceOf(ObjectStoreUnavailableError)
})

test("a deployment that only sets the retired MIRABASE_R2_* names fails closed, not falls back to them", async () => {
  // Given: an environment carrying only the legacy R2-era variable names — as if a
  // deployment manifest was never migrated to the provider-neutral scheme.
  const env = {
    MIRABASE_OBJECT_STORE_DRIVER: "r2",
    MIRABASE_R2_ENDPOINT: "https://account.r2.cloudflarestorage.com",
    MIRABASE_R2_BUCKET: "mirabase",
    MIRABASE_R2_ACCESS_KEY_ID: "access-key-id",
    MIRABASE_R2_SECRET_ACCESS_KEY: "secret-access-key",
    MIRABASE_R2_REGION: "auto",
  }

  // Then: the driver name itself is rejected — "r2" was retired, only "s3" remains —
  // and the factory falls back to the 503-on-every-call placeholder, never a silently
  // working store built from names this codebase no longer reads.
  expect(objectStoreConfigProblem(env)).toMatch(/MIRABASE_OBJECT_STORE_DRIVER=r2/)
  const store = createObjectStoreFromEnv(env)
  await expect(store.initiateUpload(initiateInput())).rejects.toBeInstanceOf(ObjectStoreUnavailableError)
})

test("neutral env names without a driver value default to s3 and build a real store", () => {
  // Given: the full neutral scheme, driver omitted (single supported driver).
  const env = {
    MIRABASE_OBJECT_STORE_ENDPOINT: S3_CONFIG.endpoint,
    MIRABASE_OBJECT_STORE_BUCKET: S3_CONFIG.bucket,
    MIRABASE_OBJECT_STORE_REGION: S3_CONFIG.region,
    MIRABASE_OBJECT_STORE_ACCESS_KEY_ID: S3_CONFIG.accessKeyId,
    MIRABASE_OBJECT_STORE_SECRET_ACCESS_KEY: S3_CONFIG.secretAccessKey,
    MIRABASE_OBJECT_STORE_KEY_SECRET: S3_CONFIG.keySecret,
  }

  // Then: no config problem, and the factory hands back a real (not unavailable) store.
  expect(objectStoreConfigProblem(env)).toBeUndefined()
  const store = createObjectStoreFromEnv(env)
  expect(store).not.toBeInstanceOf(ObjectStoreUnavailableError)
})

test("region=auto is rejected for the s3 driver — it is an R2-only alias, not an S3 region", () => {
  expect(() => createS3ObjectStore({ ...S3_CONFIG, region: "auto" }))
    .toThrow(/region/)
})

test("static credentials must be configured as a pair, not just one of the two", () => {
  const { secretAccessKey: _omitted, ...withoutSecret } = S3_CONFIG
  expect(() => createS3ObjectStore(withoutSecret)).toThrow(/credentials/)
})

test("omitting static credentials entirely is a valid configuration (SDK default credential chain)", () => {
  const { accessKeyId: _a, secretAccessKey: _s, ...withoutCredentials } = S3_CONFIG

  // Then: construction succeeds — the S3Client is left to resolve credentials itself.
  expect(() => createS3ObjectStore(withoutCredentials)).not.toThrow()
})

test("forcePathStyle defaults from whether an endpoint is configured, but an explicit value wins", async () => {
  // Given: three adapters — self-hosted (endpoint set), first-party AWS shape (no
  // endpoint), and an explicit override that disagrees with the inferred default.
  const withEndpoint = createS3ObjectStore({ ...S3_CONFIG, now: () => new Date("2026-08-09T12:00:00.000Z") })
  const { endpoint: _endpoint, ...withoutEndpoint } = S3_CONFIG
  const noEndpoint = createS3ObjectStore({ ...withoutEndpoint, now: () => new Date("2026-08-09T12:00:00.000Z") })
  const overridden = createS3ObjectStore({
    ...withoutEndpoint,
    forcePathStyle: true,
    now: () => new Date("2026-08-09T12:00:00.000Z"),
  })

  // Then: path-style shows up in the signed URL's path (bucket in the path) versus
  // host (virtual-hosted, bucket not in the path) — the signature itself proves which
  // addressing mode the client actually used, not just a constructor flag.
  const withEndpointUpload = await withEndpoint.initiateUpload(initiateInput())
  expect(new URL(withEndpointUpload.uploadUrl).pathname).toContain(S3_CONFIG.bucket)

  const noEndpointUpload = await noEndpoint.initiateUpload(initiateInput())
  expect(new URL(noEndpointUpload.uploadUrl).hostname).toContain(S3_CONFIG.bucket)

  const overriddenUpload = await overridden.initiateUpload(initiateInput())
  expect(new URL(overriddenUpload.uploadUrl).pathname).toContain(S3_CONFIG.bucket)
})

test("multipart initiation refuses objects at or below the threshold — use initiateUpload instead", async () => {
  const store = createS3ObjectStore(S3_CONFIG)
  const atThreshold = store.initiateMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: "upload-large-1",
    fileName: "video.mp4",
    mediaType: "video/mp4",
    contentLength: MULTIPART_THRESHOLD_BYTES,
  })
  await expect(atThreshold).rejects.toMatchObject({ code: "upload_invalid" })
})

test("S3 multipart initiation creates a session and signs one URL per part", async () => {
  // Given: an object just over the threshold, so it plans to exactly two parts.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    now: () => new Date("2026-08-09T12:00:00.000Z"),
    requestHandler: recordingHandler(calls, () =>
      new HttpResponse({
        statusCode: 200,
        headers: { "content-type": "application/xml" },
        body: Readable.from([Buffer.from(
          `<InitiateMultipartUploadResult><Bucket>${S3_CONFIG.bucket}</Bucket>`
            + `<Key>ignored</Key><UploadId>mpu-test-1</UploadId></InitiateMultipartUploadResult>`,
        )]),
      })),
  })
  const contentLength = MULTIPART_THRESHOLD_BYTES + 1

  // When: a large upload is initiated.
  const upload = await store.initiateMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: "upload-large-1",
    fileName: "video.mp4",
    mediaType: "video/mp4",
    contentLength,
  })

  // Then: exactly one CreateMultipartUpload round trip happened...
  expect(calls.map((call) => call.method)).toEqual(["POST"])
  // ...and every part got its own presigned URL (pure signing, no extra network calls).
  expect(upload.multipartUploadId).toBe("mpu-test-1")
  expect(upload.parts).toHaveLength(2)
  expect(upload.parts.map((part) => part.partNumber)).toEqual([1, 2])
  for (const part of upload.parts) {
    const signed = new URL(part.uploadUrl)
    expect(signed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256")
    expect(signed.searchParams.get("partNumber")).toBe(String(part.partNumber))
    expect(signed.searchParams.get("uploadId")).toBe("mpu-test-1")
  }
})

test("S3 multipart completion merges parts and verifies the assembled object on HEAD", async () => {
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler(calls, (method) => {
      if (method === "HEAD") return headOk()
      return new HttpResponse({
        statusCode: 200,
        headers: { "content-type": "application/xml" },
        body: Readable.from([Buffer.from("<CompleteMultipartUploadResult/>")]),
      })
    }),
  })

  // A real (not hand-crafted) tenant-prefixed ref — completion validates ownership
  // via the same HMAC derivation the adapter uses internally, see s3-support.ts.
  const objectRef = objectRefFor(S3_CONFIG.keySecret, TENANT, PRINCIPAL, "upload-large-1")
  const completed = await store.completeMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef,
    multipartUploadId: "mpu-test-1",
    parts: [
      { partNumber: 2, eTag: '"etag-2"' },
      { partNumber: 1, eTag: '"etag-1"' },
    ],
    expectedMediaType: "text/plain",
    expectedContentLength: BYTES.byteLength,
  })

  // completeMultipartUpload does not claim a whole-object checksum (documented
  // limitation — see S3ObjectStore.completeMultipartUpload).
  expect(completed.checksumSha256).toBeUndefined()
  expect(completed.contentLength).toBe(BYTES.byteLength)
  expect(calls.map((call) => call.method)).toEqual(["POST", "HEAD"])
})

test("S3 multipart abort is idempotent when the session is already gone", async () => {
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: recordingHandler([], () => new HttpResponse({ statusCode: 404 })),
  })
  const objectRef = objectRefFor(S3_CONFIG.keySecret, TENANT, PRINCIPAL, "upload-large-1")
  await expect(
    store.abortMultipartUpload({
      tenantId: TENANT,
      objectRef,
      multipartUploadId: "mpu-gone",
    }),
  ).resolves.toBeUndefined()
})

test("memory object store completes a multipart upload assembled from its test-only part seam", async () => {
  const store = createMemoryObjectStore()
  const contentLength = MULTIPART_THRESHOLD_BYTES + 10
  const upload = await store.initiateMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: "upload-large-2",
    fileName: "archive.zip",
    mediaType: "application/zip",
    contentLength,
  })
  expect(upload.parts.length).toBeGreaterThanOrEqual(2)

  const bodies = upload.parts.map((_part, index) => {
    const isLast = index === upload.parts.length - 1
    const size = isLast ? contentLength - upload.partSizeBytes * (upload.parts.length - 1) : upload.partSizeBytes
    return Buffer.alloc(size, index + 1)
  })
  const uploadedParts = []
  for (const [index, part] of upload.parts.entries()) {
    const { eTag } = await store.putMultipartPart({
      multipartUploadId: upload.multipartUploadId,
      partNumber: part.partNumber,
      bytes: bodies[index]!,
    })
    uploadedParts.push({ partNumber: part.partNumber, eTag })
  }

  const completed = await store.completeMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
    multipartUploadId: upload.multipartUploadId,
    parts: uploadedParts,
    expectedMediaType: "application/zip",
    expectedContentLength: contentLength,
  })
  expect(completed.contentLength).toBe(contentLength)

  const assembled = await store.readObject({ tenantId: TENANT, objectRef: upload.objectRef })
  expect(assembled.byteLength).toBe(contentLength)
  // A checksum comparison, not `toEqual` on the raw bytes: Vitest's deep-equality
  // diff walks a mismatch element by element, and for a ~16MB typed array that is
  // catastrophically slow and memory-hungry even to report a *failure* — it is not
  // a viable assertion shape for buffers at this size. A digest comparison proves
  // the same thing (byte-for-byte identity) in O(n) with O(1) reported output.
  expect(createHash("sha256").update(assembled).digest("hex"))
    .toBe(createHash("sha256").update(Buffer.concat(bodies)).digest("hex"))
})

test("memory object store rejects multipart completion when a submitted ETag does not match the uploaded part", async () => {
  // Given: a multipart session with one part actually uploaded through the test seam.
  const store = createMemoryObjectStore()
  const contentLength = MULTIPART_THRESHOLD_BYTES + 10
  const upload = await store.initiateMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    uploadId: "upload-large-3",
    fileName: "archive.zip",
    mediaType: "application/zip",
    contentLength,
  })
  for (const [index, part] of upload.parts.entries()) {
    const isLast = index === upload.parts.length - 1
    const size = isLast ? contentLength - upload.partSizeBytes * (upload.parts.length - 1) : upload.partSizeBytes
    await store.putMultipartPart({
      multipartUploadId: upload.multipartUploadId,
      partNumber: part.partNumber,
      bytes: Buffer.alloc(size, index + 1),
    })
  }

  // When: completion claims a wrong ETag for the first part — as if the client
  // (or a corrupted transfer) reported bytes different from what actually landed.
  const completion = store.completeMultipartUpload({
    tenantId: TENANT,
    principalId: PRINCIPAL,
    objectRef: upload.objectRef,
    multipartUploadId: upload.multipartUploadId,
    parts: upload.parts.map((part) => ({ partNumber: part.partNumber, eTag: "wrong-etag" })),
    expectedMediaType: "application/zip",
    expectedContentLength: contentLength,
  })

  // Then: it fails closed with the same integrity-mismatch code the single-PUT
  // path reports when its signed checksum header doesn't match — real S3 does the
  // equivalent check natively (`CompleteMultipartUploadCommand` rejects an
  // `InvalidPart` when the submitted ETag disagrees with what the provider stored).
  await expect(completion).rejects.toMatchObject({ code: "upload_integrity_mismatch", status: 422 })
})

test("S3 signs a GET download that fixes the response headers and carries no file name", async () => {
  // Given: an adapter whose transport records every request, and an object this tenant owns.
  const calls: RecordedCall[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    now: () => new Date("2026-08-09T12:00:00.000Z"),
    requestHandler: recordingHandler(calls, () => new HttpResponse({ statusCode: 200 })),
  })
  const objectRef = objectRefFor(S3_CONFIG.keySecret, TENANT, PRINCIPAL, "upload-download-1")

  // When: a five-minute download URL is signed.
  const signed = await store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 300, mediaType: "application/pdf" })

  // Then: a SigV4 query-signed GET for exactly that key, expiring when it says, with the three overrides signed in.
  const url = new URL(signed.url)
  expect(signed.method).toBe("GET")
  expect(url.pathname).toBe(`/mirabase/${objectRef}`)
  expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256")
  expect(url.searchParams.get("X-Amz-Expires")).toBe("300")
  expect(signed.expiresAt.toISOString()).toBe("2026-08-09T12:05:00.000Z")
  expect(url.searchParams.get("response-content-type")).toBe("application/pdf")
  expect(url.searchParams.get("response-content-disposition")).toBe("attachment")
  expect(url.searchParams.get("response-cache-control")).toBe("private, no-store")
  expect(signed.url).not.toContain("filename")
  expect(signed.url).not.toContain("secret-access-key")
  // The SDK's default response checksum validation adds `x-amz-checksum-mode=ENABLED` to GetObject, and the presigner
  // hoists it into the URL; SeaweedFS (the self-hosted Compose stack) then answers SignatureDoesNotMatch to every
  // download. Signing must leave it out (probed against SeaweedFS 3.80: with it 403, without it 200).
  expect(url.searchParams.has("x-amz-checksum-mode")).toBe(false)
  // And: signing never touched the network.
  expect(calls).toEqual([])
})

test.each(["memory", "S3"] as const)("%s download signing refuses another tenant's object and an out-of-range expiry", async (kind) => {
  const store = kind === "memory" ? createMemoryObjectStore() : createS3ObjectStore(S3_CONFIG)
  const secret = kind === "memory" ? "memory-object-store" : S3_CONFIG.keySecret
  const objectRef = objectRefFor(secret, TENANT, PRINCIPAL, "upload-download-2")
  await expect(store.presignDownload({ tenantId: OTHER_TENANT, objectRef, expiresInSeconds: 60, mediaType: "text/plain" }))
    .rejects.toMatchObject({ code: "upload_not_found", status: 404 })
  await expect(store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 0, mediaType: "text/plain" }))
    .rejects.toMatchObject({ code: "upload_invalid", status: 422 })
  await expect(store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 60, mediaType: "text/plain" }))
    .resolves.toMatchObject({ method: "GET" })
})

test("memory download URLs are shaped like real ones on a reserved host", async () => {
  const store = createMemoryObjectStore({ now: () => new Date("2026-08-09T12:00:00.000Z") })
  const objectRef = objectRefFor("memory-object-store", TENANT, PRINCIPAL, "upload-download-3")
  const signed = await store.presignDownload({ tenantId: TENANT, objectRef, expiresInSeconds: 60, mediaType: "text/markdown; charset=utf-8" })
  const url = new URL(signed.url)
  expect(url.protocol).toBe("https:")
  expect(url.hostname).toBe("objects.invalid")
  expect(url.pathname).toBe(`/${objectRef}`)
  expect(signed.expiresAt.toISOString()).toBe("2026-08-09T12:01:00.000Z")
  expect(url.searchParams.get("response-content-disposition")).toBe("attachment")
})

test("an unconfigured object store refuses to sign", async () => {
  const store = createObjectStoreFromEnv({ NODE_ENV: "production" })
  await expect(store.presignDownload({ tenantId: TENANT, objectRef: "x", expiresInSeconds: 60, mediaType: "text/plain" }))
    .rejects.toBeInstanceOf(ObjectStoreUnavailableError)
})

test("S3 server writer (export archives): x/ key, 8 MiB parts with the last one short, complete; abort removes session and object", async () => {
  // Given: a wire-level fixture that answers the multipart calls.
  const calls: { readonly method: string; readonly path: string; readonly query: Readonly<Record<string, unknown>>; readonly bytes: number }[] = []
  const store = createS3ObjectStore({
    ...S3_CONFIG,
    requestHandler: {
      async handle(request: HttpRequest) {
        const body: unknown = request.body
        const bytes = body instanceof Uint8Array ? body.byteLength : typeof body === "string" ? Buffer.byteLength(body) : 0
        const query = request.query ?? {}
        calls.push({ method: request.method, path: request.path, query: { ...query }, bytes })
        if (request.method === "POST" && "uploads" in query) {
          return { response: new HttpResponse({
            statusCode: 200, headers: { "content-type": "application/xml" },
            body: Readable.from([Buffer.from("<InitiateMultipartUploadResult><UploadId>server-session</UploadId></InitiateMultipartUploadResult>")]),
          }) }
        }
        if (request.method === "PUT") return { response: new HttpResponse({ statusCode: 200, headers: { etag: `"part-${String(query["partNumber"])}"` } }) }
        if (request.method === "POST") {
          return { response: new HttpResponse({
            statusCode: 200, headers: { "content-type": "application/xml" },
            body: Readable.from([Buffer.from("<CompleteMultipartUploadResult><ETag>\"whole\"</ETag></CompleteMultipartUploadResult>")]),
          }) }
        }
        return { response: new HttpResponse({ statusCode: 204 }) }
      },
    },
  })

  // When: 20 MiB arrive in uneven chunks and the writer completes.
  const writer = await store.openServerObjectWriter({ tenantId: TENANT, objectId: "tjb_1\0seed", mediaType: "application/x-tar" })
  expect(writer.objectRef).toMatch(/^t\/[0-9a-f]{32}\/x\/[0-9a-f]{2}\/[0-9a-f]{64}$/u)
  expect(writer.uploadId).toBe("server-session")
  const chunk = new Uint8Array(3 * 1024 * 1024 + 7)
  let written = 0
  while (written + chunk.byteLength <= 20 * 1024 * 1024) {
    await writer.write(chunk)
    written += chunk.byteLength
  }
  await writer.write(new Uint8Array(20 * 1024 * 1024 - written))
  expect(await writer.complete()).toEqual({ contentLength: 20 * 1024 * 1024 })

  // Then: three parts, 8 + 8 + 4 MiB, numbered from 1, then one completion.
  const parts = calls.filter((call) => call.method === "PUT")
  expect(parts.map((call) => [call.query["partNumber"], call.bytes])).toEqual([
    ["1", 8 * 1024 * 1024], ["2", 8 * 1024 * 1024], ["3", 4 * 1024 * 1024],
  ])
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(2)

  // And: abort cancels the session and deletes the object, both idempotent provider calls.
  calls.length = 0
  await store.abortServerObject({ tenantId: TENANT, objectRef: writer.objectRef, uploadId: writer.uploadId })
  expect(calls.map((call) => [call.method, call.query["uploadId"] ?? null])).toEqual([["DELETE", "server-session"], ["DELETE", null]])
  // Another tenant's reference is refused before any call.
  await expect(store.abortServerObject({ tenantId: OTHER_TENANT, objectRef: writer.objectRef, uploadId: "x" })).rejects.toMatchObject({ status: 404 })
})
