import { createHash, randomUUID } from "node:crypto"

import { ObjectStoreError } from "../object-store/errors.js"
import type { Transaction } from "@mirabase/database"
import { TENANT_TEARDOWN_GUC } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { requireExternalObjects } from "./external-objects.js"
import type { ObjectCaptureInput } from "./entry-version.js"
import { enqueueJob } from "../ingest.js"
import { captureText, loadCapture } from "../ingest/capture-source.js"
import { snapshotKey } from "../ingest/stage-snapshot.js"
import {
  guardTenantLifecycleWrite,
  isTenantLifecycleWriteRejected,
  tenantLifecycleWriteRejected,
} from "../db/tenant-lifecycle-fence.js"
import {
  authorizeHostPrincipal,
  hostId,
  inAuthorizedHostSpace,
  type AuthorizedHostSpace,
  type HostPrincipalScope,
  type HostSpaceScope,
} from "../tenancy/host-scope.js"

export type ContentStoragePortErrorCode =
  | "invalid_request"
  | "not_found"
  | "object_store_unavailable"
  | "object_store_request_failed"
  | "corrupt_capture"
  | "upload_not_found"
  | "upload_invalid"
  | "upload_conflict"
  | "upload_expired"
  | "upload_size_mismatch"
  | "upload_media_type_mismatch"
  | "upload_integrity_mismatch"

export type ContentStorageFailureCategory =
  | "tls"
  | "network"
  | "credential"
  | "bucket_missing"
  | "unknown"

/** Safe public storage error. Provider causes and object keys never cross this boundary. */
export class ContentStoragePortError extends Error {
  override readonly name = "ContentStoragePortError"

  constructor(
    readonly code: ContentStoragePortErrorCode,
    readonly status: number,
    message: string,
    readonly category?: ContentStorageFailureCategory,
  ) {
    super(message)
  }
}

export type StoredBlob = {
  readonly ref: string
  readonly sizeBytes: number
}

export type LoadedBlob = {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly filename: string | null
}

export type StoredBlobMetadata = {
  readonly mime: string
  readonly filename: string | null
  readonly size: number
  readonly checksumSha256: string
}

export type CaptureProjection = {
  readonly id: string
  readonly kind: string
  readonly meta: Readonly<Record<string, unknown>>
  readonly provenance: Readonly<Record<string, unknown>>
  readonly text?: string
}

export type SnapshotProjection =
  | { readonly kind: "html"; readonly html: string }
  | { readonly kind: "missing"; readonly jobQueued: boolean }

export type ContentCleanupFailure = {
  readonly code: ContentStoragePortErrorCode
  readonly category?: ContentStorageFailureCategory
}

export type ContentCleanupReceipt = {
  readonly claimed: number
  readonly processed: number
  readonly failed: number
  readonly failures: readonly ContentCleanupFailure[]
}

export type MirabaseContentStoragePort = {
  putBlob(input: HostSpaceScope & {
    readonly bytes: Uint8Array
    readonly mimeType?: string
    readonly filename?: string | null
  }): Promise<StoredBlob>
  readBlob(input: HostSpaceScope & { readonly ref: string }): Promise<LoadedBlob>
  objectCaptureForBlob(input: HostSpaceScope & {
    readonly ref: string
    readonly fallbackFilename?: string
    readonly fallbackMimeType?: string
  }): Promise<ObjectCaptureInput>
  readCapture(input: HostSpaceScope & { readonly versionId: string }): Promise<CaptureProjection | undefined>
  readSnapshot(input: HostSpaceScope & { readonly entryId: string }): Promise<SnapshotProjection>
  processBlobCleanup(input: HostPrincipalScope & { readonly limit?: number }): Promise<ContentCleanupReceipt>
}

const BLOB_OBJECT_PREFIX = "evo-blob-"
const BLOB_REF = /^[a-f0-9]{32}$/
const BLOB_CLEANUP_LEASE_SECONDS = 60
const BLOB_CLEANUP_OWNER_PREFIX = "blob-cleanup:"

const TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
])
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "ENETUNREACH",
  "EAI_AGAIN",
])
const CREDENTIAL_NAMES = new Set([
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "AccessDenied",
  "ExpiredToken",
  "InvalidToken",
  "UnrecognizedClientException",
])

function providerCategory(cause: unknown): ContentStorageFailureCategory {
  if (typeof cause !== "object" || cause === null) return "unknown"
  const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined
  const name = "name" in cause && typeof cause.name === "string" ? cause.name : undefined
  const metadata = "$metadata" in cause && typeof cause.$metadata === "object" && cause.$metadata !== null
    ? cause.$metadata
    : undefined
  const status = metadata !== undefined && "httpStatusCode" in metadata
    && typeof metadata.httpStatusCode === "number"
    ? metadata.httpStatusCode
    : undefined
  if (code !== undefined && TLS_CODES.has(code)) return "tls"
  if (code !== undefined && NETWORK_CODES.has(code)) return "network"
  if (name !== undefined && CREDENTIAL_NAMES.has(name)) return "credential"
  if (name === "NoSuchBucket" || status === 404) return "bucket_missing"
  if (status === 403) return "credential"
  return "unknown"
}

function toSafeStorageError(error: unknown): ContentStoragePortError {
  if (error instanceof ContentStoragePortError) return error
  if (error instanceof ObjectStoreError) {
    // The request-only original-byte stream has an integrity-specific provider code.
    // The runtime host storage port does not expose that read path, so keep its established
    // error vocabulary and collapse an impossible cross-boundary value to the neutral provider
    // failure rather than widening the lifecycle/host contract.
    const code: ContentStoragePortErrorCode = error.code === "object_stream_integrity_mismatch"
      ? "object_store_request_failed"
      : error.code
    const message = error.code === "upload_not_found"
      ? "blob not found"
      : error.code === "object_store_unavailable"
        ? "object storage is unavailable"
        : error.code === "object_store_request_failed"
          ? "object storage request failed"
          : "object storage rejected the request"
    return new ContentStoragePortError(
      code,
      error.status,
      message,
      code === "object_store_request_failed" ? providerCategory(error.cause) : undefined,
    )
  }
  if (error instanceof EngineError && error.code === "object_store_unavailable") {
    return new ContentStoragePortError("object_store_unavailable", 503, "object storage is unavailable")
  }
  return new ContentStoragePortError(
    "object_store_request_failed",
    503,
    "object storage request failed",
    providerCategory(error),
  )
}

function safeStorageError(error: unknown): never {
  throw toSafeStorageError(error)
}

function blobRef(value: unknown): string {
  const ref = hostId(value, "ref")
  if (!BLOB_REF.test(ref)) throw new ContentStoragePortError("not_found", 404, "blob not found")
  return ref
}

function sha256Base64(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64")
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function scopedNamespace(tenantId: string, spaceId: string): string {
  return `${sha256Hex(tenantId).slice(0, 24)}/${sha256Hex(spaceId).slice(0, 24)}`
}

function localBlobKey(scope: Pick<AuthorizedHostSpace, "tenantId" | "spaceId">, ref: string): string {
  return `runtime/host-content/${scopedNamespace(scope.tenantId, scope.spaceId)}/files/${ref}`
}

function localCaptureKey(
  scope: Pick<AuthorizedHostSpace, "tenantId" | "spaceId">,
  captureId: string,
): string {
  return `runtime/host-content/${scopedNamespace(scope.tenantId, scope.spaceId)}/captures/${captureId}.txt`
}

function localSnapshotKey(
  scope: Pick<AuthorizedHostSpace, "tenantId" | "spaceId">,
  versionId: string,
): string {
  return `runtime/host-content/${scopedNamespace(scope.tenantId, scope.spaceId)}/snapshots/${versionId}.html`
}

function scopedObjectId(spaceId: string, id: string): string {
  return `runtime-host-${sha256Hex(spaceId).slice(0, 24)}-${id}`
}

function objectId(ref: string): string {
  return `${BLOB_OBJECT_PREFIX}${ref}`
}

function metaObjectId(ref: string): string {
  return `${BLOB_OBJECT_PREFIX}${ref}-meta`
}

async function persistExternal(
  engine: Engine,
  tenantId: string,
  spaceId: string,
  ref: string,
  bytes: Uint8Array,
  metadata: StoredBlobMetadata,
): Promise<{ readonly objectRef: string; readonly metaObjectRef: string }> {
  const objects = requireExternalObjects(engine)
  const objectRef = await objects.putObject({
    tenantId,
    objectId: scopedObjectId(spaceId, objectId(ref)),
    body: bytes,
    mediaType: metadata.mime,
  })
  const metaObjectRef = await objects.putObject({
    tenantId,
    objectId: scopedObjectId(spaceId, metaObjectId(ref)),
    body: Buffer.from(JSON.stringify(metadata), "utf8"),
    mediaType: "application/json",
  })
  return { objectRef, metaObjectRef }
}

async function readSidecar(
  engine: Engine,
  tenantId: string,
  metaObjectRef: string,
): Promise<StoredBlobMetadata | undefined> {
  const objects = requireExternalObjects(engine)
  try {
    const bytes = await objects.readObject({
      tenantId,
      objectRef: metaObjectRef,
    })
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<StoredBlobMetadata>
    if (typeof parsed.size !== "number" || typeof parsed.checksumSha256 !== "string") {
      throw new ContentStoragePortError("corrupt_capture", 422, "blob metadata is malformed")
    }
    return {
      mime: typeof parsed.mime === "string" ? parsed.mime : "application/octet-stream",
      filename: typeof parsed.filename === "string" ? parsed.filename : null,
      size: parsed.size,
      checksumSha256: parsed.checksumSha256,
    }
  } catch (error) {
    if (error instanceof ObjectStoreError && error.code === "upload_not_found") return undefined
    if (error instanceof SyntaxError) {
      throw new ContentStoragePortError("corrupt_capture", 422, "blob metadata is malformed")
    }
    throw error
  }
}

type BlobOwnershipRow = {
  readonly local_key: string
  readonly object_ref: string
  readonly meta_object_ref: string
  readonly mime: string
  readonly filename: string | null
  readonly size_bytes: number | string
  readonly checksum_sha256: string
}

export type PreparedSpaceBlobRelocation = {
  readonly ref: string
  readonly source: {
    readonly localKey: string
    readonly objectRef: string
    readonly metaObjectRef: string
  }
  readonly target: {
    readonly localKey: string
    readonly objectRef: string
    readonly metaObjectRef: string
    readonly mime: string
    readonly filename: string | null
    readonly sizeBytes: number
    readonly checksumSha256: string
  }
}

export type SpaceBlobRelocationManifest = readonly {
  readonly ref: string
  readonly source: {
    readonly localKey: string
    readonly objectRef: string
    readonly metaObjectRef: string
    readonly mime: string
    readonly filename: string | null
    readonly sizeBytes: number
    readonly checksumSha256: string
  }
  readonly existingTarget?: PreparedSpaceBlobRelocation["target"] | undefined
}[]

/** Snapshot exact source generations and compatible destination facts while both Spaces are locked. */
export async function planSpaceBlobRelocation(
  engine: Engine,
  input: {
    readonly tenantId: string
    readonly sourceSpaceId: string
    readonly destinationSpaceId: string
  },
): Promise<SpaceBlobRelocationManifest> {
  const ownership = await engine.db.query<BlobOwnershipRow & {
    readonly space_id: string
    readonly ref: string
  }>(
    `SELECT space_id, local_key, object_ref, meta_object_ref, mime, filename,
            size_bytes::text AS size_bytes, checksum_sha256, ref
       FROM host_content_blobs
      WHERE tenant = $1 AND space_id = ANY($2::text[])
      ORDER BY space_id, ref
      FOR UPDATE`,
    [input.tenantId, [input.sourceSpaceId, input.destinationSpaceId].sort()],
  )
  const destination = new Map(
    ownership.rows
      .filter((row) => row.space_id === input.destinationSpaceId)
      .map((row) => [row.ref, row] as const),
  )
  const manifest: SpaceBlobRelocationManifest[number][] = []
  for (const source of ownership.rows.filter((row) => row.space_id === input.sourceSpaceId)) {
    const existing = destination.get(source.ref)
    if (existing !== undefined) {
      if (existing.checksum_sha256 !== source.checksum_sha256
        || ownershipSize(existing) !== ownershipSize(source)) {
        throw new ContentStoragePortError(
          "upload_conflict",
          409,
          "destination Space has conflicting blob content",
        )
      }
      manifest.push({
        ref: source.ref,
        source: {
          localKey: source.local_key,
          objectRef: source.object_ref,
          metaObjectRef: source.meta_object_ref,
          mime: source.mime,
          filename: source.filename,
          sizeBytes: ownershipSize(source),
          checksumSha256: source.checksum_sha256,
        },
        existingTarget: {
          localKey: existing.local_key,
          objectRef: existing.object_ref,
          metaObjectRef: existing.meta_object_ref,
          mime: existing.mime,
          filename: existing.filename,
          sizeBytes: ownershipSize(existing),
          checksumSha256: existing.checksum_sha256,
        },
      })
      continue
    }

    manifest.push({
      ref: source.ref,
      source: {
        localKey: source.local_key,
        objectRef: source.object_ref,
        metaObjectRef: source.meta_object_ref,
        mime: source.mime,
        filename: source.filename,
        sizeBytes: ownershipSize(source),
        checksumSha256: source.checksum_sha256,
      },
    })
  }
  return manifest
}

/** Copy one immutable phase-one manifest without consulting PostgreSQL. */
export async function materializeSpaceBlobRelocation(
  engine: Engine,
  input: {
    readonly tenantId: string
    readonly destinationSpaceId: string
    readonly manifest: SpaceBlobRelocationManifest
  },
): Promise<readonly PreparedSpaceBlobRelocation[]> {
  const prepared: PreparedSpaceBlobRelocation[] = []
  for (const item of input.manifest) {
    if (item.existingTarget !== undefined) {
      prepared.push({
        ref: item.ref,
        source: {
          localKey: item.source.localKey,
          objectRef: item.source.objectRef,
          metaObjectRef: item.source.metaObjectRef,
        },
        target: item.existingTarget,
      })
      continue
    }

    const metadata: StoredBlobMetadata = {
      mime: item.source.mime,
      filename: item.source.filename,
      size: item.source.sizeBytes,
      checksumSha256: item.source.checksumSha256,
    }
    const bytes = engine.l0.has(item.source.localKey)
      ? await engine.l0.getBytes(item.source.localKey)
      : await requireExternalObjects(engine).readObject({
          tenantId: input.tenantId,
          objectRef: item.source.objectRef,
        })
    verifyBlobIntegrity(item.ref, bytes, metadata)
    const targetKey = localBlobKey({
      tenantId: input.tenantId,
      spaceId: input.destinationSpaceId,
    }, item.ref)
    const external = await persistExternal(
      engine,
      input.tenantId,
      input.destinationSpaceId,
      item.ref,
      bytes,
      metadata,
    )
    let localTargetVerified = false
    if (engine.l0.has(targetKey)) {
      try {
        const localTarget = await engine.l0.getBytes(targetKey)
        verifyBlobIntegrity(item.ref, localTarget, metadata)
        localTargetVerified = true
      } catch {
        // A process may die while materializing the target. A same-length artifact is
        // not a completed copy; overwrite anything that cannot prove the frozen digest.
      }
    }
    if (!localTargetVerified) {
      await engine.l0.put(targetKey, bytes, {
        filename: metadata.filename ?? "blob.bin",
        mime: metadata.mime,
        size: metadata.size,
      })
    }
    prepared.push({
      ref: item.ref,
      source: {
        localKey: item.source.localKey,
        objectRef: item.source.objectRef,
        metaObjectRef: item.source.metaObjectRef,
      },
      target: {
        localKey: targetKey,
        objectRef: external.objectRef,
        metaObjectRef: external.metaObjectRef,
        mime: metadata.mime,
        filename: metadata.filename,
        sizeBytes: metadata.size,
        checksumSha256: metadata.checksumSha256,
      },
    })
  }
  return prepared
}

async function readBlobOwnership(
  scope: AuthorizedHostSpace,
  ref: string,
): Promise<BlobOwnershipRow | undefined> {
  const result = await scope.engine.db.query<BlobOwnershipRow>(
    `SELECT local_key, object_ref, meta_object_ref, mime, filename,
            size_bytes::text AS size_bytes, checksum_sha256
       FROM host_content_blobs
      WHERE tenant = $1 AND space_id = $2 AND ref = $3
      FOR SHARE`,
    [scope.tenantId, scope.spaceId, ref],
  )
  return result.rows[0]
}

async function writeBlobOwnership(
  scope: AuthorizedHostSpace,
  ref: string,
  localKey: string,
  external: { readonly objectRef: string; readonly metaObjectRef: string },
  metadata: StoredBlobMetadata,
): Promise<void> {
  const pendingCleanup = await scope.engine.db.query<{ readonly claim_token: string | null }>(
    `SELECT claim_token
       FROM host_content_blob_cleanup_outbox
      WHERE tenant = $1 AND processed_at IS NULL
        AND (local_key = $2 OR object_ref = $3 OR meta_object_ref = $4)
      FOR UPDATE`,
    [scope.tenantId, localKey, external.objectRef, external.metaObjectRef],
  )
  if (pendingCleanup.rows.some((row) => row.claim_token !== null)) {
    throw new ContentStoragePortError(
      "object_store_request_failed",
      503,
      "blob cleanup is in progress",
    )
  }
  // Keep unclaimed overlapping rows. Once this ownership commits, their provider phase will see
  // the live reference and preserve that exact key while still retiring any unshared siblings.
  await scope.engine.db.query(
    `INSERT INTO host_content_blobs (
       tenant, space_id, ref, local_key, object_ref, meta_object_ref,
       mime, filename, size_bytes, checksum_sha256
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (tenant, space_id, ref) DO UPDATE
       SET local_key = EXCLUDED.local_key,
           object_ref = EXCLUDED.object_ref,
           meta_object_ref = EXCLUDED.meta_object_ref,
           mime = EXCLUDED.mime,
           filename = EXCLUDED.filename,
           size_bytes = EXCLUDED.size_bytes,
           checksum_sha256 = EXCLUDED.checksum_sha256,
           updated_at = now()`,
    [
      scope.tenantId,
      scope.spaceId,
      ref,
      localKey,
      external.objectRef,
      external.metaObjectRef,
      metadata.mime,
      metadata.filename,
      metadata.size,
      metadata.checksumSha256,
    ],
  )
}

async function queueSupersededBlobGeneration(
  scope: AuthorizedHostSpace,
  ref: string,
  ownership: BlobOwnershipRow,
  next: {
    readonly localKey: string
    readonly objectRef: string
    readonly metaObjectRef: string
  },
): Promise<void> {
  await scope.engine.db.query(
     `INSERT INTO host_content_blob_cleanup_outbox (
       tenant, generation_id, space_id, ref, local_key, object_ref, meta_object_ref
     )
     SELECT $1,
            jsonb_build_array($2::text, $3::text, $4::text, $5::text, $6::text)::text,
            $2, $3, $4, $5, $6
      WHERE ($4::text, $5::text, $6::text)
        IS DISTINCT FROM ($7::text, $8::text, $9::text)
     ON CONFLICT (tenant, generation_id) DO NOTHING`,
    [
      scope.tenantId,
      scope.spaceId,
      ref,
      ownership.local_key,
      ownership.object_ref,
      ownership.meta_object_ref,
      next.localKey,
      next.objectRef,
      next.metaObjectRef,
    ],
  )
}

async function rehomeBlobGeneration(
  scope: AuthorizedHostSpace,
  ref: string,
  ownership: BlobOwnershipRow,
  bytes: Uint8Array,
  metadata: StoredBlobMetadata,
  localMetadata: Readonly<Record<string, unknown>>,
): Promise<void> {
  const external = await persistExternal(
    scope.engine,
    scope.tenantId,
    scope.spaceId,
    ref,
    bytes,
    metadata,
  )
  const targetKey = localBlobKey(scope, ref)
  if (!scope.engine.l0.has(targetKey) || ownership.local_key !== targetKey) {
    await scope.engine.l0.put(targetKey, bytes, { ...localMetadata })
  }
  // The durable cleanup rows and ledger transfer commit in the same host-Space transaction.
  // Physical writes happened first and are intentionally never described as PostgreSQL-atomic.
  await queueSupersededBlobGeneration(scope, ref, ownership, {
    localKey: targetKey,
    objectRef: external.objectRef,
    metaObjectRef: external.metaObjectRef,
  })
  await writeBlobOwnership(scope, ref, targetKey, external, metadata)
}

function allowlistedScalar(
  source: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Readonly<Record<string, unknown>> {
  return Object.fromEntries(keys.flatMap((key) => {
    const value = source[key]
    return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? [[key, value]]
      : []
  }))
}

function publicCaptureMeta(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return allowlistedScalar(value, ["kind", "filename", "mime", "size", "name", "url"])
}

function publicCaptureProvenance(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return allowlistedScalar(value, [
    "source_type",
    "tier",
    "write_intent",
    "title",
    "captured_at",
    "written_at",
    "updated_from",
  ])
}

async function assertVersionInSpace(
  scope: AuthorizedHostSpace,
  versionId: string,
): Promise<void> {
  const result = await scope.engine.db.query<{ readonly id: string }>(
    `SELECT version.id
       FROM versions AS version
       JOIN entries AS entry
         ON entry.id = version.entry_id AND entry.tenant = version.tenant
      WHERE version.id = $1 AND version.tenant = $2 AND entry.deleted = FALSE
        AND entry.collection_id = $3::text
      LIMIT 1
      FOR SHARE OF version, entry`,
    [versionId, scope.tenantId, scope.collectionId],
  )
  if (result.rows[0] === undefined) {
    throw new ContentStoragePortError("not_found", 404, "capture not found")
  }
}

function genuineMissing(error: unknown): boolean {
  if (error instanceof ObjectStoreError) return error.code === "upload_not_found"
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

function ownershipSize(row: BlobOwnershipRow): number {
  const size = typeof row.size_bytes === "number" ? row.size_bytes : Number.parseInt(row.size_bytes, 10)
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ContentStoragePortError("corrupt_capture", 422, "blob metadata is malformed")
  }
  return size
}

function verifyBlobIntegrity(ref: string, bytes: Uint8Array, metadata: StoredBlobMetadata): void {
  if (bytes.byteLength !== metadata.size
    || sha256Base64(bytes) !== metadata.checksumSha256
    || sha256Hex(bytes).slice(0, 32) !== ref) {
    throw new ContentStoragePortError("corrupt_capture", 422, "blob integrity check failed")
  }
}

export type TenantContentCleanupClaim = {
  readonly tenant: string
  readonly generation_id: string
  readonly space_id: string
  readonly ref: string
  readonly local_key: string
  readonly object_ref: string
  readonly meta_object_ref: string
}

async function deleteExternalIdempotently(
  engine: Engine,
  input: { readonly tenantId: string; readonly objectRef: string },
): Promise<void> {
  try {
    await requireExternalObjects(engine).deleteObject(input)
  } catch (error) {
    if (!genuineMissing(error)) throw error
  }
}

async function cleanupBlobGeneration(
  engine: Engine,
  row: TenantContentCleanupClaim,
): Promise<void> {
  // This autocommit reference read completes before provider I/O. Ordinary writers serialize with
  // the durable outbox claim before publishing an overlapping generation, so an in-flight cleanup
  // cannot observe "unreferenced" and then race a new ownership commit for the same physical key.
  const references = await engine.db.query<{
    readonly object_ref: string
    readonly meta_object_ref: string
    readonly local_key: string
  }>(
    `SELECT object_ref, meta_object_ref, local_key FROM host_content_blobs
      WHERE tenant = $1
        AND (object_ref = $2 OR meta_object_ref = $3 OR local_key = $4)
      ORDER BY space_id, ref`,
    [row.tenant, row.object_ref, row.meta_object_ref, row.local_key],
  )
  if (!references.rows.some((reference) => reference.object_ref === row.object_ref)) {
    await deleteExternalIdempotently(engine, {
      tenantId: row.tenant,
      objectRef: row.object_ref,
    })
  }
  if (!references.rows.some((reference) => reference.meta_object_ref === row.meta_object_ref)) {
    await deleteExternalIdempotently(engine, {
      tenantId: row.tenant,
      objectRef: row.meta_object_ref,
    })
  }
  if (!references.rows.some((reference) => reference.local_key === row.local_key)) {
    await engine.l0.delete(row.local_key)
  }
}

/** Provider-only half of tenant cleanup. Its database reference read is an autocommit statement. */
export async function cleanupTenantContentBlobClaim(
  engine: Engine,
  row: TenantContentCleanupClaim,
): Promise<ContentCleanupFailure | undefined> {
  try {
    await cleanupBlobGeneration(engine, row)
    return undefined
  } catch (error) {
    const safe = toSafeStorageError(error)
    return {
      code: safe.code,
      ...(safe.category === undefined ? {} : { category: safe.category }),
    }
  }
}

/**
 * Private tenant teardown seam. Current generations first enter the same durable cleanup outbox as
 * ordinary replacement, then ownership rows are removed so physical cleanup can prove the bytes are
 * unreferenced. Locator staging shares the relational transaction; provider deletes happen only
 * after that transaction commits and are coordinated by migration 0052's durable claims.
 */
export async function stageTenantContentBlobCleanup(
  tx: Transaction,
  tenantId: string,
): Promise<void> {
  await tx.query(
    `INSERT INTO host_content_blob_cleanup_outbox (
       tenant, generation_id, space_id, ref, local_key, object_ref, meta_object_ref
     )
     SELECT tenant,
            jsonb_build_array(space_id, ref, local_key, object_ref, meta_object_ref)::text,
            space_id, ref, local_key, object_ref, meta_object_ref
       FROM host_content_blobs
      WHERE tenant = $1
     ON CONFLICT (tenant, generation_id) DO NOTHING`,
    [tenantId],
  )
  await tx.query("DELETE FROM host_content_blobs WHERE tenant = $1", [tenantId])
}

async function nextBlobCleanupTenant(
  engine: Engine,
  input: { readonly tenantId?: string; readonly excludedTenants: readonly string[] },
): Promise<string | undefined> {
  const candidate = await engine.db.query<{ readonly tenant: string }>(
    `SELECT cleanup.tenant
       FROM host_content_blob_cleanup_outbox AS cleanup
       LEFT JOIN tenant_lifecycle_state AS lifecycle ON lifecycle.tenant = cleanup.tenant
      WHERE ($1::text IS NULL OR cleanup.tenant = $1)
        AND NOT (cleanup.tenant = ANY($2::text[]))
        AND cleanup.processed_at IS NULL
        AND (cleanup.claim_token IS NULL OR cleanup.claim_expires_at <= clock_timestamp())
        AND (lifecycle.state IS NULL OR lifecycle.state = 'active')
      ORDER BY cleanup.created_at, cleanup.tenant, cleanup.space_id, cleanup.ref, cleanup.generation_id
      LIMIT 1`,
    [input.tenantId ?? null, input.excludedTenants],
  )
  return candidate.rows[0]?.tenant
}

async function claimPendingBlobCleanup(
  engine: Engine,
  tenantId: string,
  ownerToken: string,
): Promise<TenantContentCleanupClaim | undefined> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, tenantId)
    const claimed = await tx.query<TenantContentCleanupClaim>(
      `WITH candidate AS (
         SELECT tenant, generation_id
           FROM host_content_blob_cleanup_outbox
          WHERE tenant = $1 AND processed_at IS NULL
            AND (claim_token IS NULL OR claim_expires_at <= clock_timestamp())
          ORDER BY created_at, space_id, ref, generation_id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE host_content_blob_cleanup_outbox AS cleanup
          SET claim_token = $2,
              claim_expires_at = clock_timestamp() + make_interval(secs => $3::int),
              updated_at = now()
         FROM candidate
        WHERE cleanup.tenant = candidate.tenant
          AND cleanup.generation_id = candidate.generation_id
          AND cleanup.processed_at IS NULL
          AND (cleanup.claim_token IS NULL OR cleanup.claim_expires_at <= clock_timestamp())
       RETURNING cleanup.tenant, cleanup.generation_id, cleanup.space_id, cleanup.ref,
                 cleanup.local_key, cleanup.object_ref, cleanup.meta_object_ref`,
      [tenantId, ownerToken, BLOB_CLEANUP_LEASE_SECONDS],
    )
    return claimed.rows[0]
  })
}

async function finalizePendingBlobCleanup(
  engine: Engine,
  row: TenantContentCleanupClaim,
  ownerToken: string,
  failure: ContentCleanupFailure | undefined,
): Promise<void> {
  await engine.db.transaction(async (tx) => {
    // A tenant deletion may begin after this ordinary worker committed its claim. Serialize on
    // the lifecycle row before the outbox row, but admit the exact claim-token CAS while the
    // tenant is `deleting`; otherwise the trigger would strand a legitimately completed claim
    // until lease expiry and force the tenant cleanup owner to retry much later.
    const lifecycle = await tx.query<{ readonly tenant: string }>(
      "SELECT tenant FROM tenant_lifecycle_state WHERE tenant = $1 FOR KEY SHARE",
      [row.tenant],
    )
    if (lifecycle.rows[0] === undefined) await guardTenantLifecycleWrite(tx, row.tenant)
    await tx.query("SELECT set_config($1, $2, TRUE)", [TENANT_TEARDOWN_GUC, row.tenant])
    const finalized = failure === undefined
      ? await tx.query<{ readonly generation_id: string }>(
          `DELETE FROM host_content_blob_cleanup_outbox
            WHERE tenant = $1 AND generation_id = $2 AND processed_at IS NULL
              AND claim_token = $3
          RETURNING generation_id`,
          [row.tenant, row.generation_id, ownerToken],
        )
      : await tx.query<{ readonly generation_id: string }>(
          `UPDATE host_content_blob_cleanup_outbox
              SET attempts = attempts + 1,
                  last_error = $4,
                  claim_token = NULL,
                  claim_expires_at = NULL,
                  updated_at = now()
            WHERE tenant = $1 AND generation_id = $2 AND processed_at IS NULL
              AND claim_token = $3
          RETURNING generation_id`,
          [row.tenant, row.generation_id, ownerToken, JSON.stringify(failure)],
        )
    if (finalized.rows[0] === undefined) {
      throw new EngineError(
        "operation_in_progress",
        409,
        "blob cleanup claim was lost",
        undefined,
        true,
      )
    }
  })
}

async function processPendingBlobCleanup(
  engine: Engine,
  input: { readonly tenantId?: string; readonly limit: number },
): Promise<ContentCleanupReceipt> {
  const limit = input.limit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new ContentStoragePortError("invalid_request", 422, "limit must be an integer from 1 to 100")
  }
  const failures: ContentCleanupFailure[] = []
  const excludedTenants: string[] = []
  let claimedCount = 0
  let processed = 0
  while (claimedCount < limit) {
    const tenantId = await nextBlobCleanupTenant(engine, {
      ...(input.tenantId === undefined ? {} : { tenantId: input.tenantId }),
      excludedTenants,
    })
    if (tenantId === undefined) break
    const ownerToken = `${BLOB_CLEANUP_OWNER_PREFIX}${randomUUID()}`
    let row: TenantContentCleanupClaim | undefined
    try {
      row = await claimPendingBlobCleanup(engine, tenantId, ownerToken)
    } catch (error) {
      if (!isTenantLifecycleWriteRejected(error)) throw error
      excludedTenants.push(tenantId)
      continue
    }
    if (row === undefined) continue
    claimedCount += 1
    const failure = await cleanupTenantContentBlobClaim(engine, row)
    if (failure !== undefined) failures.push(failure)
    await finalizePendingBlobCleanup(engine, row, ownerToken, failure)
    if (failure === undefined) processed += 1
  }
  return {
    claimed: claimedCount,
    processed,
    failed: failures.length,
    failures,
  }
}

/** Worker-only cross-tenant outbox drain. Authorization is the worker role, never a host principal. */
export async function processPendingBlobCleanupForWorker(
  engine: Engine,
  limit = 25,
): Promise<ContentCleanupReceipt> {
  return processPendingBlobCleanup(engine, { limit })
}

async function processBlobCleanup(
  engine: Engine,
  input: HostPrincipalScope & { readonly limit?: number },
): Promise<ContentCleanupReceipt> {
  const authorized = await authorizeHostPrincipal(engine, input, "knowledge:manage")
  return processPendingBlobCleanup(authorized.engine, {
    tenantId: authorized.tenantId,
    limit: input.limit ?? 25,
  })
}

/** Internal engine factory; package consumers call `createContentStoragePort(runtime)`. */
export function createMirabaseContentStoragePort(engine: Engine): MirabaseContentStoragePort {
  return Object.freeze({
    async putBlob(input): Promise<StoredBlob> {
      const authorizedScope = await inAuthorizedHostSpace(engine, input, "write", async (authorized) => ({
        tenantId: authorized.tenantId,
        spaceId: authorized.spaceId,
      }))
      const mime = input.mimeType?.trim() || "application/octet-stream"
      const filename = input.filename?.trim() || "blob.bin"
      const ref = sha256Hex(input.bytes).slice(0, 32)
      const key = localBlobKey(authorizedScope, ref)
      const metadata: StoredBlobMetadata = {
        mime,
        filename: input.filename?.trim() || null,
        size: input.bytes.byteLength,
        checksumSha256: sha256Base64(input.bytes),
      }
      let external: { readonly objectRef: string; readonly metaObjectRef: string }
      try {
        if (engine.l0.byteLength(key) !== input.bytes.byteLength) {
          await engine.l0.put(key, input.bytes, {
            filename,
            mime,
            size: input.bytes.byteLength,
            uploaded_at: new Date().toISOString(),
          })
        }
        external = await persistExternal(
          engine,
          authorizedScope.tenantId,
          authorizedScope.spaceId,
          ref,
          input.bytes,
          metadata,
        )
      } catch (error) {
        return safeStorageError(error)
      }
      try {
        return await inAuthorizedHostSpace(engine, input, "write", async (authorized) => {
          await writeBlobOwnership(authorized, ref, key, external, metadata)
          return { ref, sizeBytes: input.bytes.byteLength }
        })
      } catch (error) {
        // Placement names are content/Space deterministic. A retry overwrites the same bytes, and
        // immediate cleanup would race a concurrent identical writer before its ownership commit.
        if (isTenantLifecycleWriteRejected(error)) throw tenantLifecycleWriteRejected()
        if (error instanceof EngineError && error.code !== "object_store_unavailable") throw error
        return safeStorageError(error)
      }
    },

    async readBlob(input): Promise<LoadedBlob> {
      return inAuthorizedHostSpace(engine, input, "read", async (authorized) => {
        const ref = blobRef(input.ref)
        const ownership = await readBlobOwnership(authorized, ref)
        if (ownership === undefined) {
          throw new ContentStoragePortError("not_found", 404, "blob not found")
        }
        try {
        if (authorized.engine.l0.has(ownership.local_key)) {
          const bytes = await authorized.engine.l0.getBytes(ownership.local_key)
          const stored = (await authorized.engine.l0.getMeta(ownership.local_key)) ?? {}
          const mime = typeof stored["mime"] === "string" ? stored["mime"] : "application/octet-stream"
          const filename = typeof stored["filename"] === "string" ? stored["filename"] : null
          const metadata = {
            mime,
            filename,
            size: bytes.byteLength,
            checksumSha256: sha256Base64(bytes),
          }
          if (sha256Hex(bytes).slice(0, 32) !== ref) {
            throw new ContentStoragePortError("corrupt_capture", 422, "blob integrity check failed")
          }
          await rehomeBlobGeneration(authorized, ref, ownership, bytes, metadata, stored)
          return { bytes, mimeType: mime, filename }
        }
        const objects = requireExternalObjects(authorized.engine)
        const bytes = await objects.readObject({
          tenantId: authorized.tenantId,
          objectRef: ownership.object_ref,
        })
        const metadata = await readSidecar(authorized.engine, authorized.tenantId, ownership.meta_object_ref)
          ?? {
            mime: ownership.mime,
            filename: ownership.filename,
            size: ownershipSize(ownership),
            checksumSha256: ownership.checksum_sha256,
          }
        verifyBlobIntegrity(ref, bytes, metadata)
        await rehomeBlobGeneration(authorized, ref, ownership, bytes, metadata, {
          filename: metadata.filename ?? "blob.bin",
          mime: metadata.mime,
          size: metadata.size,
        })
        return {
          bytes,
          mimeType: metadata?.mime ?? "application/octet-stream",
          filename: metadata?.filename ?? null,
        }
      } catch (error) {
        return safeStorageError(error)
      }
      })
    },

    async objectCaptureForBlob(input): Promise<ObjectCaptureInput> {
      return inAuthorizedHostSpace(engine, input, "write", async (authorized) => {
        const ref = blobRef(input.ref)
        const ownership = await readBlobOwnership(authorized, ref)
        if (ownership === undefined) {
          throw new ContentStoragePortError("not_found", 404, "blob not found")
        }
        try {
        const sidecar = await readSidecar(authorized.engine, authorized.tenantId, ownership.meta_object_ref)
          ?? {
            mime: ownership.mime,
            filename: ownership.filename,
            size: ownershipSize(ownership),
            checksumSha256: ownership.checksum_sha256,
          }
        let fileName = input.fallbackFilename ?? sidecar?.filename ?? "upload.bin"
        let mediaType = input.fallbackMimeType ?? sidecar?.mime ?? "application/octet-stream"
        let contentLength = sidecar?.size
        let checksumSha256 = sidecar?.checksumSha256
        if (authorized.engine.l0.has(ownership.local_key)) {
          const bytes = await authorized.engine.l0.getBytes(ownership.local_key)
          const metadata = (await authorized.engine.l0.getMeta(ownership.local_key)) ?? {}
          if (typeof metadata["filename"] === "string") fileName = metadata["filename"]
          if (typeof metadata["mime"] === "string") mediaType = metadata["mime"]
          contentLength = bytes.byteLength
          checksumSha256 = sha256Base64(bytes)
        }
        if (contentLength === undefined || checksumSha256 === undefined) {
          throw new ContentStoragePortError("not_found", 404, "blob not found")
        }
        return {
          kind: "object",
          objectRef: ownership.object_ref,
          fileName,
          mediaType,
          contentLength,
          checksumSha256,
        }
      } catch (error) {
        return safeStorageError(error)
      }
      })
    },

    async readCapture(input): Promise<CaptureProjection | undefined> {
      return inAuthorizedHostSpace(engine, input, "read", async (authorized) => {
        const versionId = hostId(input.versionId, "versionId")
        await assertVersionInSpace(authorized, versionId)
        const capture = await loadCapture(authorized.engine, versionId)
        if (capture === undefined) return undefined
        let text: string | undefined
        if (capture.kind === "content" || capture.kind === "url"
          || capture.kind === "record" || capture.kind === "event") {
          const key = localCaptureKey(authorized, capture.id)
          try {
            if (authorized.engine.l0.has(key)) {
              text = await authorized.engine.l0.getText(key)
            } else {
              text = await captureText(authorized.engine, authorized.tenantId, capture)
              await authorized.engine.l0.put(key, text, { kind: capture.kind, version_id: versionId })
            }
          } catch (error) {
            if (genuineMissing(error)) return undefined
            return safeStorageError(error)
          }
        }
        return {
          id: capture.id,
          kind: capture.kind,
          meta: publicCaptureMeta(capture.meta),
          provenance: publicCaptureProvenance(capture.provenance),
          ...(text === undefined ? {} : { text }),
        }
      })
    },

    async readSnapshot(input): Promise<SnapshotProjection> {
      return inAuthorizedHostSpace(engine, input, "read", async (authorized) => {
      const entryId = hostId(input.entryId, "entryId")
      const entry = await authorized.engine.db.query<{
        readonly current_version_id: string | null
        readonly latest_version_id: string | null
      }>(
        `SELECT current_version_id, latest_version_id FROM entries
          WHERE id = $1 AND tenant = $2 AND deleted = FALSE
            AND collection_id = $3::text
          FOR SHARE`,
        [entryId, authorized.tenantId, authorized.collectionId],
      )
      const versionId = entry.rows[0]?.current_version_id ?? entry.rows[0]?.latest_version_id ?? null
      if (versionId === null) throw new ContentStoragePortError("not_found", 404, "entry not found")
      const key = localSnapshotKey(authorized, versionId)
      if (authorized.engine.l0.has(key)) {
        return { kind: "html", html: await authorized.engine.l0.getText(key) }
      }
      try {
        const canonicalKey = snapshotKey(versionId)
        if (authorized.engine.l0.has(canonicalKey)) {
          const html = await authorized.engine.l0.getText(canonicalKey)
          await authorized.engine.l0.put(key, html, { version_id: versionId })
          return { kind: "html", html }
        }
        const capture = await loadCapture(authorized.engine, versionId)
        if (capture?.kind === "url") {
          const payload = JSON.parse(
            await captureText(authorized.engine, authorized.tenantId, capture),
          ) as { readonly html?: unknown }
          if (typeof payload.html === "string" && payload.html.trim() !== "") {
            await authorized.engine.l0.put(key, payload.html, { version_id: versionId })
            return { kind: "html", html: payload.html }
          }
        }
      } catch (error) {
        if (!genuineMissing(error)) {
          if (error instanceof SyntaxError) {
            throw new ContentStoragePortError("corrupt_capture", 422, "capture payload is malformed")
          }
          return safeStorageError(error)
        }
      }
      await enqueueJob(authorized.engine.db, {
        tenant: authorized.tenantId,
        entryId,
        versionId,
        stage: "snapshot",
      })
      return { kind: "missing", jobQueued: true }
      })
    },

    processBlobCleanup(input): Promise<ContentCleanupReceipt> {
      return processBlobCleanup(engine, input)
    },
  })
}
