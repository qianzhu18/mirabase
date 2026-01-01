// Upload ledger commands. Shared by the `/v1` upload routes (`upload-routes.ts`) and the developer API
// (`../file-upload.ts`).
import { EngineError } from "../../engine-error.js"
import type { Engine } from "../../engine.js"
import type { AuthContext } from "../../access/auth/index.js"
import { ObjectStoreError, type ObjectStore, type ObjectStoreMultipartPartUrls } from "../../object-store/index.js"
import type { WriteTransaction } from "../space-write-transaction.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { authorizePendingUpload } from "./upload-ingest.js"
import { isPendingUploadSession, markUploadAborted, readUpload, type UploadLedgerRecord } from "./upload-ledger.js"

/**
 * `ObjectStoreError` carries code, status and field, which are sent in the standard envelope. Thrown raw, `app.onError`
 * would flatten it to a 500 "internal error" and the caller could not tell an unconfigured store (503) from bytes not
 * yet uploaded (404) or a length mismatch (422).
 */
export async function withObjectStore<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ObjectStoreError) {
      throw new EngineError(error.code, error.status, error.message, error.field)
    }
    throw error
  }
}

export function idempotencyConflict(message: string): EngineError {
  return new EngineError("conflict", 409, message, "idempotency_key")
}

/** Cross-tenant, cross-principal and nonexistent uploads all return the same 404: existence itself is hidden. */
function inaccessibleUpload(): EngineError {
  return new EngineError("not_found", 404, "upload not found", "upload_id")
}

/**
 * An idempotency key names one intent; it is not an overwrite switch. The same key with a different declaration must
 * conflict, or the second call would write a different file to the object key signed for the first.
 */
/**
 * The ledger is isolated per principal, but a key of that principal may be narrowed to some Spaces: an upload outside
 * them gets the same answer as a nonexistent one. Checked after reading the ledger and before any status branch, so
 * neither abort nor replay can reach the other side.
 */
export function assertUploadVisible(
  auth: AuthContext,
  record: UploadLedgerRecord | undefined,
): asserts record is UploadLedgerRecord {
  const bound = auth.api_key?.allowed_space_ids
  if (record === undefined || (bound !== undefined && !bound.includes(record.spaceId))) throw inaccessibleUpload()
}

/**
 * Re-signs part URLs. Shared by the `/v1` and `/v2` parts routes. It requires the same current write access as
 * complete; provider I/O runs outside the transaction, and access and session generation are checked again afterwards.
 */
export async function resignOpenUpload(
  engine: Engine,
  auth: AuthContext,
  objectStore: ObjectStore,
  input: {
    readonly record: UploadLedgerRecord
    readonly objectRef: string
    readonly multipartUploadId: string
    readonly partNumbers: readonly number[]
    readonly expiresInSeconds?: number
    /** `/v1` omits it: no lock wait limit. `/v2` passes `spaceWriteTransaction`. */
    readonly transaction?: WriteTransaction
  },
): Promise<ObjectStoreMultipartPartUrls> {
  const { record, objectRef, multipartUploadId } = input
  const db = scopeEngine(engine, auth).db
  const assertOpen = async () => {
    if (record.expiresAt.getTime() <= Date.now()) throw new EngineError("upload_expired", 422, "upload session has expired", "upload_id")
    if (!(await isPendingUploadSession(db, record))) throw idempotencyConflict("upload session is no longer open")
  }
  await assertOpen()
  const transaction: WriteTransaction = input.transaction ?? ((work) => db.transaction(work))
  const authorize = async () => transaction((tx) => authorizePendingUpload(tx, engine, auth, record))
  await authorize()
  await assertOpen()
  const signed = await withObjectStore(() => objectStore.resignMultipartUploadParts({
    tenantId: auth.tenant_id, principalId: auth.principal_id, uploadId: record.uploadId,
    objectRef, multipartUploadId,
    fileName: record.fileName, mediaType: record.mediaType, contentLength: record.contentLength,
    partNumbers: input.partNumbers, sessionExpiresAt: record.expiresAt,
    ...(input.expiresInSeconds === undefined ? {} : { expiresInSeconds: input.expiresInSeconds }),
  }))
  await authorize()
  await assertOpen()
  return signed
}

/**
 * Aborts a multipart upload. Shared by `/v1` and `/v2`. A completed upload (entry created) cannot be aborted. `status
 * === "aborted"`: a repeated abort returns the same terminal state without calling the provider again.
 */
export async function abortMultipartRecord(
  engine: Engine,
  objectStore: ObjectStore,
  auth: AuthContext,
  record: UploadLedgerRecord,
  declaredSessionId: string | undefined,
): Promise<void> {
  const scope = { tenant: auth.tenant_id, principalId: auth.principal_id, uploadId: record.uploadId }
  if (record.status === "completed") throw idempotencyConflict("upload is already completed")
  if (record.transferMode !== "multipart") throw idempotencyConflict("upload was not initiated as multipart")
  if (record.status !== "pending") return
  const objectRef = record.objectRef
  if (objectRef !== undefined) {
    if (record.multipartUploadId === undefined || record.multipartUploadId !== declaredSessionId) {
      throw idempotencyConflict("multipart_upload_id does not match the initiated upload")
    }
    const multipartUploadId = record.multipartUploadId
    // Idempotent: a session already gone on the provider side counts as success (see `abortMultipartUpload` in the
    // adapter).
    await withObjectStore(() =>
      objectStore.abortMultipartUpload({
        tenantId: auth.tenant_id,
        objectRef,
        multipartUploadId,
      }),
    )
  }
  const marked = await markUploadAborted(engine.db, scope, {
    objectRef: record.objectRef,
    multipartUploadId: record.multipartUploadId,
  })
  if (marked === undefined) {
    // Zero rows: either a concurrent identical abort already wrote aborted (return the receipt as usual), or a retried
    // initiate replaced the session. That new session is not the target of this abort and must not be marked.
    const current = await readUpload(engine.db, scope)
    if (current?.status !== "aborted") {
      throw idempotencyConflict("the upload was re-initiated with a new multipart session")
    }
  }
}
