import { createHmac, timingSafeEqual } from "node:crypto"

import { ObjectStoreUnavailableError, invalidUpload, uploadNotFound } from "./errors.js"
import type { ValidatedUpload } from "./validation.js"

/**
 * Everything needed to connect to the bucket. The protocol is implemented by the AWS SDK; this only says which bucket
 * and whose keys.
 *
 * `keySecret` is deliberately separate from AWS credentials. `accessKeyId` and `secretAccessKey` are optional because
 * the SDK default credential chain (for example a task role) may be used, leaving no static key in the process. Object
 * key derivation (`tenantPrefix` and others) always needs an HMAC secret, which is verified as a capability credential
 * (`assertObjectRefBelongsToTenant`), so it has its own source and does not borrow `secretAccessKey`.
 */
export type S3ConnectionConfig = {
  /**
   * When omitted, the regional endpoint resolved by the SDK is used (AWS); MinIO and self-hosted deployments set it
   * explicitly.
   */
  readonly endpoint?: string
  readonly bucket: string
  /** Required: both AWS S3 and self-hosted S3-compatible endpoints must declare a region, and `auto` is not valid. */
  readonly region: string
  /**
   * Omit both to use the SDK default credential chain (task role, environment, instance metadata); if given, both are
   * required.
   */
  readonly accessKeyId?: string
  readonly secretAccessKey?: string
  /** When omitted, defaults to true if `endpoint` is set (self-hosted) and false otherwise. */
  readonly forcePathStyle?: boolean
  /** HMAC secret for object key derivation. Unrelated to AWS credentials and required in every driver mode. */
  readonly keySecret: string
}

/**
 * Length of the tenant segment of an object key: an HMAC truncated to 128 bits. Collisions are negligible and keys stay
 * short enough for list pagination.
 */
const TENANT_SEGMENT_HEX_LENGTH = 32

/**
 * Region aliases AWS does not accept. Some S3-compatible stores use `auto` for "no region"; S3 has no such concept, so
 * it is a configuration error.
 */
const REJECTED_REGION_ALIASES = new Set(["auto"])

export function validateS3Options(options: S3ConnectionConfig): void {
  if (options.endpoint !== undefined) {
    let endpoint: URL
    try {
      endpoint = new URL(options.endpoint)
    } catch (error) {
      if (error instanceof TypeError) throw new ObjectStoreUnavailableError("object storage endpoint is invalid")
      throw error
    }
    if (endpoint.protocol !== "https:" || endpoint.search.length > 0 || endpoint.hash.length > 0) {
      throw new ObjectStoreUnavailableError("object storage endpoint must be an HTTPS URL")
    }
  }
  if (options.bucket.trim().length === 0) {
    throw new ObjectStoreUnavailableError("object storage bucket is required")
  }
  const region = options.region.trim().toLowerCase()
  if (region.length === 0 || REJECTED_REGION_ALIASES.has(region)) {
    throw new ObjectStoreUnavailableError("object storage region must be an explicit, non-'auto' AWS region")
  }
  const hasAccessKeyId = options.accessKeyId !== undefined && options.accessKeyId.trim().length > 0
  const hasSecretAccessKey = options.secretAccessKey !== undefined && options.secretAccessKey.length > 0
  if (hasAccessKeyId !== hasSecretAccessKey) {
    // Half a static credential pair is worse than none: signing would use an incomplete key, every signed URL would be
    // invalid, and the error would only show on the first real PUT. Refuse at assembly time.
    throw new ObjectStoreUnavailableError("object storage static credentials must be configured as a pair")
  }
  if (options.keySecret.trim().length === 0) {
    throw new ObjectStoreUnavailableError("object storage key-derivation secret is required")
  }
}

/**
 * Tenant prefix. Originals are immutable objects under a tenant prefix, so the tenant identity must be in the key, not
 * only in the ledger: bucket policies, prefix listing and misconfiguration audits see only keys.
 *
 * HMAC rather than `sha256(secret || tenantId)`: the prefix is verified (see `assertObjectRefBelongsToTenant`), which
 * is MAC usage, and a bare hash with a prepended secret is open to length extension. The tenant id itself is not in the
 * key: object names must not leak tenant identifiers.
 */
export function tenantPrefix(secret: string, tenantId: string): string {
  const digest = createHmac("sha256", secret)
    .update(`tenant\0${tenantId}`, "utf8")
    .digest("hex")
    .slice(0, TENANT_SEGMENT_HEX_LENGTH)
  return `t/${digest}/`
}

/**
 * The object reference is the object key. Callers store it in the ledger as an opaque string and never return it to
 * clients. Derivation is deterministic: the same (tenant, principal, uploadId) always yields the same key, so a
 * repeated initiate is idempotent without in-process pending state.
 */
export function objectRefFor(
  secret: string,
  tenantId: string,
  principalId: string,
  uploadId: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`object\0${tenantId}\0${principalId}\0${uploadId}`, "utf8")
    .digest("hex")
  return `${tenantPrefix(secret, tenantId)}u/${digest.slice(0, 2)}/${digest}`
}

/**
 * Multipart uploads use one object key per session. A retried initiate with the same uploadId replaces the session; if
 * the key depended only on uploadId, a late merge from the replaced session would write to the same key and replace an
 * accepted (possibly already parsed and published) original with other bytes. The session seed is generated randomly by
 * the server and stored only in the ledger's `object_ref`.
 */
export function multipartObjectRefFor(
  secret: string,
  tenantId: string,
  principalId: string,
  uploadId: string,
  sessionSeed: string,
): string {
  return objectRefFor(secret, tenantId, principalId, `${uploadId}\0multipart\0${sessionSeed}`)
}

/**
 * Object key for originals the engine writes itself (small text captures: content, url, record, event).
 *
 * These live in a different namespace segment from uploads (`u/` vs `c/`) on purpose: uploads are owned by the upload
 * ledger and reclaimed by the expiry scan of `listExpiredPendingUploads`, while these are owned by capture rows and
 * reclaimed by `releaseEntryObjects` on purge. Under one prefix the two orphan scans would harm each other: the ledger
 * scan cannot see capture rows and would delete a fresh original as an expired upload.
 *
 * Derivation is deterministic: the same captureId always yields the same key, so a retried write overwrites the same
 * object instead of leaving an orphan. captureId comes from the server's `newId("cap")` and is out of the client's
 * reach, so it need not be unguessable.
 */
export function captureObjectRefFor(secret: string, tenantId: string, captureId: string): string {
  const digest = createHmac("sha256", secret)
    .update(`capture\0${tenantId}\0${captureId}`, "utf8")
    .digest("hex")
  return `${tenantPrefix(secret, tenantId)}c/${digest.slice(0, 2)}/${digest}`
}

/**
 * Key for large objects the server produces itself (export archives). Kept apart from `u/` and `c/` for the same
 * reason: these are owned by job rows and reclaimed by the retention scan over the artifact columns of `tree_jobs`; in
 * another namespace segment that segment's orphan scan would delete them, or the reverse. `objectId` carries a random
 * seed from the caller (job id plus a per-claim nonce), so a rerun of the same job gets a new key.
 */
export function serverObjectRefFor(secret: string, tenantId: string, objectId: string): string {
  const digest = createHmac("sha256", secret)
    .update(`server-object\0${tenantId}\0${objectId}`, "utf8")
    .digest("hex")
  return `${tenantPrefix(secret, tenantId)}x/${digest.slice(0, 2)}/${digest}`
}

/**
 * Last-resort gate against cross-tenant addressing. Ledger queries already filter by tenant; this checks again because
 * workers call the adapter directly (`readObject`) without passing the HTTP authorization layer.
 *
 * Failures are always `upload_not_found`: the caller is never told that an object exists but belongs to someone else.
 */
export function assertObjectRefBelongsToTenant(
  secret: string,
  tenantId: string,
  objectRef: string,
): void {
  const expected = tenantPrefix(secret, tenantId)
  if (!objectRef.startsWith(expected)) throw uploadNotFound(objectRef)
  const actualSegment = Buffer.from(objectRef.slice(0, expected.length), "utf8")
  const expectedSegment = Buffer.from(expected, "utf8")
  if (actualSegment.length !== expectedSegment.length || !timingSafeEqual(actualSegment, expectedSegment)) {
    throw uploadNotFound(objectRef)
  }
}

export function sameExpected(left: ValidatedUpload, right: ValidatedUpload): boolean {
  return left.mediaType === right.mediaType
    && left.contentLength === right.contentLength
    && left.checksumSha256 === right.checksumSha256
}

export function validateObjectRef(objectRef: string): string {
  const trimmed = objectRef.trim()
  if (trimmed.length === 0 || trimmed.length > 1024 || /[\0\r\n]/.test(trimmed)) {
    throw invalidUpload("object_ref is invalid", "object_ref")
  }
  return trimmed
}

export function validateOwner(tenantId: string, principalId: string, uploadId: string): void {
  if (tenantId.trim().length === 0 || principalId.trim().length === 0 || uploadId.trim().length === 0) {
    throw invalidUpload("tenant, principal, and upload_id are required")
  }
}

export function secondsUntil(expiresAt: Date, now: Date): number {
  return Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / 1000))
}
