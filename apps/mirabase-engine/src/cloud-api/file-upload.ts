import { z } from "zod"

import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { assertBranchActive, requireBranch } from "../branches/store.js"
import { prepareVersion } from "../entries/entry-version.js"
import {
  BranchFileWriteSchema, commitUploadedBranchFile, preflightBranchWrite, type BranchFileTarget, type BranchFileWrite,
} from "./branches/file-ops.js"
import type { ParsedPath } from "../paths/normalize.js"
import { readWriteRoot } from "../paths/store.js"
import { assertPathInWriteRoot } from "../paths/write-root.js"
import { log } from "../observability/logger.js"
import type { AuthContext } from "../access/auth/index.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import { attributesNeedMain, EntryAttributeFields, type EntryAttributes } from "./entry-attributes.js"
import {
  assertWriteRoom, commitUploadedFile, FILE_SOURCE_TYPE, FileWriteSchema, preflightFileWrite,
  type FileCommit, type FilePreconditions, type FileTarget,
} from "./file-write.js"
import { parseIdempotencyKey } from "../requests/idempotency-key.js"
import type { ObjectStore } from "../object-store/index.js"
import {
  configuredObjectMaxBytes, MAX_MULTIPART_RESIGN_PARTS, MULTIPART_PART_SIZE_BYTES, MULTIPART_THRESHOLD_BYTES, uploadByteLimit,
} from "../object-store/validation.js"
import { readDeveloperEntry } from "./resources/developer-entry.js"
import { entryNotFound } from "../entries/entry-store.js"
import { assertUploadPending, authorizePendingUpload, authorizeUploadReceipt } from "./resources/upload-ingest.js"
import {
  attachSignedObject, completeUploadOnBranch, completeUploadWithEntry, insertPendingUpload, readUpload, UploadNoLongerPendingError, type UploadLedgerRecord,
} from "./resources/upload-ledger.js"
import {
  abortMultipartRecord, assertUploadVisible, idempotencyConflict, resignOpenUpload, withObjectStore,
} from "./resources/upload-commands.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopedIdempotencyKey, scopeEngine } from "../access/tenant-scope.js"
import { targetPath, virtualFileOptions } from "./tree-operations.js"

/**
 * Large file uploads on `/v2`. Ledger, parts and cleanup are the same as on `/v1`, with one difference: the target is a
 * path, and the entry is resolved in the transaction of complete (`upload_ledger.target_path`). Whether the path has a
 * file at initiation does not matter, and the state of the path at completion applies.
 *
 * The `/v1` fields `file_name`, `title`, `source_type` and `operation` are not accepted: a file's name is its path, and
 * the path decides between create and update. Multipart only: `PUT` covers files up to 16 MiB.
 */
export const UPLOAD_URL_TTL_SECONDS = 300

export const CreateUploadRequestSchema = z.object({
  path: z.string().min(1).max(8192),
  size: z.number().int().positive().safe(),
  media_type: z.string().min(1).max(255),
  checksum_sha256: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
}).strict()

export const UploadPartsRequestSchema = z.object({
  part_numbers: z.array(z.number().int().positive().safe()).min(1).max(MAX_MULTIPART_RESIGN_PARTS),
}).strict()

export const CompleteUploadRequestSchema = z.object({
  parts: z.array(z.object({
    part_number: z.number().int().positive().safe(),
    etag: z.string().min(1).max(1024),
  }).strict()).min(1).max(10_000),
  /**
   * The caller's session that this file belongs to, as with `?session_id=` on a single `PUT`. Accepted on the main line
   * only.
   */
  session_id: z.string().trim().min(1).max(256).optional(),
  /**
   * Occurrence time, metadata and `memory_exclude` stored on the entry with this file; same meaning as the `PUT` query
   * parameters of the same names. Accepted on the main line only.
   */
  ...EntryAttributeFields,
}).strict()

export type DeveloperUpload = {
  readonly id: string
  readonly path: string
  readonly part_size: number
  readonly expires_at: string
}

function developerUpload(record: UploadLedgerRecord, path: string): DeveloperUpload {
  return { id: record.uploadId, path, part_size: MULTIPART_PART_SIZE_BYTES, expires_at: record.expiresAt.toISOString() }
}

function validationError(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

function uploadExpired(): EngineError {
  return new EngineError("upload_expired", 422, "upload session has expired", "upload_id")
}

export type CreateUploadCommand = {
  readonly spaceId: string
  readonly path: ParsedPath
  readonly size: number
  readonly mediaType: string
  readonly checksumSha256: string
  readonly idempotencyKey: string | undefined
  readonly branchId?: string | undefined
  readonly mode?: string | undefined
}

function assertUploadable(command: CreateUploadCommand, env: Engine["env"]): void {
  if (command.size <= MULTIPART_THRESHOLD_BYTES) {
    throw validationError(`files up to ${String(MULTIPART_THRESHOLD_BYTES)} bytes go through PUT`, "size")
  }
  const limit = uploadByteLimit("", command.mediaType, configuredObjectMaxBytes(env))
  if (command.size > limit) throw new EngineError("payload_too_large", 413, `file exceeds ${String(limit)} bytes`, "size")
}

function assertSameDeclaration(record: UploadLedgerRecord, command: CreateUploadCommand): void {
  if (record.spaceId !== command.spaceId || record.targetPath !== command.path.display || record.mediaType !== command.mediaType
    || record.targetBranchId !== command.branchId || record.targetMode !== command.mode
    || record.contentLength !== command.size || record.checksumSha256 !== command.checksumSha256) {
    throw new EngineError("conflict", 409, "Idempotency-Key was already used with different input", "Idempotency-Key")
  }
}

/**
 * Creates an upload. Without an `Idempotency-Key` a new one is generated: the ledger column is not nullable, and no key
 * means every call is a new upload.
 *
 * A replay with a key returns the same upload and keeps its multipart session: no URL is issued here and uploaded parts
 * must not be lost. `/v1` replaces the session because its receipt contains URLs, which cannot be recovered after a
 * lost response.
 */
export async function createUpload(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  limits: DeveloperApiLimits,
  command: CreateUploadCommand,
): Promise<DeveloperUpload> {
  assertUploadable(command, engine.env)
  const scoped = scopeEngine(engine, auth)
  const key = command.idempotencyKey === undefined ? newId("upl") : parseIdempotencyKey(command.idempotencyKey)
  const fileName = command.path.names.at(-1) ?? ""
  const outcome = await spaceWriteTransaction(scoped, async (tx) => {
    await authorizePendingUpload(tx, engine, auth, { spaceId: command.spaceId, targetEntryId: undefined })
    if (command.branchId !== undefined) {
      assertBranchActive(await requireBranch(tx, { tenantId: auth.tenant_id, spaceId: command.spaceId }, command.branchId))
    } else {
      // The write root is authoritative only in the transaction of complete; this early check keeps a caller from
      // uploading gigabytes to a path outside it.
      // The Space lock is already held by `authorizePendingUpload`. Branches are not subject to the write root.
      const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
      await assertPathInWriteRoot({ ...scope, tx, writeRoot: await readWriteRoot(tx, scope, auth.principal_id) }, command.path, "path")
    }
    const inserted = await insertPendingUpload(tx, {
      uploadId: newId("upl"),
      tenant: auth.tenant_id,
      principalId: auth.principal_id,
      spaceId: command.spaceId,
      operation: "create",
      sourceType: FILE_SOURCE_TYPE,
      title: fileName,
      fileName,
      mediaType: command.mediaType,
      contentLength: command.size,
      checksumSha256: command.checksumSha256,
      idempotencyKey: scopedIdempotencyKey(auth, key),
      transferMode: "multipart",
      targetEntryId: undefined,
      targetBaseVersionId: undefined,
      correctionReason: undefined,
      targetPath: command.path.display,
      ...(command.branchId === undefined ? {} : { targetBranchId: command.branchId }),
      ...(command.mode === undefined ? {} : { targetMode: command.mode }),
    })
    // The replay test here is the ledger row, known only at insert: an existing row is a retry, not a new write. When
    // the limit is exceeded the transaction rolls back and the row is not kept.
    if (inserted.created) await assertWriteRoom(tx, auth, limits, command.size)
    return inserted
  })
  const pending = outcome.record
  if (!outcome.created) {
    assertSameDeclaration(pending, command)
    if (pending.status !== "pending") throw idempotencyConflict(`upload is already ${pending.status}`)
    if (pending.expiresAt.getTime() <= Date.now()) throw uploadExpired()
    if (pending.multipartUploadId !== undefined) return developerUpload(pending, command.path.display)
  }
  // Signing is a network round trip and stays outside the transaction. The ledger is written before the session is
  // created, so a crash in between leaves nothing in the object store.
  const signed = await withObjectStore(() => objectStore.initiateMultipartUpload({
    tenantId: auth.tenant_id, principalId: auth.principal_id, uploadId: pending.uploadId,
    fileName, mediaType: pending.mediaType, contentLength: pending.contentLength, sessionExpiresAt: pending.expiresAt,
  }))
  const attached = await attachSignedObject(scoped.db, {
    tenant: auth.tenant_id, principalId: auth.principal_id, uploadId: pending.uploadId,
    objectRef: signed.objectRef, expiresAt: signed.expiresAt, multipartUploadId: signed.multipartUploadId, previousMultipartUploadId: null,
  })
  if (attached !== undefined) return developerUpload(attached, command.path.display)
  // Concurrent calls with the same key: the other one attached its session first, so the session created here is
  // unused.
  await withObjectStore(() => objectStore.abortMultipartUpload({
    tenantId: auth.tenant_id, objectRef: signed.objectRef, multipartUploadId: signed.multipartUploadId,
  }))
  const winner = await readUpload(scoped.db, pending)
  if (winner?.status !== "pending" || winner.multipartUploadId === undefined) throw idempotencyConflict("upload is no longer pending")
  return developerUpload(winner, command.path.display)
}

/**
 * The ledger is isolated by principal; this also applies the key's Space narrowing. `/v1` uploads do not exist on this
 * path and give the same 404 as a missing upload.
 */
async function readOwnUpload(
  engine: Engine,
  auth: AuthContext,
  uploadId: string,
): Promise<UploadLedgerRecord & { readonly targetPath: string }> {
  const record = await readUpload(scopeEngine(engine, auth).db, { tenant: auth.tenant_id, principalId: auth.principal_id, uploadId })
  assertUploadVisible(auth, record)
  const { targetPath: path } = record
  if (path === undefined) throw new EngineError("not_found", 404, "upload not found", "upload_id")
  return { ...record, targetPath: path }
}

/**
 * The upload session is completed, aborted or was never signed, so `parts`, `complete` and `abort` are impossible. None
 * of them accepts an idempotency key, so this is not a `conflict` on `idempotency_key`; the only way forward is a new
 * upload.
 */
function uploadNotOpen(message: string): EngineError {
  return new EngineError("upload_not_open", 409, message, "upload_id")
}

function openSession(record: UploadLedgerRecord): { readonly objectRef: string; readonly multipartUploadId: string } {
  if (record.status !== "pending") throw uploadNotOpen(`upload is already ${record.status}`)
  if (record.expiresAt.getTime() <= Date.now()) throw uploadExpired()
  const { objectRef, multipartUploadId } = record
  if (objectRef === undefined || multipartUploadId === undefined) throw uploadNotOpen("upload was never signed")
  return { objectRef, multipartUploadId }
}

export type DeveloperUploadParts = {
  readonly data: readonly { readonly part_number: number; readonly url: string }[]
  /** The requested parts already received, with the ETags needed to complete. */
  readonly received: readonly { readonly part_number: number; readonly etag: string }[]
  readonly expires_at: string
  readonly required_headers: Readonly<Record<string, string>>
}

/**
 * Parts already uploaded get no URL: the provider knows which have arrived, so the caller need not track them to
 * resume.
 */
export async function signUploadParts(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  limiter: DeveloperLimiter,
  command: { readonly uploadId: string; readonly partNumbers: readonly number[] },
): Promise<DeveloperUploadParts> {
  const record = await readOwnUpload(engine, auth, command.uploadId)
  const session = openSession(record)
  const signed = await withSpaceWriteSlot(limiter, auth, record.spaceId, () => resignOpenUpload(engine, auth, objectStore, {
    record, ...session, partNumbers: command.partNumbers, expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    transaction: (work) => spaceWriteTransaction(scopeEngine(engine, auth), work),
  }))
  log.info("upload.multipart_parts_resigned", { upload_id: record.uploadId, part_count: signed.parts.length })
  return {
    data: signed.parts.map((part) => ({ part_number: part.partNumber, url: part.uploadUrl })),
    received: (signed.received ?? []).map((part) => ({ part_number: part.partNumber, etag: part.eTag })),
    expires_at: signed.expiresAt.toISOString(),
    required_headers: signed.requiredHeaders,
  }
}

async function replayCompletion(engine: Engine, auth: AuthContext, record: UploadLedgerRecord): Promise<FileCommit | BranchFileWrite> {
  if (record.targetBranchId !== undefined) return BranchFileWriteSchema.parse(record.branchReceipt)
  const receipt = await authorizeUploadReceipt(engine, auth, record)
  const submitted = receipt.publicReceipt
  // The completion became a proposal: the ledger receipt records it and a replay returns the same 202 receipt.
  if (submitted?.status === "proposal_submitted") {
    return {
      applied: false, proposal_id: submitted.proposal_id, entry_id: submitted.entry_id,
      base_version_id: submitted.base_version_id, proposed_version_id: submitted.proposed_version_id,
    }
  }
  const entry = await readDeveloperEntry(engine.db, auth, receipt.entryId)
  if (entry === undefined) throw entryNotFound()
  const created = receipt.publicReceipt?.version_created !== false
  const parents = (await engine.db.query<{ readonly parent_version_ids: readonly string[] }>(
    "SELECT parent_version_ids FROM versions WHERE id = $1", [receipt.versionId],
  )).rows[0]?.parent_version_ids
  const previous = created ? parents?.[0] : undefined
  return FileWriteSchema.parse({
    entry, version_id: receipt.versionId, ...(previous === undefined ? {} : { previous_version_id: previous }), version_created: created,
  })
}

export type CompleteUploadCommand = {
  readonly uploadId: string
  readonly parts: readonly { readonly part_number: number; readonly etag: string }[]
  readonly preconditions: FilePreconditions
  /**
   * `Prefer: handling=proposal`: completion on someone else's file becomes a proposal. Uploads to a branch are not
   * subject to `proposal` and ignore it.
   */
  readonly proposal?: boolean
  /**
   * `session_id` of the request body, recorded on the version this completion writes. Ignored on replay of a completed
   * upload.
   */
  readonly sessionId?: string | undefined
  /** `occurred_at`, `metadata` and `memory_exclude` of the request body. Ignored on replay of a completed upload. */
  readonly attributes?: EntryAttributes | undefined
}

/**
 * Completes an upload. Replay is decided by the upload id, not `Idempotency-Key`: the ledger row identifies the
 * completion, and a completed upload returns the same version.
 *
 * Order: checks (no writes), complete the multipart upload, verify the bytes by streaming, then write the version and
 * claim the ledger in one transaction. A failure after the parts are assembled leaves the ledger pending; on retry the
 * provider recognizes the assembled object (see `completeMultipartUpload`), so the caller can fix `If-Match` and try
 * again.
 */
export async function completeUpload(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  context: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits },
  command: CompleteUploadCommand,
): Promise<FileCommit | BranchFileWrite> {
  const record = await readOwnUpload(engine, auth, command.uploadId)
  if (record.status === "completed") return replayCompletion(engine, auth, record)
  const session = openSession(record)
  const scoped = scopeEngine(engine, auth)
  if (record.targetBranchId !== undefined) {
    if (command.sessionId !== undefined) {
      throw new EngineError("validation_error", 422, "session_id is recorded on main only; a branch has no versions", "session_id")
    }
    if (command.attributes !== undefined) throw attributesNeedMain(command.attributes)
    return completeBranchUpload(engine, auth, objectStore, context, { command, record, session, branchId: record.targetBranchId })
  }
  const target: FileTarget = {
    spaceId: record.spaceId,
    path: targetPath(record.targetPath, "path", virtualFileOptions(engine)),
    field: "path",
    preconditions: command.preconditions,
    ledger: { key: undefined, operation: "v2:uploads:complete", input: null },
    ...(command.proposal === true ? { proposal: true } : {}),
    ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId }),
    ...(command.attributes === undefined ? {} : { attributes: command.attributes }),
  }
  return withSpaceWriteSlot(context.limiter, auth, record.spaceId, async () => {
    await assertWriteRoom(scoped.db, auth, context.limits, record.contentLength)
    await preflightFileWrite(engine, auth, target)
    await assertUploadPending(scoped.db, record)
    await withObjectStore(() => objectStore.completeMultipartUpload({
      tenantId: auth.tenant_id, principalId: auth.principal_id, ...session,
      parts: command.parts.map((part) => ({ partNumber: part.part_number, eTag: part.etag })),
      expectedMediaType: record.mediaType, expectedContentLength: record.contentLength,
    }))
    try {
      return await commitUploadedFile(engine, auth, context.limits, {
        ...target,
        capture: {
          kind: "object", objectRef: session.objectRef, fileName: record.fileName, mediaType: record.mediaType,
          contentLength: record.contentLength, checksumSha256: record.checksumSha256,
        },
        sha256: Buffer.from(record.checksumSha256, "base64").toString("hex"),
        onCommit: async (tx, written) => {
          await completeUploadWithEntry(tx, {
            tenant: auth.tenant_id, principalId: auth.principal_id, uploadId: record.uploadId, objectRef: session.objectRef,
            completionIdempotencyKey: `upload:${record.uploadId}`, ...written, anyRootStage: true,
          })
        },
      })
    } catch (error) {
      if (!(error instanceof UploadNoLongerPendingError)) throw error
      const winner = await readUpload(scoped.db, record)
      if (winner?.status === "completed") return replayCompletion(engine, auth, winner)
      throw uploadNotOpen("upload is no longer pending")
    }
  })
}

/**
 * Completes an upload to a branch: checks, assemble, verify bytes, then write the node and claim the ledger, in the
 * same order as on the main line. A failure after assembly also leaves the ledger pending, and on retry the provider
 * recognizes the assembled object.
 */
async function completeBranchUpload(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  context: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits },
  input: {
    readonly command: CompleteUploadCommand
    readonly record: UploadLedgerRecord & { readonly targetPath: string }
    readonly session: { readonly objectRef: string; readonly multipartUploadId: string }
    readonly branchId: string
  },
): Promise<BranchFileWrite> {
  const { command, record, session, branchId } = input
  const scoped = scopeEngine(engine, auth)
  const target: BranchFileTarget = {
    spaceId: record.spaceId, branchId, path: targetPath(record.targetPath, "path", virtualFileOptions(engine)), field: "path", preconditions: command.preconditions,
    ledger: { key: undefined, operation: "v2:uploads:complete", input: null },
  }
  return withSpaceWriteSlot(context.limiter, auth, record.spaceId, async () => {
    await preflightBranchWrite(engine, auth, context.limits, target)
    await assertUploadPending(scoped.db, record)
    await withObjectStore(() => objectStore.completeMultipartUpload({
      tenantId: auth.tenant_id, principalId: auth.principal_id, ...session,
      parts: command.parts.map((part) => ({ partNumber: part.part_number, eTag: part.etag })),
      expectedMediaType: record.mediaType, expectedContentLength: record.contentLength,
    }))
    // Only verifies the declared length and checksum by streaming; nothing is stored.
    await prepareVersion(scoped, {
      kind: "object", objectRef: session.objectRef, fileName: record.fileName, mediaType: record.mediaType,
      contentLength: record.contentLength, checksumSha256: record.checksumSha256,
    })
    try {
      return await commitUploadedBranchFile(engine, auth, context.limits, {
        ...target,
        objectRef: session.objectRef,
        sha256: Buffer.from(record.checksumSha256, "base64").toString("hex"),
        size: record.contentLength,
        mediaType: record.mediaType,
        mode: record.targetMode,
        onCommit: async (tx, write) => {
          await completeUploadOnBranch(tx, {
            tenant: auth.tenant_id, principalId: auth.principal_id, uploadId: record.uploadId, objectRef: session.objectRef,
            completionIdempotencyKey: `upload:${record.uploadId}`, receipt: write, unusedOrigin: !write.changed,
          })
        },
      })
    } catch (error) {
      if (!(error instanceof UploadNoLongerPendingError)) throw error
      const winner = await readUpload(scoped.db, record)
      if (winner?.status === "completed") return BranchFileWriteSchema.parse(winner.branchReceipt)
      throw uploadNotOpen("upload is no longer pending")
    }
  })
}

/** Aborts an upload. A repeated abort returns the same result; a completed upload is a 409. */
export async function abortUpload(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  uploadId: string,
): Promise<void> {
  const record = await readOwnUpload(engine, auth, uploadId)
  // A completed upload cannot be aborted. The function below is shared with `/v1` and reports a `conflict` on the
  // idempotency key field, so the `/v2` code is thrown here first.
  if (record.status === "completed") throw uploadNotOpen("upload is already completed")
  await abortMultipartRecord(engine, objectStore, auth, record, record.multipartUploadId)
}

