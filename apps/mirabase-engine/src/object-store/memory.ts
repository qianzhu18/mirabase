import { createHash, randomUUID } from "node:crypto"

import type { TenantId } from "../access/auth/model.js"
import {
  invalidUpload,
  uploadConflict,
  uploadIntegrityMismatch,
  uploadNotFound,
  uploadSizeMismatch,
  uploadTooLarge,
} from "./errors.js"
import type {
  ObjectStore,
  ObjectStoreAbortMultipartUploadInput,
  ObjectStoreCleanupInput,
  ObjectStoreCleanupResult,
  ObjectStoreCompleteMultipartUploadInput,
  ObjectStoreCompleteUploadInput,
  ObjectStoreCompletedUpload,
  ObjectStoreDeleteUploadInput,
  ObjectStoreDownload,
  ObjectStorePresignDownloadInput,
  ObjectStoreInitiateMultipartUploadInput,
  ObjectStoreInitiateUploadInput,
  ObjectStoreMultipartUpload,
  ObjectStoreMultipartPartUrls,
  ObjectStoreResignMultipartUploadPartsInput,
  ObjectStorePutObjectInput,
  ObjectStoreReadObjectInput,
  ObjectStoreStreamObjectInput,
  ObjectStoreObjectStream,
  ObjectStoreUpload,
  ObjectStoreAbortServerObjectInput,
  ObjectStoreServerObjectInput,
  ObjectStoreServerObjectWriter,
} from "./port.js"
import {
  DEFAULT_OBJECT_STORE_EXPIRY_SECONDS,
  MULTIPART_PART_SIZE_BYTES,
  multipartPartCount,
  multipartPartLength,
  multipartSigningExpiry,
  validateResignMultipartUploadInput,
  type ObjectStoreValidationOptions,
  type ValidatedUpload,
  assertSameExpected,
  normalizeMediaType,
  requiredUploadHeaders,
  uploadByteLimit,
  validateCleanupLimit,
  validateCompleteInput,
  validateExpirySeconds,
  validateMultipartUploadInput,
  validateUploadInput,
  validateUploadedBytes,
} from "./validation.js"
import {
  assertObjectRefBelongsToTenant,
  captureObjectRefFor,
  multipartObjectRefFor,
  objectRefFor,
  sameExpected,
  serverObjectRefFor,
  validateObjectRef,
} from "./s3-support.js"

const MEMORY_KEY_SECRET = "memory-object-store"

export type MemoryObjectStoreOptions = ObjectStoreValidationOptions & {
  readonly now?: () => Date
  readonly defaultExpirySeconds?: number
}

export type MemoryPutUploadInput = {
  readonly tenantId: TenantId
  readonly objectRef: string
  readonly bytes: Uint8Array
  readonly mediaType: string
}

/** Test seam for multipart upload: stands in for the client's `UploadPart` and supplies the bytes of one part. */
export type MemoryPutMultipartPartInput = {
  readonly multipartUploadId: string
  readonly partNumber: number
  readonly bytes: Uint8Array
}

type StoredObject = {
  readonly bytes: Uint8Array
  readonly mediaType: string
  readonly checksumSha256: string
}

type PendingServerObject = {
  readonly objectRef: string
  readonly mediaType: string
  readonly parts: Uint8Array[]
}

type PendingMultipartUpload = {
  readonly objectRef: string
  readonly mediaType: string
  /** With the part size it determines the length signed into each part URL (`multipartPartLength`). */
  readonly contentLength: number
  readonly parts: Map<number, Uint8Array>
}

/**
 * In-memory adapter used only when a test injects it explicitly. It simulates the remote store, not the ledger of
 * pending uploads: that ledger is in the database and the adapter is stateless.
 *
 * `signedConstraints` models the fact that a presigned URL has length, MIME and checksum signed in, so the server
 * enforces them at PUT time. It is not a local cache.
 */
export class MemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, StoredObject>()
  private readonly signedConstraints = new Map<string, ValidatedUpload>()
  private readonly multipartUploads = new Map<string, PendingMultipartUpload>()
  private readonly serverObjects = new Map<string, PendingServerObject>()
  private readonly now: () => Date
  private readonly validation: ObjectStoreValidationOptions
  private readonly defaultExpirySeconds: number

  constructor(options: MemoryObjectStoreOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.validation = {
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.allowedMediaTypes === undefined
        ? {}
        : { allowedMediaTypes: [...options.allowedMediaTypes] }),
    }
    this.defaultExpirySeconds = validateExpirySeconds(
      options.defaultExpirySeconds ?? DEFAULT_OBJECT_STORE_EXPIRY_SECONDS,
    )
  }

  async initiateUpload(input: ObjectStoreInitiateUploadInput): Promise<ObjectStoreUpload> {
    const expected = validateUploadInput(input, this.validation)
    const expiresInSeconds = validateExpirySeconds(input.expiresInSeconds ?? this.defaultExpirySeconds)
    const objectRef = objectRefFor(MEMORY_KEY_SECRET, input.tenantId, input.principalId, input.uploadId)
    const existing = this.signedConstraints.get(objectRef)
    if (existing !== undefined && !sameExpected(existing, expected)) {
      throw uploadConflict(`upload ${input.uploadId} was already initiated with different constraints`)
    }
    this.signedConstraints.set(objectRef, expected)
    return {
      uploadId: input.uploadId,
      objectRef,
      uploadUrl: `memory://upload/${objectRef}`,
      method: "PUT",
      expiresAt: new Date(this.now().getTime() + expiresInSeconds * 1000),
      requiredHeaders: requiredUploadHeaders(expected),
    }
  }

  /** Test seam: stands in for the browser's PUT and applies the same server-side validation as the real store. */
  async putUpload(input: MemoryPutUploadInput): Promise<void> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const expected = this.signedConstraints.get(objectRef)
    if (expected === undefined) throw uploadNotFound(objectRef)
    const mediaType = normalizeMediaType(input.mediaType)
    const checksumSha256 = validateUploadedBytes(input.bytes, expected, mediaType)
    this.objects.set(objectRef, {
      bytes: Uint8Array.from(input.bytes),
      mediaType,
      checksumSha256,
    })
  }

  async completeUpload(input: ObjectStoreCompleteUploadInput): Promise<ObjectStoreCompletedUpload> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const expected = validateCompleteInput(
      input.expectedMediaType,
      input.expectedContentLength,
      input.expectedChecksumSha256,
      this.validation,
    )
    const signed = this.signedConstraints.get(objectRef)
    if (signed !== undefined) assertSameExpected(signed, expected)
    const stored = this.objects.get(objectRef)
    if (stored === undefined) throw uploadNotFound(objectRef)
    const maxBytes = uploadByteLimit("", stored.mediaType, this.validation.maxBytes)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || stored.bytes.byteLength > maxBytes) {
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    // Like the real store: completion looks only at object metadata and does not re-read the content to compute a
    // checksum.
    if (stored.bytes.byteLength !== expected.contentLength) {
      throw invalidUpload("stored object length does not match the declared length", "content_length")
    }
    return {
      objectRef,
      mediaType: stored.mediaType,
      contentLength: stored.bytes.byteLength,
      checksumSha256: stored.checksumSha256,
    }
  }

  /**
   * Server-side direct write. It does not consult `signedConstraints`: that table models constraints signed into a
   * presigned URL and enforced at PUT, while this path has no URL and the process satisfies the constraints before
   * writing. Consulting it would require an initiate that the real adapter does not need.
   */
  objectRefFor(input: { readonly tenantId: TenantId; readonly objectId: string }): string {
    return captureObjectRefFor(MEMORY_KEY_SECRET, input.tenantId, input.objectId)
  }

  async putObject(input: ObjectStorePutObjectInput): Promise<string> {
    const mediaType = normalizeMediaType(input.mediaType)
    const maxBytes = uploadByteLimit("", mediaType, this.validation.maxBytes)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || input.body.byteLength > maxBytes) {
      throw uploadTooLarge("object exceeds the configured size limit")
    }
    const objectRef = captureObjectRefFor(MEMORY_KEY_SECRET, input.tenantId, input.objectId)
    this.objects.set(objectRef, {
      bytes: Uint8Array.from(input.body),
      mediaType,
      checksumSha256: createHash("sha256").update(input.body).digest("base64"),
    })
    return objectRef
  }

  async readObject(input: ObjectStoreReadObjectInput): Promise<Uint8Array> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const stored = this.objects.get(objectRef)
    if (stored === undefined) throw uploadNotFound(objectRef)
    const typeLimit = uploadByteLimit("", stored.mediaType, this.validation.maxBytes)
    const maxBytes = Math.min(typeLimit, input.maxBytes ?? typeLimit)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || stored.bytes.byteLength > maxBytes) {
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    return Uint8Array.from(stored.bytes)
  }

  async streamObject(input: ObjectStoreStreamObjectInput): Promise<ObjectStoreObjectStream> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const stored = this.objects.get(objectRef)
    if (stored === undefined) throw uploadNotFound(objectRef)
    const maxBytes = uploadByteLimit("", stored.mediaType, this.validation.maxBytes)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || stored.bytes.byteLength > maxBytes) {
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    const range = input.range !== undefined && input.range.start <= input.range.end && input.range.start < stored.bytes.byteLength
      ? { start: input.range.start, end: Math.min(input.range.end, stored.bytes.byteLength - 1) }
      : undefined
    const bytes = range === undefined ? stored.bytes : stored.bytes.subarray(range.start, range.end + 1)
    let offset = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (input.signal?.aborted) {
          controller.error(input.signal.reason)
          return
        }
        const next = bytes.subarray(offset, Math.min(offset + 64 * 1024, bytes.byteLength))
        offset += next.byteLength
        if (next.byteLength > 0) controller.enqueue(Uint8Array.from(next))
        if (offset >= bytes.byteLength) controller.close()
      },
    })
    return {
      body, contentLength: stored.bytes.byteLength, mediaType: stored.mediaType,
      ...(range === undefined ? {} : { range }),
    }
  }

  /**
   * Fake URL: shaped like a real signature (`https`, an expiry and three response header overrides) on the reserved
   * `.invalid` host, for test assertions only. Same validation as the S3 implementation: the object key belongs to the
   * tenant and the expiry is valid. It does not check that the object exists; a real signature does not either.
   */
  async presignDownload(input: ObjectStorePresignDownloadInput): Promise<ObjectStoreDownload> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const expiresInSeconds = validateExpirySeconds(input.expiresInSeconds)
    const expiresAt = new Date(this.now().getTime() + expiresInSeconds * 1000)
    const url = new URL(`https://objects.invalid/${objectRef}`)
    url.searchParams.set("expires", String(Math.floor(expiresAt.getTime() / 1000)))
    url.searchParams.set("response-content-type", normalizeMediaType(input.mediaType))
    url.searchParams.set("response-content-disposition", "attachment")
    url.searchParams.set("response-cache-control", "private, no-store")
    return { url: url.toString(), method: "GET", expiresAt }
  }

  async deleteUpload(input: ObjectStoreDeleteUploadInput): Promise<void> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("object-store delete aborted")
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    this.objects.delete(objectRef)
    this.signedConstraints.delete(objectRef)
  }

  async cleanupExpiredUploads(input: ObjectStoreCleanupInput = {}): Promise<ObjectStoreCleanupResult> {
    const now = input.now ?? this.now()
    const limit = input.limit === undefined ? Number.MAX_SAFE_INTEGER : validateCleanupLimit(input.limit)
    const candidates = input.uploads ?? []
    let examined = 0
    let deleted = 0
    for (const candidate of candidates) {
      if (examined >= limit) break
      examined += 1
      if (candidate.expiresAt.getTime() > now.getTime()) continue
      await this.deleteUpload({ tenantId: candidate.tenantId, objectRef: candidate.objectRef })
      deleted += 1
    }
    return { examined, deleted }
  }

  async initiateMultipartUpload(
    input: ObjectStoreInitiateMultipartUploadInput,
  ): Promise<ObjectStoreMultipartUpload> {
    const expected = validateMultipartUploadInput(input, this.validation)
    const signedAt = this.now()
    const expiresInSeconds = multipartSigningExpiry(input.expiresInSeconds ?? this.defaultExpirySeconds, signedAt, input.sessionExpiresAt)
    const objectRef = multipartObjectRefFor(MEMORY_KEY_SECRET, input.tenantId, input.principalId, input.uploadId, randomUUID())
    const partCount = multipartPartCount(expected.contentLength, MULTIPART_PART_SIZE_BYTES)
    const multipartUploadId = randomUUID()
    this.multipartUploads.set(multipartUploadId, {
      objectRef,
      mediaType: expected.mediaType,
      contentLength: expected.contentLength,
      parts: new Map(),
    })
    const parts = Array.from({ length: partCount }, (_unused, index) => {
      const partNumber = index + 1
      return { partNumber, uploadUrl: `memory://upload-part/${multipartUploadId}/${partNumber}` }
    })
    return {
      uploadId: input.uploadId,
      objectRef,
      multipartUploadId,
      partSizeBytes: MULTIPART_PART_SIZE_BYTES,
      parts,
      expiresAt: new Date(signedAt.getTime() + expiresInSeconds * 1000),
      requiredHeaders: { "content-type": expected.mediaType },
    }
  }

  async resignMultipartUploadParts(input: ObjectStoreResignMultipartUploadPartsInput): Promise<ObjectStoreMultipartPartUrls> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const expected = validateResignMultipartUploadInput(input, this.validation)
    const signedAt = this.now()
    const ttl = multipartSigningExpiry(input.expiresInSeconds ?? this.defaultExpirySeconds, signedAt, input.sessionExpiresAt)
    const session = this.multipartUploads.get(input.multipartUploadId)
    if (session === undefined || session.objectRef !== objectRef) throw uploadConflict("multipart session is no longer open")
    if (session.mediaType !== expected.mediaType || session.contentLength !== expected.contentLength) {
      throw uploadConflict("multipart declaration differs from initiation")
    }
    return {
      parts: input.partNumbers.filter((part) => !session.parts.has(part)).map((partNumber) => ({
        partNumber, uploadUrl: `memory://upload-part/${input.multipartUploadId}/${partNumber}?signed_at=${signedAt.getTime()}`,
      })),
      expiresAt: new Date(signedAt.getTime() + ttl * 1_000),
      requiredHeaders: { "content-type": expected.mediaType },
      received: input.partNumbers.flatMap((partNumber) => {
        const bytes = session.parts.get(partNumber)
        return bytes === undefined ? [] : [{ partNumber, eTag: createHash("sha256").update(bytes).digest("hex") }]
      }),
    }
  }

  /** Test seam: stands in for the client's `UploadPart` and supplies the bytes of one part. */
  async putMultipartPart(input: MemoryPutMultipartPartInput): Promise<{ readonly eTag: string }> {
    const session = this.multipartUploads.get(input.multipartUploadId)
    if (session === undefined) throw uploadNotFound(input.multipartUploadId)
    // On real S3 each part URL has that part's length signed in, and a PUT with a different length is rejected
    // (`s3.ts`).
    const partCount = multipartPartCount(session.contentLength, MULTIPART_PART_SIZE_BYTES)
    if (!Number.isSafeInteger(input.partNumber) || input.partNumber < 1 || input.partNumber > partCount) {
      throw invalidUpload(`part ${input.partNumber} was never signed`, "parts")
    }
    const expectedLength = multipartPartLength(session.contentLength, MULTIPART_PART_SIZE_BYTES, input.partNumber)
    if (input.bytes.byteLength !== expectedLength) throw uploadSizeMismatch(expectedLength, input.bytes.byteLength)
    session.parts.set(input.partNumber, Uint8Array.from(input.bytes))
    return { eTag: createHash("sha256").update(input.bytes).digest("hex") }
  }

  async completeMultipartUpload(
    input: ObjectStoreCompleteMultipartUploadInput,
  ): Promise<ObjectStoreCompletedUpload> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    const expected = validateCompleteInput(
      input.expectedMediaType,
      input.expectedContentLength,
      undefined,
      this.validation,
    )
    if (input.parts.length === 0) throw invalidUpload("multipart completion requires at least one part", "parts")
    const session = this.multipartUploads.get(input.multipartUploadId)
    if (session === undefined) {
      // The session is already consumed: the previous merge succeeded but its response or the following database write
      // was lost (same recovery path as `s3.ts`). If an object with matching length and type exists, accept it.
      const stored = this.objects.get(objectRef)
      if (stored !== undefined && stored.bytes.byteLength === expected.contentLength && stored.mediaType === expected.mediaType) {
        return { objectRef, mediaType: expected.mediaType, contentLength: expected.contentLength, checksumSha256: undefined }
      }
      throw uploadNotFound(objectRef)
    }
    if (session.objectRef !== objectRef) throw uploadNotFound(objectRef)
    const sortedParts = [...input.parts].sort((left, right) => left.partNumber - right.partNumber)
    const chunks: Uint8Array[] = []
    for (const part of sortedParts) {
      const bytes = session.parts.get(part.partNumber)
      if (bytes === undefined) throw invalidUpload(`part ${part.partNumber} was never uploaded`, "parts")
      // As on real S3: the merge checks each part's declared ETag against the bytes received and rejects the whole
      // request on a mismatch (`InvalidPart` on a real provider). `putMultipartPart` defines the ETag as the sha256 hex
      // of the part bytes; recompute it here the same way.
      const actualETag = createHash("sha256").update(bytes).digest("hex")
      if (part.eTag !== actualETag) throw uploadIntegrityMismatch()
      chunks.push(bytes)
    }
    const assembled = Buffer.concat(chunks)
    if (assembled.byteLength !== expected.contentLength) {
      throw invalidUpload("assembled multipart object length does not match the declared length", "content_length")
    }
    this.objects.set(objectRef, {
      bytes: Uint8Array.from(assembled),
      mediaType: session.mediaType,
      checksumSha256: createHash("sha256").update(assembled).digest("base64"),
    })
    this.multipartUploads.delete(input.multipartUploadId)
    return { objectRef, mediaType: expected.mediaType, contentLength: assembled.byteLength, checksumSha256: undefined }
  }

  /**
   * Same shape as the S3 implementation: open a session, buffer 8 MiB parts, and store the whole object on merge. The
   * part size does not matter here; tests care whether the session is open or closed (`openServerObjectCount`) and
   * whether the merged bytes are right.
   */
  async openServerObjectWriter(input: ObjectStoreServerObjectInput): Promise<ObjectStoreServerObjectWriter> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("server object write aborted")
    const mediaType = normalizeMediaType(input.mediaType)
    const objectRef = serverObjectRefFor(MEMORY_KEY_SECRET, input.tenantId, input.objectId)
    const uploadId = randomUUID()
    const session: PendingServerObject = { objectRef, mediaType, parts: [] }
    this.serverObjects.set(uploadId, session)
    const objects = this.objects
    const sessions = this.serverObjects
    const live = (): PendingServerObject => {
      if (input.signal?.aborted) throw input.signal.reason ?? new Error("server object write aborted")
      const current = sessions.get(uploadId)
      if (current === undefined) throw uploadNotFound(uploadId)
      return current
    }
    return {
      objectRef,
      uploadId,
      write: async (chunk) => {
        live().parts.push(Uint8Array.from(chunk))
      },
      complete: async () => {
        const assembled = Buffer.concat(live().parts)
        objects.set(objectRef, {
          bytes: Uint8Array.from(assembled), mediaType, checksumSha256: createHash("sha256").update(assembled).digest("base64"),
        })
        sessions.delete(uploadId)
        return { contentLength: assembled.byteLength }
      },
      abort: async () => {
        sessions.delete(uploadId)
      },
    }
  }

  async abortServerObject(input: ObjectStoreAbortServerObjectInput): Promise<void> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("server object abort interrupted")
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    this.serverObjects.delete(input.uploadId)
    this.objects.delete(objectRef)
  }

  /**
   * Test seam: the number of server-side write sessions still open (the next executor must close them after a crash).
   */
  openServerObjectCount(): number {
    return this.serverObjects.size
  }

  /** Test seam: the number of objects in the store. */
  objectCount(): number {
    return this.objects.size
  }

  /** Test seam: whether this object is in the store. */
  hasObject(objectRef: string): boolean {
    return this.objects.has(objectRef)
  }

  async abortMultipartUpload(input: ObjectStoreAbortMultipartUploadInput): Promise<void> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("multipart abort interrupted")
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(MEMORY_KEY_SECRET, input.tenantId, objectRef)
    this.multipartUploads.delete(input.multipartUploadId)
  }
}

export function createMemoryObjectStore(options: MemoryObjectStoreOptions = {}): MemoryObjectStore {
  return new MemoryObjectStore(options)
}
