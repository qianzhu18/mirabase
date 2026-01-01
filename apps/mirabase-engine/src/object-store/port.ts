import type { PrincipalId, TenantId } from "../access/auth/model.js"

export type ObjectStoreHeaders = Readonly<Record<string, string>>

/** Opaque, provider-bound reference retained by the server-side upload ledger. */
export type ObjectStoreObjectRef = string

export type ObjectStoreInitiateUploadInput = {
  readonly tenantId: TenantId
  readonly principalId: PrincipalId
  readonly uploadId: string
  readonly fileName: string
  readonly mediaType: string
  readonly contentLength: number
  readonly checksumSha256?: string
  readonly expiresInSeconds?: number
}

export type ObjectStoreUpload = {
  readonly uploadId: string
  readonly objectRef: ObjectStoreObjectRef
  readonly uploadUrl: string
  readonly method: "PUT"
  readonly expiresAt: Date
  readonly requiredHeaders: ObjectStoreHeaders
}

export type ObjectStoreCompleteUploadInput = {
  readonly tenantId: TenantId
  readonly principalId: PrincipalId
  readonly objectRef: ObjectStoreObjectRef
  readonly expectedMediaType: string
  readonly expectedContentLength: number
  readonly expectedChecksumSha256?: string
}

export type ObjectStoreCompletedUpload = {
  readonly objectRef: ObjectStoreObjectRef
  readonly mediaType: string
  readonly contentLength: number
  readonly checksumSha256: string | undefined
}

export type ObjectStoreDeleteUploadInput = {
  readonly tenantId: TenantId
  readonly objectRef: ObjectStoreObjectRef
  /** API callers may provide the principal; worker cleanup only needs tenant scope. */
  readonly principalId?: PrincipalId
  /** Worker shutdown must be able to cancel an in-flight provider delete. */
  readonly signal?: AbortSignal
}

export type ObjectStorePutObjectInput = {
  readonly tenantId: TenantId
  /**
   * Stable seed for the server-derived object key; small text originals pass the capture id. Caller-supplied keys are
   * not accepted on purpose: the key shape (tenant prefix plus namespace segment) is an invariant of this layer.
   */
  readonly objectId: string
  readonly body: Uint8Array
  readonly mediaType: string
}

export type ObjectStoreReadObjectInput = {
  readonly tenantId: TenantId
  readonly objectRef: ObjectStoreObjectRef
  /** Optional for worker callers that only retain durable tenant ownership. */
  readonly principalId?: PrincipalId
  /** Optional materialization ceiling supplied by a bounded aggregate reader. */
  readonly maxBytes?: number
}

export type ObjectStoreStreamObjectInput = {
  readonly tenantId: TenantId
  /** Worker callers retain durable tenant ownership, rather than a request principal. */
  readonly principalId?: PrincipalId
  readonly objectRef: ObjectStoreObjectRef
  /** Aborts the provider request when the caller disconnects before or during body consumption. */
  readonly signal?: AbortSignal
  /**
   * Only this byte range (inclusive at both ends). The store fetches the range instead of reading from the start and
   * discarding.
   */
  readonly range?: ObjectStoreByteRange
}

export type ObjectStoreByteRange = {
  readonly start: number
  readonly end: number
}

export type ObjectStoreObjectStream = {
  readonly body: ReadableStream<Uint8Array>
  /** Length of the whole object, with or without `range`. */
  readonly contentLength: number
  readonly mediaType: string | undefined
  /**
   * The range `body` actually holds. Absent means the whole object: a caller that asked for a range must then slice it
   * itself.
   */
  readonly range?: ObjectStoreByteRange
}

export type ObjectStoreCleanupCandidate = {
  readonly tenantId: TenantId
  readonly objectRef: ObjectStoreObjectRef
  readonly expiresAt: Date
  readonly principalId?: PrincipalId
}

export type ObjectStoreCleanupInput = {
  /** Expired/orphan candidates supplied by the durable upload ledger. */
  readonly uploads?: readonly ObjectStoreCleanupCandidate[]
  readonly now?: Date
  readonly limit?: number
}

export type ObjectStoreCleanupResult = {
  readonly examined: number
  readonly deleted: number
}

export type ObjectStoreMultipartPartTarget = {
  readonly partNumber: number
  readonly uploadUrl: string
}

export type ObjectStoreInitiateMultipartUploadInput = {
  readonly tenantId: TenantId
  readonly principalId: PrincipalId
  readonly uploadId: string
  readonly fileName: string
  readonly mediaType: string
  /** Must exceed `MULTIPART_THRESHOLD_BYTES`; smaller objects use `initiateUpload`. */
  readonly contentLength: number
  readonly expiresInSeconds?: number
  /** Fixed deadline from the durable ledger; a retried initiate must not sign URLs beyond it. */
  readonly sessionExpiresAt?: Date
}

export type ObjectStoreResignMultipartUploadPartsInput = ObjectStoreInitiateMultipartUploadInput & {
  readonly objectRef: ObjectStoreObjectRef
  readonly multipartUploadId: string
  readonly partNumbers: readonly number[]
  readonly sessionExpiresAt: Date
}

export type ObjectStoreMultipartPartUrls = {
  readonly parts: readonly ObjectStoreMultipartPartTarget[]
  readonly expiresAt: Date
  readonly requiredHeaders: ObjectStoreHeaders
  /**
   * On re-signing: the requested parts the provider has already received, with their ETags. A client that crashed has
   * lost its ETags and would otherwise have to upload everything again. Absent on first issue.
   */
  readonly received?: readonly { readonly partNumber: number; readonly eTag: string }[]
}

export type ObjectStoreMultipartUpload = {
  readonly uploadId: string
  readonly objectRef: ObjectStoreObjectRef
  /** Provider-side multipart session id, required by `completeMultipartUpload` and `abortMultipartUpload`. */
  readonly multipartUploadId: string
  readonly partSizeBytes: number
  readonly parts: readonly ObjectStoreMultipartPartTarget[]
  readonly expiresAt: Date
  readonly requiredHeaders: ObjectStoreHeaders
}

export type ObjectStoreCompletedPart = {
  readonly partNumber: number
  readonly eTag: string
}

export type ObjectStoreCompleteMultipartUploadInput = {
  readonly tenantId: TenantId
  readonly principalId: PrincipalId
  readonly objectRef: ObjectStoreObjectRef
  readonly multipartUploadId: string
  readonly parts: readonly ObjectStoreCompletedPart[]
  readonly expectedMediaType: string
  readonly expectedContentLength: number
}

export type ObjectStoreAbortMultipartUploadInput = {
  readonly tenantId: TenantId
  readonly objectRef: ObjectStoreObjectRef
  readonly multipartUploadId: string
  /** Worker shutdown must interrupt a provider request instead of holding a lease until timeout. */
  readonly signal?: AbortSignal
}

/**
 * Signs a short-lived GET for an existing object (the developer API `content-url`). The caller authorizes and writes
 * the audit record first. Takes no file name: paths are user text, and the URL ends up in CDN and object store access
 * logs.
 */
export type ObjectStorePresignDownloadInput = {
  readonly tenantId: TenantId
  readonly objectRef: ObjectStoreObjectRef
  readonly expiresInSeconds: number
  /**
   * Signed in as `response-content-type` so the bytes are served with the stored media type instead of one the store
   * guesses.
   */
  readonly mediaType: string
}

export type ObjectStoreDownload = {
  readonly url: string
  readonly method: "GET"
  readonly expiresAt: Date
}

/**
 * A large object the server produces itself (developer API export archives): bytes are written as they are produced
 * through multipart upload, never buffered whole in memory. The key is in the `x/` namespace segment and derived from
 * `objectId`. The caller's seed must include a random part so a rerun of the same job gets a new key and a late merge
 * from an interrupted executor cannot write to the new object.
 */
export type ObjectStoreServerObjectInput = {
  readonly tenantId: TenantId
  readonly objectId: string
  readonly mediaType: string
  /** Passed to every provider call: shutdown or a lost lease must be able to interrupt an upload in flight. */
  readonly signal?: AbortSignal
}

export interface ObjectStoreServerObjectWriter {
  /** Opaque reference, stored only in the job row and never present in any response. */
  readonly objectRef: ObjectStoreObjectRef
  /**
   * Provider-side multipart session id. If the process dies, the next executor aborts the upload with it and
   * `objectRef`.
   */
  readonly uploadId: string
  /** Uploads a part whenever 8 MiB is buffered. Bytes are concatenated in call order. */
  write(chunk: Uint8Array): Promise<void>
  /** Uploads the remaining bytes and merges. Returns the total object length. */
  complete(): Promise<{ readonly contentLength: number }>
  /**
   * Idempotent: aborts the multipart session. It does not delete an already merged object; use `abortServerObject` for
   * that.
   */
  abort(): Promise<void>
}

export type ObjectStoreAbortServerObjectInput = {
  readonly tenantId: TenantId
  readonly objectRef: ObjectStoreObjectRef
  readonly uploadId: string
  readonly signal?: AbortSignal
}

export interface ObjectStore {
  initiateUpload(input: ObjectStoreInitiateUploadInput): Promise<ObjectStoreUpload>
  completeUpload(input: ObjectStoreCompleteUploadInput): Promise<ObjectStoreCompletedUpload>
  /**
   * Write path for bytes the server already holds: the content of a small text capture arrives in the request body, so
   * signing a presigned URL and sending a PUT to it would be a detour.
   *
   * This is a different path from `initiateUpload`, not a simpler version of it: that one hands the client the
   * capability to write to the store, this one signs no URL and the bytes come from this process. It can therefore be
   * exposed on the worker's narrow seam while `initiateUpload` cannot.
   */
  putObject(input: ObjectStorePutObjectInput): Promise<ObjectStoreObjectRef>
  /**
   * The object reference `putObject` would use for the same `objectId`; pure computation with no store access. A write
   * interrupted before it was recorded (PUT succeeded, record not committed) is reclaimed by recomputing the key from
   * the durable seed.
   */
  objectRefFor(input: { readonly tenantId: TenantId; readonly objectId: string }): ObjectStoreObjectRef
  deleteUpload(input: ObjectStoreDeleteUploadInput): Promise<void>
  /** Worker-only materialization seam; request handlers must not call this. */
  readObject(input: ObjectStoreReadObjectInput): Promise<Uint8Array>
  /** Request-path download seam. The body stays streaming and propagates cancellation upstream. */
  streamObject(input: ObjectStoreStreamObjectInput): Promise<ObjectStoreObjectStream>
  cleanupExpiredUploads(input?: ObjectStoreCleanupInput): Promise<ObjectStoreCleanupResult>
  /**
   * Initiates a multipart direct upload for large objects (over `MULTIPART_THRESHOLD_BYTES`). It sits beside
   * `initiateUpload` and does not replace it; see `S3ObjectStore.initiateMultipartUpload`.
   */
  initiateMultipartUpload(input: ObjectStoreInitiateMultipartUploadInput): Promise<ObjectStoreMultipartUpload>
  /**
   * Re-signs only parts the provider has not received. It does not create or replace the session or change the overall
   * deadline.
   */
  resignMultipartUploadParts(input: ObjectStoreResignMultipartUploadPartsInput): Promise<ObjectStoreMultipartPartUrls>
  /**
   * Merges the parts. Does not verify a whole-object checksum; see the known limitation in the implementation's
   * documentation.
   */
  completeMultipartUpload(input: ObjectStoreCompleteMultipartUploadInput): Promise<ObjectStoreCompletedUpload>
  /** Idempotent: a session that is already gone counts as success. */
  abortMultipartUpload(input: ObjectStoreAbortMultipartUploadInput): Promise<void>
  /**
   * Signs a short-lived URL to read an existing object: `attachment`, `private, no-store` and the stored media type. It
   * signs without checking; if the object is missing the URL itself returns 404. A signed URL bypasses the server until
   * it expires, so call this only on the request path after authorization and audit. The worker's narrow seam
   * (`external.ts`) does not expose it.
   */
  presignDownload(input: ObjectStorePresignDownloadInput): Promise<ObjectStoreDownload>
  /**
   * Writes a large object from the server. Signs no URL and the bytes come from this process, so the worker's narrow
   * seam may expose it.
   */
  openServerObjectWriter(input: ObjectStoreServerObjectInput): Promise<ObjectStoreServerObjectWriter>
  /**
   * Cleans up a server-side write: aborts the multipart session, then deletes an object that may already be merged (an
   * old executor finished merging after losing its lease). Both steps are idempotent.
   */
  abortServerObject(input: ObjectStoreAbortServerObjectInput): Promise<void>
}
