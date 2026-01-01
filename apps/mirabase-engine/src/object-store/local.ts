import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

import type { TenantId } from "../access/auth/model.js"
import {
  invalidUpload,
  ObjectStoreError,
  ObjectStoreUnavailableError,
  objectStoreRequestFailed,
  uploadConflict,
  uploadExpired,
  uploadIntegrityMismatch,
  uploadMediaTypeMismatch,
  uploadNotFound,
  uploadSizeMismatch,
  uploadTooLarge,
} from "./errors.js"
import type {
  ObjectStore,
  ObjectStoreAbortMultipartUploadInput,
  ObjectStoreAbortServerObjectInput,
  ObjectStoreByteRange,
  ObjectStoreCleanupInput,
  ObjectStoreCleanupResult,
  ObjectStoreCompleteMultipartUploadInput,
  ObjectStoreCompleteUploadInput,
  ObjectStoreCompletedUpload,
  ObjectStoreDeleteUploadInput,
  ObjectStoreDownload,
  ObjectStoreInitiateMultipartUploadInput,
  ObjectStoreInitiateUploadInput,
  ObjectStoreMultipartPartUrls,
  ObjectStoreMultipartUpload,
  ObjectStoreObjectStream,
  ObjectStorePresignDownloadInput,
  ObjectStorePutObjectInput,
  ObjectStoreReadObjectInput,
  ObjectStoreResignMultipartUploadPartsInput,
  ObjectStoreServerObjectInput,
  ObjectStoreServerObjectWriter,
  ObjectStoreStreamObjectInput,
  ObjectStoreUpload,
} from "./port.js"
import {
  assertObjectRefBelongsToTenant,
  captureObjectRefFor,
  multipartObjectRefFor,
  objectRefFor,
  serverObjectRefFor,
  validateObjectRef,
} from "./s3-support.js"
import {
  DEFAULT_OBJECT_STORE_EXPIRY_SECONDS,
  MULTIPART_PART_SIZE_BYTES,
  multipartPartCount,
  multipartPartLength,
  multipartSigningExpiry,
  normalizeMediaType,
  type ObjectStoreValidationOptions,
  requiredUploadHeaders,
  uploadByteLimit,
  validateCleanupLimit,
  validateCompleteInput,
  validateExpirySeconds,
  validateMultipartUploadInput,
  validateResignMultipartUploadInput,
  validateUploadInput,
} from "./validation.js"
import { withoutTrailingSlashes } from "../requests/developer-public-url.js"

/** Path prefix of the routes that serve this store's signed URLs (`local-routes.ts`). */
export const LOCAL_OBJECT_ROUTE_PREFIX = "/local-objects"

export type LocalObjectStoreOptions = ObjectStoreValidationOptions & {
  /** Directory that holds every object. Created on first use; must be on a volume that outlives the process. */
  readonly root: string
  /** HMAC secret for object key derivation and URL signing. Same role as the S3 driver's key secret. */
  readonly keySecret: string
  /**
   * Base URL clients reach this engine at. Signed upload and download URLs point back at the engine itself
   * (`<publicBaseUrl>/local-objects/...`), because there is no separate storage service to hand the client to.
   */
  readonly publicBaseUrl: string
  readonly now?: () => Date
  readonly defaultExpirySeconds?: number
}

type ObjectMeta = {
  readonly mediaType: string
  readonly contentLength: number
  /** Base64 SHA-256 of the stored bytes, computed while they were written. */
  readonly checksumSha256: string
}

type MultipartSession = {
  readonly objectRef: string
  readonly mediaType: string
  readonly contentLength: number
}

/** What a signed URL authorizes. Field names are short because the payload travels in the URL. */
type SignedGrant =
  | { readonly k: "d"; readonly r: string; readonly e: number; readonly m: string }
  | { readonly k: "u"; readonly r: string; readonly e: number; readonly m: string; readonly l: number; readonly c?: string }
  | { readonly k: "p"; readonly r: string; readonly e: number; readonly m: string; readonly l: number; readonly s: string; readonly n: number }

export type LocalSignedUploadInput = {
  readonly token: string
  readonly contentType: string | undefined
  readonly contentLength: string | undefined
  readonly checksumSha256: string | undefined
  readonly body: ReadableStream<Uint8Array> | null
  readonly signal?: AbortSignal
}

export type LocalSignedDownload = ObjectStoreObjectStream & { readonly mediaType: string }

/** Object references this store accepts as file names: exactly the keys `s3-support.ts` derives. */
const OBJECT_REF_PATTERN = /^t\/[0-9a-f]{32}\/[ucx]\/[0-9a-f]{2}\/[0-9a-f]{64}$/u
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

/**
 * Object store on a local directory, for deployments that run on one machine and want no separate storage service
 * (`MIRABASE_OBJECT_STORE_DRIVER=local`).
 *
 * It keeps the invariants of the S3 driver: object keys are derived with the same HMAC functions, a reference outside
 * the caller's tenant prefix is `upload_not_found`, limits are checked before bytes are read, and every write is
 * complete or absent (bytes go to a staging file, are flushed, and are renamed into place).
 *
 * All state is on disk and none in the process: the pending-upload ledger is in the database, multipart sessions are
 * directories, and signed URLs carry their own constraints. Several processes may therefore share one directory, but
 * the directory is one disk on one machine: there is no replication and no cross-machine access. For more than one
 * machine use the S3 driver.
 *
 * Signed URLs point back at the engine (`local-routes.ts` serves them). A URL is a capability for one object, one
 * operation and a few minutes; it is signed with a key derived from the key secret, so it cannot be forged or extended.
 */
export class LocalObjectStore implements ObjectStore {
  private readonly objectsDir: string
  private readonly stagingDir: string
  private readonly multipartDir: string
  private readonly serverDir: string
  private readonly keySecret: string
  private readonly urlKey: Buffer
  private readonly publicBaseUrl: string
  private readonly now: () => Date
  private readonly validation: ObjectStoreValidationOptions
  private readonly defaultExpirySeconds: number

  constructor(options: LocalObjectStoreOptions) {
    if (options.keySecret.trim().length === 0) {
      throw new ObjectStoreUnavailableError("object storage key-derivation secret is required")
    }
    if (options.root.trim().length === 0) throw new ObjectStoreUnavailableError("object storage directory is required")
    const root = resolve(options.root)
    this.objectsDir = join(root, "objects")
    this.stagingDir = join(root, "staging")
    this.multipartDir = join(root, "multipart")
    this.serverDir = join(root, "server")
    this.keySecret = options.keySecret
    // A separate key for URLs: a signed URL must not double as, or help derive, an object key.
    this.urlKey = createHmac("sha256", options.keySecret).update("local-object-store\0url-signing", "utf8").digest()
    this.publicBaseUrl = validatePublicBaseUrl(options.publicBaseUrl)
    this.now = options.now ?? (() => new Date())
    this.validation = {
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.allowedMediaTypes === undefined ? {} : { allowedMediaTypes: [...options.allowedMediaTypes] }),
    }
    this.defaultExpirySeconds = validateExpirySeconds(options.defaultExpirySeconds ?? DEFAULT_OBJECT_STORE_EXPIRY_SECONDS)
  }

  async initiateUpload(input: ObjectStoreInitiateUploadInput): Promise<ObjectStoreUpload> {
    const expected = validateUploadInput(input, this.validation)
    const expiresInSeconds = validateExpirySeconds(input.expiresInSeconds ?? this.defaultExpirySeconds)
    const signedAt = this.now()
    const objectRef = objectRefFor(this.keySecret, input.tenantId, input.principalId, input.uploadId)
    const expiresAt = new Date(signedAt.getTime() + expiresInSeconds * 1000)
    return {
      uploadId: input.uploadId,
      objectRef,
      uploadUrl: this.signedUrl({
        k: "u", r: objectRef, e: epochSeconds(expiresAt), m: expected.mediaType, l: expected.contentLength,
        ...(expected.checksumSha256 === undefined ? {} : { c: expected.checksumSha256 }),
      }),
      method: "PUT",
      expiresAt,
      requiredHeaders: requiredUploadHeaders(expected),
    }
  }

  /** Reads the metadata written with the object; the bytes are not read again. */
  async completeUpload(input: ObjectStoreCompleteUploadInput): Promise<ObjectStoreCompletedUpload> {
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    const expected = validateCompleteInput(
      input.expectedMediaType, input.expectedContentLength, input.expectedChecksumSha256, this.validation,
    )
    const meta = await this.readMeta(objectRef)
    if (meta.contentLength !== expected.contentLength) throw uploadSizeMismatch(expected.contentLength, meta.contentLength)
    if (meta.mediaType !== expected.mediaType) throw uploadMediaTypeMismatch(expected.mediaType, meta.mediaType)
    if (expected.checksumSha256 !== undefined && meta.checksumSha256 !== expected.checksumSha256) throw uploadIntegrityMismatch()
    return { objectRef, mediaType: meta.mediaType, contentLength: meta.contentLength, checksumSha256: meta.checksumSha256 }
  }

  objectRefFor(input: { readonly tenantId: TenantId; readonly objectId: string }): string {
    return captureObjectRefFor(this.keySecret, input.tenantId, input.objectId)
  }

  async putObject(input: ObjectStorePutObjectInput): Promise<string> {
    const mediaType = normalizeMediaType(input.mediaType)
    const maxBytes = uploadByteLimit("", mediaType, this.validation.maxBytes)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || input.body.byteLength > maxBytes) {
      throw uploadTooLarge("object exceeds the configured size limit")
    }
    const objectRef = captureObjectRefFor(this.keySecret, input.tenantId, input.objectId)
    await this.io(async () => {
      const staged = await this.stagingFile()
      try {
        await writeDurably(staged, input.body)
        await this.publish(staged, objectRef, {
          mediaType, contentLength: input.body.byteLength, checksumSha256: createHash("sha256").update(input.body).digest("base64"),
        })
      } finally {
        await rm(staged, { force: true })
      }
    })
    return objectRef
  }

  async readObject(input: ObjectStoreReadObjectInput): Promise<Uint8Array> {
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    if (input.maxBytes !== undefined && (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0)) {
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    const meta = await this.readMeta(objectRef)
    const typeLimit = uploadByteLimit("", meta.mediaType, this.validation.maxBytes)
    const maxBytes = Math.min(typeLimit, input.maxBytes ?? typeLimit)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || meta.contentLength > maxBytes) {
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    const bytes = await this.io(() => readFile(this.objectPath(objectRef)), objectRef)
    if (bytes.byteLength !== meta.contentLength) throw objectStoreRequestFailed(new Error("stored object length differs from its metadata"))
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  async streamObject(input: ObjectStoreStreamObjectInput): Promise<ObjectStoreObjectStream> {
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    return this.openStream(objectRef, input.range, input.signal)
  }

  async presignDownload(input: ObjectStorePresignDownloadInput): Promise<ObjectStoreDownload> {
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    const expiresInSeconds = validateExpirySeconds(input.expiresInSeconds)
    const expiresAt = new Date(this.now().getTime() + expiresInSeconds * 1000)
    return {
      url: this.signedUrl({ k: "d", r: objectRef, e: epochSeconds(expiresAt), m: normalizeMediaType(input.mediaType) }),
      method: "GET",
      expiresAt,
    }
  }

  async deleteUpload(input: ObjectStoreDeleteUploadInput): Promise<void> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("object-store delete aborted")
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    // A missing object is not a failure: cleanup replays the same candidates.
    await this.io(async () => {
      await rm(this.objectPath(objectRef), { force: true })
      await rm(this.metaPath(objectRef), { force: true })
    })
  }

  async cleanupExpiredUploads(input: ObjectStoreCleanupInput = {}): Promise<ObjectStoreCleanupResult> {
    const now = input.now ?? this.now()
    const limit = input.limit === undefined ? Number.MAX_SAFE_INTEGER : validateCleanupLimit(input.limit)
    let examined = 0
    let deleted = 0
    for (const candidate of input.uploads ?? []) {
      if (examined >= limit) break
      examined += 1
      if (candidate.expiresAt.getTime() > now.getTime()) continue
      await this.deleteUpload({ tenantId: candidate.tenantId, objectRef: candidate.objectRef })
      deleted += 1
    }
    return { examined, deleted }
  }

  async initiateMultipartUpload(input: ObjectStoreInitiateMultipartUploadInput): Promise<ObjectStoreMultipartUpload> {
    const expected = validateMultipartUploadInput(input, this.validation)
    const signedAt = this.now()
    const expiresInSeconds = multipartSigningExpiry(input.expiresInSeconds ?? this.defaultExpirySeconds, signedAt, input.sessionExpiresAt)
    const objectRef = multipartObjectRefFor(this.keySecret, input.tenantId, input.principalId, input.uploadId, randomUUID())
    const multipartUploadId = randomUUID()
    const session: MultipartSession = { objectRef, mediaType: expected.mediaType, contentLength: expected.contentLength }
    await this.io(async () => {
      await mkdir(this.sessionDir(multipartUploadId), { recursive: true })
      await writeDurably(join(this.sessionDir(multipartUploadId), "session.json"), Buffer.from(JSON.stringify(session), "utf8"))
    })
    const expiresAt = new Date(signedAt.getTime() + expiresInSeconds * 1000)
    const partCount = multipartPartCount(expected.contentLength, MULTIPART_PART_SIZE_BYTES)
    return {
      uploadId: input.uploadId,
      objectRef,
      multipartUploadId,
      partSizeBytes: MULTIPART_PART_SIZE_BYTES,
      parts: Array.from({ length: partCount }, (_unused, index) => this.partTarget(session, multipartUploadId, index + 1, expiresAt)),
      expiresAt,
      requiredHeaders: { "content-type": expected.mediaType },
    }
  }

  async resignMultipartUploadParts(input: ObjectStoreResignMultipartUploadPartsInput): Promise<ObjectStoreMultipartPartUrls> {
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    const expected = validateResignMultipartUploadInput(input, this.validation)
    const signedAt = this.now()
    const ttl = multipartSigningExpiry(input.expiresInSeconds ?? this.defaultExpirySeconds, signedAt, input.sessionExpiresAt)
    const session = await this.readSession(input.multipartUploadId)
    if (session === undefined || session.objectRef !== objectRef) throw uploadConflict("multipart session is no longer open")
    if (session.mediaType !== expected.mediaType || session.contentLength !== expected.contentLength) {
      throw uploadConflict("multipart declaration differs from initiation")
    }
    const expiresAt = new Date(signedAt.getTime() + ttl * 1000)
    const received: { partNumber: number; eTag: string }[] = []
    const parts: { partNumber: number; uploadUrl: string }[] = []
    for (const partNumber of input.partNumbers) {
      const eTag = await this.readPartETag(input.multipartUploadId, partNumber)
      if (eTag === undefined) parts.push(this.partTarget(session, input.multipartUploadId, partNumber, expiresAt))
      else received.push({ partNumber, eTag })
    }
    return { parts, expiresAt, requiredHeaders: { "content-type": expected.mediaType }, received }
  }

  async completeMultipartUpload(input: ObjectStoreCompleteMultipartUploadInput): Promise<ObjectStoreCompletedUpload> {
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    const expected = validateCompleteInput(input.expectedMediaType, input.expectedContentLength, undefined, this.validation)
    if (input.parts.length === 0) throw invalidUpload("multipart completion requires at least one part", "parts")
    const session = await this.readSession(input.multipartUploadId)
    if (session === undefined) {
      // The session is gone: an earlier merge succeeded but its response, or the database write after it, was lost.
      // An object of the declared length and type is that merge's result.
      const meta = await this.readMeta(objectRef)
      if (meta.contentLength === expected.contentLength && meta.mediaType === expected.mediaType) {
        return { objectRef, mediaType: expected.mediaType, contentLength: expected.contentLength, checksumSha256: undefined }
      }
      throw uploadNotFound(objectRef)
    }
    if (session.objectRef !== objectRef) throw uploadNotFound(objectRef)
    const sorted = [...input.parts].sort((left, right) => left.partNumber - right.partNumber)
    const dir = this.sessionDir(input.multipartUploadId)
    for (const part of sorted) {
      const stored = await this.readPartETag(input.multipartUploadId, part.partNumber)
      if (stored === undefined) throw invalidUpload(`part ${part.partNumber} was never uploaded`, "parts")
      if (unquoteETag(part.eTag) !== stored) throw uploadIntegrityMismatch()
    }
    const contentLength = await this.io(async () => {
      const staged = await this.stagingFile()
      try {
        const hash = createHash("sha256")
        let total = 0
        const out = await open(staged, "w")
        try {
          for (const part of sorted) {
            for await (const chunk of createReadStream(join(dir, partFileName(part.partNumber)))) {
              const bytes = chunk as Buffer
              hash.update(bytes)
              total += bytes.byteLength
              await out.write(bytes)
            }
          }
          await out.sync()
        } finally {
          await out.close()
        }
        if (total !== expected.contentLength) {
          throw invalidUpload("assembled multipart object length does not match the declared length", "content_length")
        }
        await this.publish(staged, objectRef, { mediaType: session.mediaType, contentLength: total, checksumSha256: hash.digest("base64") })
        return total
      } finally {
        await rm(staged, { force: true })
      }
    })
    await this.io(() => rm(dir, { recursive: true, force: true }))
    return { objectRef, mediaType: expected.mediaType, contentLength, checksumSha256: undefined }
  }

  async abortMultipartUpload(input: ObjectStoreAbortMultipartUploadInput): Promise<void> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("multipart abort interrupted")
    this.ownedRef(input.tenantId, input.objectRef)
    if (!SESSION_ID_PATTERN.test(input.multipartUploadId)) return
    await this.io(() => rm(this.sessionDir(input.multipartUploadId), { recursive: true, force: true }))
  }

  async openServerObjectWriter(input: ObjectStoreServerObjectInput): Promise<ObjectStoreServerObjectWriter> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("server object write aborted")
    const mediaType = normalizeMediaType(input.mediaType)
    const objectRef = serverObjectRefFor(this.keySecret, input.tenantId, input.objectId)
    const uploadId = randomUUID()
    const staged = join(this.serverDir, uploadId)
    const handle = await this.io(async () => {
      await mkdir(this.serverDir, { recursive: true })
      return open(staged, "wx")
    })
    const hash = createHash("sha256")
    let contentLength = 0
    let closed = false
    const live = (): void => {
      if (input.signal?.aborted) throw input.signal.reason ?? new Error("server object write aborted")
      if (closed) throw uploadNotFound(uploadId)
    }
    return {
      objectRef,
      uploadId,
      write: async (chunk) => {
        live()
        hash.update(chunk)
        contentLength += chunk.byteLength
        await this.io(() => handle.write(chunk))
      },
      complete: async () => {
        live()
        closed = true
        await this.io(async () => {
          try {
            await handle.sync()
          } finally {
            await handle.close()
          }
          await this.publish(staged, objectRef, { mediaType, contentLength, checksumSha256: hash.digest("base64") })
        })
        return { contentLength }
      },
      abort: async () => {
        if (closed) return
        closed = true
        await this.io(async () => {
          await handle.close()
          await rm(staged, { force: true })
        })
      },
    }
  }

  async abortServerObject(input: ObjectStoreAbortServerObjectInput): Promise<void> {
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("server object abort interrupted")
    const objectRef = this.ownedRef(input.tenantId, input.objectRef)
    await this.io(async () => {
      if (SESSION_ID_PATTERN.test(input.uploadId)) await rm(join(this.serverDir, input.uploadId), { force: true })
      await rm(this.objectPath(objectRef), { force: true })
      await rm(this.metaPath(objectRef), { force: true })
    })
  }

  /**
   * Accepts the PUT of a signed upload URL (single object or one part). The constraints come from the signature, not
   * from the request: the request's headers must match them and the bytes must match the signed length and checksum.
   * Returns the part's ETag for a part and nothing for a whole object.
   */
  async acceptSignedUpload(input: LocalSignedUploadInput): Promise<{ readonly eTag?: string }> {
    const grant = this.verify(input.token)
    if (grant.k !== "u" && grant.k !== "p") throw uploadNotFound("signed upload")
    if (input.contentType === undefined || normalizeMediaType(input.contentType) !== grant.m) {
      throw uploadMediaTypeMismatch(grant.m, input.contentType === undefined ? "missing" : normalizeMediaType(input.contentType))
    }
    if (input.contentLength !== undefined && input.contentLength !== String(grant.l)) {
      throw uploadSizeMismatch(grant.l, Number(input.contentLength))
    }
    if (grant.k === "u" && grant.c !== undefined && input.checksumSha256 !== grant.c) throw uploadIntegrityMismatch()
    if (input.body === null) throw uploadSizeMismatch(grant.l, 0)
    const body = input.body
    if (grant.k === "p") {
      const session = await this.readSession(grant.s)
      if (session === undefined || session.objectRef !== grant.r) throw uploadNotFound("multipart session")
    }
    return this.io(async () => {
      const staged = await this.stagingFile()
      try {
        const received = await receiveBounded(body, staged, grant.l, input.signal)
        if (grant.k === "u") {
          if (grant.c !== undefined && received.sha256Base64 !== grant.c) throw uploadIntegrityMismatch()
          await this.publish(staged, grant.r, { mediaType: grant.m, contentLength: grant.l, checksumSha256: received.sha256Base64 })
          return {}
        }
        const dir = this.sessionDir(grant.s)
        // The session may have been aborted while the bytes arrived; do not recreate its directory.
        if (await this.readSession(grant.s) === undefined) throw uploadNotFound("multipart session")
        await rename(staged, join(dir, partFileName(grant.n)))
        await writeDurably(join(dir, `${partFileName(grant.n)}.etag`), Buffer.from(received.sha256Hex, "utf8"))
        return { eTag: received.sha256Hex }
      } finally {
        await rm(staged, { force: true })
      }
    })
  }

  /** Opens the object a signed download URL names. Missing objects answer `upload_not_found`, as the URL itself would. */
  async openSignedDownload(token: string, range?: ObjectStoreByteRange, signal?: AbortSignal): Promise<LocalSignedDownload> {
    const grant = this.verify(token)
    if (grant.k !== "d") throw uploadNotFound("signed download")
    const stream = await this.openStream(grant.r, range, signal)
    // The media type signed into the URL wins over the stored one, as `response-content-type` does on S3.
    return { ...stream, mediaType: grant.m }
  }

  private async openStream(objectRef: string, range: ObjectStoreByteRange | undefined, signal: AbortSignal | undefined): Promise<ObjectStoreObjectStream> {
    const meta = await this.readMeta(objectRef)
    const maxBytes = uploadByteLimit("", meta.mediaType, this.validation.maxBytes)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || meta.contentLength > maxBytes) {
      throw uploadTooLarge(`object exceeds the ${maxBytes}-byte read limit`)
    }
    const served = range !== undefined && range.start <= range.end && range.start < meta.contentLength
      ? { start: range.start, end: Math.min(range.end, meta.contentLength - 1) }
      : undefined
    if (meta.contentLength === 0) {
      return { body: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }), contentLength: 0, mediaType: meta.mediaType }
    }
    const source = createReadStream(this.objectPath(objectRef), {
      ...(served === undefined ? {} : { start: served.start, end: served.end }),
      ...(signal === undefined ? {} : { signal }),
    })
    // Surface a failed open (the object vanished between the metadata read and here) as an error of this call.
    await new Promise<void>((resolveOpen, rejectOpen) => {
      source.once("open", () => resolveOpen())
      source.once("error", (error) => rejectOpen(isMissing(error) ? uploadNotFound(objectRef) : objectStoreRequestFailed(error)))
    })
    return {
      body: Readable.toWeb(source) as ReadableStream<Uint8Array>,
      contentLength: meta.contentLength,
      mediaType: meta.mediaType,
      ...(served === undefined ? {} : { range: served }),
    }
  }

  private partTarget(session: MultipartSession, multipartUploadId: string, partNumber: number, expiresAt: Date): { partNumber: number; uploadUrl: string } {
    return {
      partNumber,
      uploadUrl: this.signedUrl({
        k: "p", r: session.objectRef, e: epochSeconds(expiresAt), m: session.mediaType,
        l: multipartPartLength(session.contentLength, MULTIPART_PART_SIZE_BYTES, partNumber), s: multipartUploadId, n: partNumber,
      }),
    }
  }

  private signedUrl(grant: SignedGrant): string {
    const payload = Buffer.from(JSON.stringify(grant), "utf8").toString("base64url")
    const signature = createHmac("sha256", this.urlKey).update(payload, "utf8").digest("base64url")
    return `${this.publicBaseUrl}${LOCAL_OBJECT_ROUTE_PREFIX}/${grant.k}/${payload}.${signature}`
  }

  /** Any failure is `upload_not_found` or `upload_expired`: a caller learns nothing about why a forged token failed. */
  private verify(token: string): SignedGrant {
    const dot = token.indexOf(".")
    if (dot <= 0 || token.length > 4096) throw uploadNotFound("signed url")
    const payload = token.slice(0, dot)
    const given = Buffer.from(token.slice(dot + 1), "base64url")
    const expected = createHmac("sha256", this.urlKey).update(payload, "utf8").digest()
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw uploadNotFound("signed url")
    // Only this process family signs payloads, so a verified payload has the shape `signedUrl` wrote.
    const grant = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SignedGrant
    if (!OBJECT_REF_PATTERN.test(grant.r)) throw uploadNotFound("signed url")
    if (grant.e * 1000 <= this.now().getTime()) throw uploadExpired("signed url")
    return grant
  }

  private ownedRef(tenantId: TenantId, raw: string): string {
    const objectRef = validateObjectRef(raw)
    assertObjectRefBelongsToTenant(this.keySecret, tenantId, objectRef)
    // The reference becomes a file name. Only the keys this layer derives are accepted, so no reference can leave the
    // objects directory.
    if (!OBJECT_REF_PATTERN.test(objectRef)) throw uploadNotFound(objectRef)
    return objectRef
  }

  private objectPath(objectRef: string): string {
    const path = join(this.objectsDir, ...objectRef.split("/"))
    if (!path.startsWith(this.objectsDir + sep)) throw uploadNotFound(objectRef)
    return path
  }

  private metaPath(objectRef: string): string {
    return `${this.objectPath(objectRef)}.meta`
  }

  private sessionDir(multipartUploadId: string): string {
    if (!SESSION_ID_PATTERN.test(multipartUploadId)) throw uploadNotFound(multipartUploadId)
    return join(this.multipartDir, multipartUploadId)
  }

  private async stagingFile(): Promise<string> {
    await mkdir(this.stagingDir, { recursive: true })
    return join(this.stagingDir, randomUUID())
  }

  /**
   * Moves staged bytes into place. The metadata is written first: a reader looks for metadata before bytes, and
   * metadata without bytes reads as "not found", while bytes without metadata would be an object of unknown type.
   */
  private async publish(staged: string, objectRef: string, meta: ObjectMeta): Promise<void> {
    const target = this.objectPath(objectRef)
    await mkdir(dirname(target), { recursive: true })
    const stagedMeta = await this.stagingFile()
    await writeDurably(stagedMeta, Buffer.from(JSON.stringify(meta), "utf8"))
    await rename(staged, target)
    await rename(stagedMeta, this.metaPath(objectRef))
  }

  private async readMeta(objectRef: string): Promise<ObjectMeta> {
    let raw: string
    try {
      raw = await readFile(this.metaPath(objectRef), "utf8")
      await stat(this.objectPath(objectRef))
    } catch (error) {
      if (isMissing(error)) throw uploadNotFound(objectRef)
      throw objectStoreRequestFailed(error)
    }
    return JSON.parse(raw) as ObjectMeta
  }

  private async readSession(multipartUploadId: string): Promise<MultipartSession | undefined> {
    if (!SESSION_ID_PATTERN.test(multipartUploadId)) return undefined
    try {
      return JSON.parse(await readFile(join(this.sessionDir(multipartUploadId), "session.json"), "utf8")) as MultipartSession
    } catch (error) {
      if (isMissing(error)) return undefined
      throw objectStoreRequestFailed(error)
    }
  }

  private async readPartETag(multipartUploadId: string, partNumber: number): Promise<string | undefined> {
    if (!Number.isSafeInteger(partNumber) || partNumber < 1) return undefined
    try {
      return await readFile(join(this.sessionDir(multipartUploadId), `${partFileName(partNumber)}.etag`), "utf8")
    } catch (error) {
      if (isMissing(error)) return undefined
      throw objectStoreRequestFailed(error)
    }
  }

  /** Test seam and operator aid: the number of open multipart sessions on disk. */
  async openMultipartSessionCount(): Promise<number> {
    try {
      return (await readdir(this.multipartDir)).length
    } catch (error) {
      if (isMissing(error)) return 0
      throw error
    }
  }

  /** File-system failures surface as `object_store_request_failed` (503), like a failed provider call. */
  private async io<T>(action: () => Promise<T>, missingRef?: string): Promise<T> {
    try {
      return await action()
    } catch (error) {
      if (error instanceof ObjectStoreError) throw error
      if (missingRef !== undefined && isMissing(error)) throw uploadNotFound(missingRef)
      throw objectStoreRequestFailed(error)
    }
  }
}

export function createLocalObjectStore(options: LocalObjectStoreOptions): LocalObjectStore {
  return new LocalObjectStore(options)
}

function validatePublicBaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ObjectStoreUnavailableError("the local object store needs an absolute http(s) public base URL")
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.search !== "" || url.hash !== "") {
    throw new ObjectStoreUnavailableError("the local object store needs an http(s) public base URL without credentials, query or fragment")
  }
  return `${url.origin}${withoutTrailingSlashes(url.pathname)}`
}

function epochSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000)
}

function partFileName(partNumber: number): string {
  return `part-${String(partNumber).padStart(5, "0")}`
}

/** Clients echo the `ETag` response header, which is quoted on the wire. */
function unquoteETag(eTag: string): string {
  return eTag.replace(/^"(.*)"$/u, "$1")
}

function isMissing(error: unknown): boolean {
  return (error as { readonly code?: unknown } | null)?.code === "ENOENT"
}

async function writeDurably(path: string, bytes: Uint8Array): Promise<void> {
  await writeFile(path, bytes, { flag: "w" })
  const handle = await open(path, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Streams a request body to a file, stopping as soon as it exceeds the signed length. Returns the digests of exactly
 * the bytes written; a body of another length is `upload_size_mismatch`.
 */
async function receiveBounded(
  body: ReadableStream<Uint8Array>,
  path: string,
  expectedLength: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly sha256Base64: string; readonly sha256Hex: string }> {
  const hash = createHash("sha256")
  let received = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength
      if (received > expectedLength) {
        callback(uploadSizeMismatch(expectedLength, received))
        return
      }
      hash.update(chunk)
      callback(null, chunk)
    },
  })
  const file = createWriteStream(path, { flags: "wx" })
  await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), meter, file, ...(signal === undefined ? [] : [{ signal }]) as [])
  if (received !== expectedLength) throw uploadSizeMismatch(expectedLength, received)
  const handle = await open(path, "r")
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  const digest = hash.digest()
  return { sha256Base64: digest.toString("base64"), sha256Hex: digest.toString("hex") }
}
