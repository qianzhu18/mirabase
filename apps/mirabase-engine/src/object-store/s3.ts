import { createHash, randomUUID } from "node:crypto"

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type GetObjectCommandOutput,
  type HeadObjectCommandOutput,
  type S3ClientConfig,
} from "@aws-sdk/client-s3"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"

import type { TenantId } from "../access/auth/model.js"

import {
  ObjectStoreError,
  invalidUpload,
  objectStoreRequestFailed,
  objectStreamIntegrityMismatch,
  uploadIntegrityMismatch,
  uploadMediaTypeMismatch,
  uploadTooLarge,
  uploadConflict,
  uploadSizeMismatch,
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
  ObjectStoreByteRange,
  ObjectStoreStreamObjectInput,
  ObjectStoreObjectStream,
  ObjectStoreUpload,
  ObjectStoreAbortServerObjectInput,
  ObjectStoreServerObjectInput,
  ObjectStoreServerObjectWriter,
} from "./port.js"
import {
  DEFAULT_OBJECT_STORE_EXPIRY_SECONDS,
  MAX_MULTIPART_PARTS,
  MULTIPART_PART_SIZE_BYTES,
  SERVER_OBJECT_PART_BYTES,
  multipartPartCount,
  multipartPartLength,
  multipartSigningExpiry,
  validateResignMultipartUploadInput,
  normalizeMediaType,
  requiredUploadHeaders,
  uploadByteLimit,
  type ObjectStoreValidationOptions,
  validateCleanupLimit,
  validateCompleteInput,
  validateExpirySeconds,
  validateMultipartUploadInput,
  validateUploadInput,
} from "./validation.js"
import {
  type S3ConnectionConfig,
  assertObjectRefBelongsToTenant,
  captureObjectRefFor,
  multipartObjectRefFor,
  objectRefFor,
  serverObjectRefFor,
  validateObjectRef,
  validateS3Options,
} from "./s3-support.js"
import { completionOutcomeUncertain, isNotFound, parseContentRange, readBounded, toObjectStoreError } from "./s3-read.js"

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000

/**
 * The only `x-amz-*` header among the upload constraints. The presigner hoists such headers into the query string by
 * default, which must be prevented explicitly.
 */
const CHECKSUM_HEADER = "x-amz-checksum-sha256"

/** Cache header overridden on signed download URLs: for this caller only, with no copy kept at any layer. */
const DOWNLOAD_CACHE_CONTROL = "private, no-store"

export type S3ObjectStoreOptions = ObjectStoreValidationOptions & S3ConnectionConfig & {
  readonly now?: () => Date
  /** Transport double injected by tests. When empty, the SDK's Node handler is used with the timeout below. */
  readonly requestHandler?: S3ClientConfig["requestHandler"]
  readonly requestTimeoutMs?: number
  readonly defaultExpirySeconds?: number
  /**
   * The endpoint clients reach the store at, when it differs from `endpoint` (which the engine itself uses): a store on
   * a private network, published under another name. Signed upload and download URLs are signed for this host. HTTPS.
   */
  readonly publicEndpoint?: string
}

/**
 * S3 protocol adapter. AWS S3 and S3-compatible self-hosted endpoints such as MinIO share this implementation; they
 * differ only in whether `endpoint` and credentials are set explicitly.
 *
 * It holds no in-process state: object references are derived deterministically from (tenant, principal, uploadId) and
 * the ledger of pending uploads is in the database (see the upload ledger). This is a hard constraint: the API runs as
 * multiple instances, and initiate on one instance followed by complete on another is normal, so any in-process map
 * would make the upload unknown to the second instance.
 *
 * The protocol (SigV4, addressing, error parsing) is left to the official SDK. `region` is required and `auto` is
 * rejected because a missing region produces URLs that look valid but that the provider rejects with 403.
 */
export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client
  /** Signs the URLs handed to clients: `client`, or one for `publicEndpoint`. It never sends a request. */
  private readonly signer: S3Client
  private readonly bucket: string
  /** HMAC secret for object key derivation. Unrelated to AWS credentials (see `s3-support.ts`). */
  private readonly keySecret: string
  private readonly now: () => Date
  private readonly validation: ObjectStoreValidationOptions
  private readonly defaultExpirySeconds: number

  constructor(options: S3ObjectStoreOptions) {
    validateS3Options(options)
    this.bucket = options.bucket
    this.keySecret = options.keySecret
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
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
      throw invalidUpload("object store request timeout must be a positive integer")
    }
    const hasStaticCredentials = options.accessKeyId !== undefined && options.secretAccessKey !== undefined
    const clientConfig = (endpoint: string | undefined): S3ClientConfig => ({
      ...(endpoint === undefined ? {} : { endpoint }),
      region: options.region,
      // With neither set, the SDK default credential chain is used (task role, environment, instance metadata), so no
      // static key stays in the process. `validateS3Options` has already checked that they come as a pair.
      ...(hasStaticCredentials
        ? { credentials: { accessKeyId: options.accessKeyId!, secretAccessKey: options.secretAccessKey! } }
        : {}),
      // With an explicit endpoint (MinIO, self-hosted) path-style addressing is the default, since those backends may
      // not support virtual-hosted style. AWS S3 without an endpoint override defaults to virtual-hosted style.
      // Explicit configuration wins in both cases.
      forcePathStyle: options.forcePathStyle ?? options.endpoint !== undefined,
      // No retries. The timeout budget covers one round trip; the SDK default of three attempts would stall a job
      // holding a lease for three times as long. Retrying is for the job and the user, not for a hidden second round
      // trip in the adapter.
      maxAttempts: 1,
      // Never invent a checksum for the caller. The default WHEN_SUPPORTED computes a CRC32 and signs it into the
      // presigned URL when the caller declared none, and the browser's real PUT would then never match.
      requestChecksumCalculation: "WHEN_REQUIRED",
      requestHandler: options.requestHandler
        ?? { requestTimeout: requestTimeoutMs, connectionTimeout: requestTimeoutMs },
    })
    this.client = new S3Client(clientConfig(options.endpoint))
    if (options.publicEndpoint !== undefined) validateS3Options({ ...options, endpoint: options.publicEndpoint })
    // Presigning has its own client: the default response checksum validation makes GetObject carry
    // `x-amz-checksum-mode: ENABLED`, which the presigner hoists into the URL. AWS accepts it; SeaweedFS (the Compose
    // stack) rejects every such download with SignatureDoesNotMatch. A presigned URL is fetched by someone else, so the
    // engine could not validate the checksum anyway. The engine's own reads keep the default validation.
    this.signer = new S3Client({ ...clientConfig(options.publicEndpoint ?? options.endpoint), responseChecksumValidation: "WHEN_REQUIRED" })
  }

  async initiateUpload(input: ObjectStoreInitiateUploadInput): Promise<ObjectStoreUpload> {
    const expected = validateUploadInput(input, this.validation)
    const expiresInSeconds = validateExpirySeconds(input.expiresInSeconds ?? this.defaultExpirySeconds)
    const signedAt = this.now()
    const objectRef = objectRefFor(this.keySecret, input.tenantId, input.principalId, input.uploadId)
    const requiredHeaders = requiredUploadHeaders(expected)
    // The declared constraints (length, MIME, checksum) are signed into the URL, so the provider itself rejects
    // mismatching bytes at PUT time and completion need not download the content to verify integrity.
    //
    // Each of the two sets blocks one presigner default: it treats content-type as unsignable and hoists every
    // `x-amz-*` header into the query string (where it cannot be signed as a header). Without them only content-length
    // would be enforced.
    const uploadUrl = await getSignedUrl(
      this.signer,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectRef,
        ContentType: expected.mediaType,
        ContentLength: expected.contentLength,
        ...(expected.checksumSha256 === undefined ? {} : { ChecksumSHA256: expected.checksumSha256 }),
      }),
      {
        expiresIn: expiresInSeconds,
        signingDate: signedAt,
        signableHeaders: new Set(Object.keys(requiredHeaders)),
        unhoistableHeaders: new Set([CHECKSUM_HEADER]),
      },
    )
    return {
      uploadId: input.uploadId,
      objectRef,
      uploadUrl,
      method: "PUT",
      expiresAt: new Date(signedAt.getTime() + expiresInSeconds * 1000),
      requiredHeaders,
    }
  }

  /**
   * HEAD only. Never GET the content: downloading a user's large upload into the API process would overload the
   * instance and is pointless with multiple instances, since the bytes are for the worker, not this request.
   */
  async completeUpload(input: ObjectStoreCompleteUploadInput): Promise<ObjectStoreCompletedUpload> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    const expected = validateCompleteInput(
      input.expectedMediaType,
      input.expectedContentLength,
      input.expectedChecksumSha256,
      this.validation,
    )
    const head = await this.headObject(objectRef)

    const contentLength = head.ContentLength
    if (contentLength === undefined) {
      throw objectStoreRequestFailed(new Error("object HEAD omitted content-length"))
    }
    if (contentLength !== expected.contentLength) {
      throw uploadSizeMismatch(expected.contentLength, contentLength)
    }

    if (head.ContentType === undefined) throw uploadMediaTypeMismatch(expected.mediaType, "missing")
    const mediaType = normalizeMediaType(head.ContentType)
    if (mediaType !== expected.mediaType) throw uploadMediaTypeMismatch(expected.mediaType, mediaType)

    // The provider returns this header only when the object has a checksum. Compare when present; when absent, do not
    // fall back to downloading and hashing: an upload with a declared checksum was already enforced by the provider at
    // PUT time, so this is a second check, not the only one.
    const checksumSha256 = head.ChecksumSHA256
    if (
      expected.checksumSha256 !== undefined
      && checksumSha256 !== undefined
      && checksumSha256 !== expected.checksumSha256
    ) {
      throw uploadIntegrityMismatch()
    }

    return {
      objectRef,
      mediaType,
      contentLength,
      checksumSha256: checksumSha256 ?? expected.checksumSha256,
    }
  }

  /**
   * Server-side direct write. The bytes are already in hand (the content of a small text capture arrives in the request
   * body), so no URL is signed, no pending ledger row is kept, and one PUT finishes it.
   *
   * The checksum must be signed in: the provider compares it and rejects a mismatch. That is the only proof, without
   * reading back, that what was stored is what this process holds; the L0 path gets the same guarantee from fsync plus
   * rename.
   *
   * The size limit is chosen by MIME and bounded by an explicit `maxBytes`. Small text should be far below it; hitting
   * it means the caller sent something that does not belong on this path, and rejecting now beats exceeding the limit
   * on the read path later.
   */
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
    const checksumSha256 = createHash("sha256").update(input.body).digest("base64")
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: objectRef,
          Body: input.body,
          ContentType: mediaType,
          ContentLength: input.body.byteLength,
          ChecksumSHA256: checksumSha256,
        }),
      )
    } catch (error) {
      throw objectStoreRequestFailed(error)
    }
    return objectRef
  }

  /** Worker only: the original is read into memory at the parse stage. Request handlers must not call this. */
  async readObject(input: ObjectStoreReadObjectInput): Promise<Uint8Array> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    if (input.maxBytes !== undefined && (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0)) {
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    const providerAbort = new AbortController()
    const object = await this.getObject(objectRef, providerAbort.signal)
    const typeLimit = uploadByteLimit("", object.ContentType ?? "", this.validation.maxBytes)
    const maxBytes = Math.min(typeLimit, input.maxBytes ?? typeLimit)
    // Check the declared length before reading: an oversized object must not be discovered only after it is read.
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || (object.ContentLength !== undefined && object.ContentLength > maxBytes)) {
      providerAbort.abort(new Error("object exceeds the configured read limit"))
      throw uploadTooLarge("object exceeds the configured read limit")
    }
    if (object.Body === undefined) {
      providerAbort.abort(new Error("object GET returned no body"))
      throw objectStoreRequestFailed(new Error("object GET returned no body"))
    }
    return readBounded(object.Body.transformToWebStream().getReader(), maxBytes, providerAbort)
  }

  async streamObject(input: ObjectStoreStreamObjectInput): Promise<ObjectStoreObjectStream> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    const providerAbort = new AbortController()
    const signal = input.signal === undefined
      ? providerAbort.signal
      : AbortSignal.any([input.signal, providerAbort.signal])
    const object = await this.getObject(objectRef, signal, input.range)
    const bodyLength = object.ContentLength
    if (bodyLength === undefined) {
      providerAbort.abort(new Error("object GET omitted content-length"))
      throw objectStoreRequestFailed(new Error("object GET omitted content-length"))
    }
    // When a Range was sent and honored, the provider returns `Content-Range: bytes a-b/total`. Without that header the
    // whole object came back; report it as such and let the caller slice.
    const served = input.range === undefined ? undefined : parseContentRange(object.ContentRange)
    if (served !== undefined && (
      served.start !== input.range?.start || served.end > input.range.end || served.end - served.start + 1 !== bodyLength
    )) {
      providerAbort.abort(new Error("object GET returned a different range"))
      throw objectStoreRequestFailed(new Error("object GET returned a different range"))
    }
    const contentLength = served === undefined ? bodyLength : served.total
    const maxBytes = uploadByteLimit("", object.ContentType ?? "", this.validation.maxBytes)
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || contentLength > maxBytes) {
      providerAbort.abort(new Error("object exceeds read limit"))
      throw uploadTooLarge(`object exceeds the ${maxBytes}-byte read limit`)
    }
    if (object.Body === undefined) {
      providerAbort.abort(new Error("object GET returned no body"))
      throw objectStoreRequestFailed(new Error("object GET returned no body"))
    }
    const source = object.Body.transformToWebStream()
    const reader = source.getReader()
    let streamed = 0
    const release = async (reason: unknown): Promise<void> => {
      providerAbort.abort(reason)
      try {
        await reader.cancel(reason)
      } catch {
        // A provider read failure already errors the reader. The abort signal above is still
        // required so the underlying HTTP request releases any live socket/body resources.
      }
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read()
          if (next.done) {
            if (streamed !== bodyLength) {
              const error = objectStreamIntegrityMismatch()
              await release(error)
              controller.error(error)
              return
            }
            controller.close()
            return
          }
          const bytes = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
          streamed += bytes.byteLength
          if (streamed > maxBytes) {
            const error = uploadTooLarge("object exceeded the configured read limit")
            await release(error)
            controller.error(error)
            return
          }
          if (streamed > bodyLength) {
            const error = objectStreamIntegrityMismatch()
            await release(error)
            controller.error(error)
            return
          }
          controller.enqueue(bytes)
        } catch (error) {
          const typed = error instanceof ObjectStoreError ? error : objectStoreRequestFailed(error)
          await release(typed)
          controller.error(typed)
        }
      },
      async cancel(reason) {
        await release(reason)
      },
    })
    return {
      body, contentLength, mediaType: object.ContentType,
      ...(served === undefined ? {} : { range: { start: served.start, end: served.end } }),
    }
  }

  async deleteUpload(input: ObjectStoreDeleteUploadInput): Promise<void> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: objectRef }),
        ...(input.signal === undefined ? [] : [{ abortSignal: input.signal }]),
      )
    } catch (error) {
      // A missing object is not a failure: cleanup replays the same candidates, and deleting twice must give the same
      // result.
      if (isNotFound(error)) return
      throw objectStoreRequestFailed(error)
    }
  }

  /**
   * Candidates for expired orphans come from the ledger; the adapter does not know which uploads are pending. Without
   * candidates it does nothing rather than list the whole bucket.
   */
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
      await this.deleteUpload({
        tenantId: candidate.tenantId,
        objectRef: candidate.objectRef,
        ...(candidate.principalId === undefined ? {} : { principalId: candidate.principalId }),
      })
      deleted += 1
    }
    return { examined, deleted }
  }

  /**
   * Initiates a multipart upload for large objects (over `MULTIPART_THRESHOLD_BYTES`). It only signs URLs and transfers
   * nothing, except that `CreateMultipartUploadCommand` must call the provider once to get the `UploadId`; part URLs
   * are then pure signature computation.
   *
   * This is a path parallel to `initiateUpload`, not a superset: the single-PUT `ObjectStoreUpload` shape (`method:
   * "PUT"`, one URL) cannot express N parts, N URLs and a provider-side session id, and forcing both into one type
   * would make each caller handle the other's fields.
   */
  async initiateMultipartUpload(
    input: ObjectStoreInitiateMultipartUploadInput,
  ): Promise<ObjectStoreMultipartUpload> {
    const expected = validateMultipartUploadInput(input, this.validation)
    const signedAt = this.now()
    const expiresInSeconds = multipartSigningExpiry(input.expiresInSeconds ?? this.defaultExpirySeconds, signedAt, input.sessionExpiresAt)
    const objectRef = multipartObjectRefFor(this.keySecret, input.tenantId, input.principalId, input.uploadId, randomUUID())
    const partCount = multipartPartCount(expected.contentLength, MULTIPART_PART_SIZE_BYTES)

    let created
    try {
      created = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: objectRef,
          ContentType: expected.mediaType,
        }),
      )
    } catch (error) {
      throw objectStoreRequestFailed(error)
    }
    if (created.UploadId === undefined) {
      throw objectStoreRequestFailed(new Error("provider omitted the multipart upload id"))
    }
    const multipartUploadId = created.UploadId

    const parts = await Promise.all(
      Array.from({ length: partCount }, (_unused, index) => index + 1).map(async (partNumber) => ({
        partNumber,
        // Each part's length is signed into its URL, so the provider rejects parts that are too long or too short at
        // PUT time instead of at complete, after the extra bytes were stored. The browser sets content-length itself,
        // so it is not in required_headers.
        uploadUrl: await getSignedUrl(
          this.signer,
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: objectRef,
            UploadId: multipartUploadId,
            PartNumber: partNumber,
            ContentLength: multipartPartLength(expected.contentLength, MULTIPART_PART_SIZE_BYTES, partNumber),
          }),
          { expiresIn: expiresInSeconds, signingDate: signedAt, signableHeaders: new Set(["content-length"]) },
        ),
      })),
    )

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
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    const expected = validateResignMultipartUploadInput(input, this.validation)
    const requestedTtl = input.expiresInSeconds ?? this.defaultExpirySeconds
    multipartSigningExpiry(requestedTtl, this.now(), input.sessionExpiresAt)
    const partCount = multipartPartCount(expected.contentLength, MULTIPART_PART_SIZE_BYTES)
    const uploaded = new Map<number, string | undefined>()
    let marker = 0
    // ListParts is the provider's truth; a client's claim that a completed part is missing is not trusted. The marker
    // must strictly increase and stay within the session's part count, so broken provider pagination cannot loop
    // forever.
    for (;;) {
      let page
      try {
        page = await this.client.send(new ListPartsCommand({
          Bucket: this.bucket, Key: objectRef, UploadId: input.multipartUploadId,
          MaxParts: 1_000, ...(marker === 0 ? {} : { PartNumberMarker: String(marker) }),
        }))
      } catch (error) {
        if (isNotFound(error)) throw uploadConflict("multipart session is no longer open")
        throw objectStoreRequestFailed(error)
      }
      for (const part of page.Parts ?? []) {
        const number = part.PartNumber
        if (number === undefined || !Number.isSafeInteger(number) || number < 1 || number > partCount) {
          throw objectStoreRequestFailed(new Error("provider returned an invalid part number"))
        }
        uploaded.set(number, part.ETag)
      }
      if (!page.IsTruncated) break
      const next = Number(page.NextPartNumberMarker)
      if (!Number.isSafeInteger(next) || next <= marker || next > partCount) {
        throw objectStoreRequestFailed(new Error("provider returned an invalid part cursor"))
      }
      marker = next
    }
    const signedAt = this.now()
    const ttl = multipartSigningExpiry(requestedTtl, signedAt, input.sessionExpiresAt)
    const parts = await Promise.all(input.partNumbers.filter((part) => !uploaded.has(part)).map(async (partNumber) => ({
      partNumber,
      uploadUrl: await getSignedUrl(this.signer, new UploadPartCommand({
        Bucket: this.bucket, Key: objectRef, UploadId: input.multipartUploadId, PartNumber: partNumber,
        ContentLength: multipartPartLength(expected.contentLength, MULTIPART_PART_SIZE_BYTES, partNumber),
      }), { expiresIn: ttl, signingDate: signedAt, signableHeaders: new Set(["content-length"]) }),
    })))
    // Received parts are returned with the ETag the provider recorded: the merge needs it, so the client does not have
    // to keep it.
    const received = input.partNumbers.flatMap((partNumber) => {
      const eTag = uploaded.get(partNumber)
      return eTag === undefined ? [] : [{ partNumber, eTag }]
    })
    return { parts, expiresAt: new Date(signedAt.getTime() + ttl * 1_000), requiredHeaders: { "content-type": expected.mediaType }, received }
  }

  /**
   * Merges the parts. Does not verify a whole-object checksum: a part ETag is not the SHA-256 of the part content, and
   * accepting a client-declared whole-object SHA-256 would need the newer S3 full-object checksum feature
   * (`ChecksumType: FULL_OBJECT`), which S3-compatible endpoints such as MinIO may not support equally. This checks
   * only that length and media type match (each part's length is also signed into its URL); the worker verifies the
   * whole-object checksum after reading the object back (`assertDeclaredChecksum` in `ingest/stage-parse.ts`).
   */
  async completeMultipartUpload(
    input: ObjectStoreCompleteMultipartUploadInput,
  ): Promise<ObjectStoreCompletedUpload> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    const expected = validateCompleteInput(
      input.expectedMediaType,
      input.expectedContentLength,
      undefined,
      this.validation,
    )
    if (input.parts.length === 0) {
      throw invalidUpload("multipart completion requires at least one part", "parts")
    }
    const sortedParts = [...input.parts].sort((left, right) => left.partNumber - right.partNumber)
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: objectRef,
          UploadId: input.multipartUploadId,
          MultipartUpload: {
            Parts: sortedParts.map((part) => ({ PartNumber: part.partNumber, ETag: part.eTag })),
          },
        }),
      )
    } catch (error) {
      // The merge outcome is uncertain: the session was consumed (NoSuchUpload) or the request broke off, so an earlier
      // merge may have succeeded while its response, the following HEAD or the database write was lost and the ledger
      // is still pending. If an object with matching length and type exists, accept it and run the same HEAD validation
      // below; otherwise report the fault as is. An explicit provider rejection (a 4xx such as a wrong ETag) is not
      // covered: an existing object must not stand in for it.
      if (!completionOutcomeUncertain(error) || !(await this.objectExists(objectRef))) {
        throw objectStoreRequestFailed(error)
      }
    }

    const head = await this.headObject(objectRef)
    const contentLength = head.ContentLength
    if (contentLength === undefined) {
      throw objectStoreRequestFailed(new Error("object HEAD omitted content-length"))
    }
    if (contentLength !== expected.contentLength) {
      throw uploadSizeMismatch(expected.contentLength, contentLength)
    }
    if (head.ContentType === undefined) throw uploadMediaTypeMismatch(expected.mediaType, "missing")
    const mediaType = normalizeMediaType(head.ContentType)
    if (mediaType !== expected.mediaType) throw uploadMediaTypeMismatch(expected.mediaType, mediaType)

    return { objectRef, mediaType, contentLength, checksumSha256: undefined }
  }

  /** Idempotent: a session that is already gone counts as success, as with `deleteUpload`. */
  async abortMultipartUpload(input: ObjectStoreAbortMultipartUploadInput): Promise<void> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: objectRef,
          UploadId: input.multipartUploadId,
        }),
        input.signal === undefined ? undefined : { abortSignal: input.signal },
      )
    } catch (error) {
      if (isNotFound(error)) return
      throw objectStoreRequestFailed(error)
    }
  }

  /**
   * Signs `GetObject` with three response header overrides in the URL (media type, `attachment`, `private, no-store`).
   * No file name: paths are user text, and the URL ends up in CDN and bucket access logs. It signs without sending a
   * request.
   */
  async presignDownload(input: ObjectStorePresignDownloadInput): Promise<ObjectStoreDownload> {
    const objectRef = validateObjectRef(input.objectRef)
    assertObjectRefBelongsToTenant(this.keySecret, input.tenantId, objectRef)
    const expiresInSeconds = validateExpirySeconds(input.expiresInSeconds)
    const signedAt = this.now()
    const url = await getSignedUrl(
      this.signer,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: objectRef,
        ResponseContentType: normalizeMediaType(input.mediaType),
        ResponseContentDisposition: "attachment",
        ResponseCacheControl: DOWNLOAD_CACHE_CONTROL,
      }),
      { expiresIn: expiresInSeconds, signingDate: signedAt },
    )
    return { url, method: "GET", expiresAt: new Date(signedAt.getTime() + expiresInSeconds * 1000) }
  }

  /**
   * Large server-produced objects use multipart upload: a part is sent whenever 8 MiB is buffered, so at most one part
   * is in memory. Every call carries the caller's `abortSignal` in addition to the client's request timeout. No HEAD
   * before the merge: this process wrote the bytes and counts the length itself.
   */
  async openServerObjectWriter(input: ObjectStoreServerObjectInput): Promise<ObjectStoreServerObjectWriter> {
    const mediaType = normalizeMediaType(input.mediaType)
    const objectRef = serverObjectRefFor(this.keySecret, input.tenantId, input.objectId)
    const signal = input.signal
    const options = signal === undefined ? undefined : { abortSignal: signal }
    let created
    try {
      created = await this.client.send(
        new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: objectRef, ContentType: mediaType }),
        options,
      )
    } catch (error) {
      throw objectStoreRequestFailed(error)
    }
    const uploadId = created.UploadId
    if (uploadId === undefined) throw objectStoreRequestFailed(new Error("provider omitted the multipart upload id"))
    const client = this.client
    const bucket = this.bucket
    const parts: { PartNumber: number; ETag: string }[] = []
    let pending: Uint8Array[] = []
    let pendingBytes = 0
    let total = 0
    const uploadPart = async (body: Uint8Array): Promise<void> => {
      const partNumber = parts.length + 1
      if (partNumber > MAX_MULTIPART_PARTS) throw uploadTooLarge("server object exceeds the multipart part limit")
      let uploaded
      try {
        uploaded = await client.send(new UploadPartCommand({
          Bucket: bucket, Key: objectRef, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: body.byteLength,
        }), options)
      } catch (error) {
        throw objectStoreRequestFailed(error)
      }
      if (uploaded.ETag === undefined) throw objectStoreRequestFailed(new Error("provider omitted the part ETag"))
      parts.push({ PartNumber: partNumber, ETag: uploaded.ETag })
    }
    const flush = async (final: boolean): Promise<void> => {
      while (pendingBytes >= SERVER_OBJECT_PART_BYTES || (final && (pendingBytes > 0 || parts.length === 0))) {
        const joined = Buffer.concat(pending)
        const size = final ? Math.min(joined.byteLength, SERVER_OBJECT_PART_BYTES) : SERVER_OBJECT_PART_BYTES
        await uploadPart(joined.subarray(0, size))
        const rest = joined.subarray(size)
        pending = rest.byteLength === 0 ? [] : [rest]
        pendingBytes = rest.byteLength
        if (final && pendingBytes === 0) break
      }
    }
    return {
      objectRef,
      uploadId,
      write: async (chunk) => {
        if (chunk.byteLength === 0) return
        pending.push(Uint8Array.from(chunk))
        pendingBytes += chunk.byteLength
        total += chunk.byteLength
        await flush(false)
      },
      complete: async () => {
        await flush(true)
        try {
          await client.send(new CompleteMultipartUploadCommand({
            Bucket: bucket, Key: objectRef, UploadId: uploadId, MultipartUpload: { Parts: parts },
          }), options)
        } catch (error) {
          throw objectStoreRequestFailed(error)
        }
        return { contentLength: total }
      },
      abort: async () => {
        await this.abortMultipartUpload({ tenantId: input.tenantId, objectRef, multipartUploadId: uploadId, ...(signal === undefined ? {} : { signal }) })
      },
    }
  }

  async abortServerObject(input: ObjectStoreAbortServerObjectInput): Promise<void> {
    const signal = input.signal === undefined ? {} : { signal: input.signal }
    await this.abortMultipartUpload({ tenantId: input.tenantId, objectRef: input.objectRef, multipartUploadId: input.uploadId, ...signal })
    await this.deleteUpload({ tenantId: input.tenantId, objectRef: input.objectRef, ...signal })
  }

  private async objectExists(objectRef: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: objectRef }))
      return true
    } catch {
      return false
    }
  }

  private async headObject(objectRef: string): Promise<HeadObjectCommandOutput> {
    try {
      return await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: objectRef }))
    } catch (error) {
      throw toObjectStoreError(error, objectRef)
    }
  }

  private async getObject(objectRef: string, signal?: AbortSignal, range?: ObjectStoreByteRange): Promise<GetObjectCommandOutput> {
    try {
      return await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket, Key: objectRef,
          ...(range === undefined ? {} : { Range: `bytes=${String(range.start)}-${String(range.end)}` }),
        }),
        signal === undefined ? undefined : { abortSignal: signal },
      )
    } catch (error) {
      throw toObjectStoreError(error, objectRef)
    }
  }
}
