import { EntryWriteReceiptSchema, type EntryWriteReceipt } from "../../contracts/entry-contract.js"
import type { DeduplicatedInto } from "../../entries/write-deduplication.js"
import type { Db, Queryable, Transaction } from "@mirabase/database"
import { EngineError } from "../../engine-error.js"
import {
  PrincipalIdSchema,
  TenantIdSchema,
  type PrincipalId,
  type TenantId,
} from "../../access/auth/model.js"
import type { ObjectStoreCleanupCandidate } from "../../object-store/index.js"

export type UploadLedgerStatus = "pending" | "completed" | "aborted"
export type UploadLedgerOperation = "create" | "append" | "replace" | "correct"
export type UploadTransferMode = "single" | "multipart"

export type UploadLedgerRecord = {
  readonly uploadId: string
  readonly tenant: TenantId
  readonly principalId: PrincipalId
  /** An unsigned row has no object key, which means the object store holds no bytes for it. */
  readonly objectRef: string | undefined
  /** The multipart session is billable state on the provider side; it stays server-side for cleanup. */
  readonly multipartUploadId: string | undefined
  readonly transferMode: UploadTransferMode
  readonly spaceId: string
  readonly operation: UploadLedgerOperation
  readonly sourceType: string
  readonly title: string
  readonly fileName: string
  readonly mediaType: string
  readonly contentLength: number
  readonly checksumSha256: string
  readonly targetEntryId: string | undefined
  readonly targetBaseVersionId: string | undefined
  readonly correctionReason: string | undefined
  /**
   * The `/v2` target path exactly as the caller wrote it. `/v1` uploads have none. The entry is resolved in the
   * complete transaction.
   */
  readonly targetPath: string | undefined
  /**
   * A `/v2` upload written to a branch. Complete writes a node and creates no entry, so the receipt of such a row is
   * `branchReceipt`.
   */
  readonly targetBranchId: string | undefined
  readonly targetMode: string | undefined
  readonly branchReceipt: unknown
  readonly status: UploadLedgerStatus
  readonly idempotencyKey: string
  readonly completionIdempotencyKey: string | undefined
  /**
   * The receipt created at completion. Its three fields are present or absent together: they are written in the same
   * transaction as the Entry/Version/Job (`completeUploadWithEntry`), so a replayed complete reads its 202 receipt from
   * the ledger.
   */
  readonly receipt: UploadLedgerReceipt | undefined
  readonly expiresAt: Date
}

export type UploadLedgerReceipt = {
  readonly entryId: string
  readonly versionId: string
  readonly jobId?: string
  readonly publicReceipt?: EntryWriteReceipt
}

export type UploadLedgerScope = {
  readonly tenant: TenantId
  readonly principalId: PrincipalId
  readonly uploadId: string
}

export type PendingUploadInput = {
  readonly uploadId: string
  readonly tenant: TenantId
  readonly principalId: PrincipalId
  readonly spaceId: string
  readonly operation: UploadLedgerOperation
  readonly sourceType: string
  readonly title: string
  readonly fileName: string
  readonly mediaType: string
  readonly contentLength: number
  readonly checksumSha256: string
  readonly targetEntryId: string | undefined
  readonly targetBaseVersionId: string | undefined
  readonly correctionReason: string | undefined
  readonly targetPath?: string
  readonly targetBranchId?: string
  readonly targetMode?: string
  readonly idempotencyKey: string
  readonly transferMode: UploadTransferMode
}

export type PendingUploadOutcome = {
  readonly record: UploadLedgerRecord
  /**
   * False means the idempotency key already exists and `record` is the existing row; the caller must compare the
   * declarations itself.
   */
  readonly created: boolean
}

/**
 * How long an unsigned single-part pending row lives. After signing, the real expiry from the object store replaces it,
 * so this is only an upper bound that keeps a row whose signing step never returned from holding the idempotency key
 * forever. 15 minutes matches the lifetime limit of a presigned URL: an unsigned row has no reason to outlive a signed
 * one.
 */
const UNSIGNED_UPLOAD_GRACE = "15 minutes"
/** 2 GiB at 2 Mbit/s takes about 2.3 hours; this leaves margin for jitter. Re-signing and retries do not extend it. */
const MULTIPART_SESSION_LIFETIME = "4 hours"

// Always read timestamptz as ::text: the driver parses it into a millisecond JS Date while the database's now() has
// microseconds, so going through Date silently loses precision.
const LEDGER_COLUMNS = `
  id,
  tenant,
  principal_id,
  object_ref,
  multipart_upload_id,
  transfer_mode,
  library_id,
  operation,
  source_type,
  title,
  file_name,
  media_type,
  content_length,
  checksum_sha256,
  target_entry_id,
  target_base_version_id,
  correction_reason,
  target_path,
  target_branch_id,
  target_mode,
  status,
  idempotency_key,
  completion_idempotency_key,
  entry_id,
  version_id,
  job_id,
  completion_receipt,
  expires_at::text AS expires_at
`

type LedgerRow = {
  readonly id: string
  readonly tenant: string
  readonly principal_id: string
  readonly object_ref: string | null
  readonly multipart_upload_id: string | null
  readonly transfer_mode: string
  readonly library_id: string
  readonly operation: string
  readonly source_type: string
  readonly title: string
  readonly file_name: string
  readonly media_type: string
  readonly content_length: number
  readonly checksum_sha256: string
  readonly target_entry_id: string | null
  readonly target_base_version_id: string | null
  readonly correction_reason: string | null
  readonly target_path: string | null
  readonly target_branch_id: string | null
  readonly target_mode: string | null
  readonly status: string
  readonly idempotency_key: string
  readonly completion_idempotency_key: string | null
  readonly entry_id: string | null
  readonly version_id: string | null
  readonly job_id: string | null
  readonly completion_receipt: unknown
  readonly expires_at: string
}

function isStatus(value: string): value is UploadLedgerStatus {
  return value === "pending" || value === "completed" || value === "aborted"
}

function isOperation(value: string): value is UploadLedgerOperation {
  return value === "create" || value === "append" || value === "replace" || value === "correct"
}

function isTransferMode(value: string): value is UploadTransferMode {
  return value === "single" || value === "multipart"
}

/**
 * The three columns are all present or all absent because one UPDATE writes them. A missing one means the row was
 * edited by hand or the write path was split; fail loudly rather than build a partial receipt.
 */
function ledgerReceipt(row: LedgerRow): UploadLedgerReceipt | undefined {
  if (row.target_branch_id != null) return undefined
  if (row.completion_receipt != null) {
    const publicReceipt = EntryWriteReceiptSchema.parse(row.completion_receipt)
    if (row.entry_id === null || row.version_id === null) throw new EngineError("internal_error", 500, "upload ledger row has a partial receipt")
    return { entryId: row.entry_id, versionId: row.version_id, ...(row.job_id === null ? {} : { jobId: row.job_id }), publicReceipt }
  }
  if (row.entry_id === null && row.version_id === null && row.job_id === null) return undefined
  if (row.entry_id === null || row.version_id === null || row.job_id === null) {
    throw new EngineError("internal_error", 500, "upload ledger row has a partial receipt")
  }
  return { entryId: row.entry_id, versionId: row.version_id, jobId: row.job_id }
}

function ledgerRecord(row: LedgerRow): UploadLedgerRecord {
  // CHECK constraints keep these columns within their vocabularies. A value outside them means schema and code
  // disagree: a deployment error to raise, not input to degrade.
  if (!isStatus(row.status) || !isOperation(row.operation) || !isTransferMode(row.transfer_mode)) {
    throw new EngineError("internal_error", 500, "upload ledger row has an unknown state")
  }
  return {
    uploadId: row.id,
    tenant: TenantIdSchema.parse(row.tenant),
    principalId: PrincipalIdSchema.parse(row.principal_id),
    objectRef: row.object_ref ?? undefined,
    multipartUploadId: row.multipart_upload_id ?? undefined,
    transferMode: row.transfer_mode,
    spaceId: row.library_id,
    operation: row.operation,
    sourceType: row.source_type,
    title: row.title,
    fileName: row.file_name,
    mediaType: row.media_type,
    contentLength: row.content_length,
    checksumSha256: row.checksum_sha256,
    targetEntryId: row.target_entry_id ?? undefined,
    targetBaseVersionId: row.target_base_version_id ?? undefined,
    correctionReason: row.correction_reason ?? undefined,
    targetPath: row.target_path ?? undefined,
    targetBranchId: row.target_branch_id ?? undefined,
    targetMode: row.target_mode ?? undefined,
    branchReceipt: row.target_branch_id == null ? undefined : row.completion_receipt ?? undefined,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    completionIdempotencyKey: row.completion_idempotency_key ?? undefined,
    receipt: ledgerReceipt(row),
    expiresAt: new Date(row.expires_at),
  }
}

/**
 * Inserts a pending record. Idempotency uses `ON CONFLICT … DO NOTHING` plus a read-back, not check-then-insert: under
 * concurrent inserts with the same key the database decides, and an application-level check would only surface 23505 to
 * the caller.
 */
export async function insertPendingUpload(
  queryable: Queryable,
  input: PendingUploadInput,
): Promise<PendingUploadOutcome> {
  const inserted = await queryable.query<LedgerRow>(
    `INSERT INTO upload_ledger (
       id, tenant, principal_id, library_id, operation, source_type, title,
       file_name, media_type, content_length, checksum_sha256,
       target_entry_id, target_base_version_id, correction_reason,
       idempotency_key, transfer_mode, expires_at, target_path, target_branch_id, target_mode
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9, $10, $11,
       $12, $13, $14,
       $15, $16, now() + $17::interval, $18, $19, $20
     )
     ON CONFLICT ON CONSTRAINT upload_ledger_tenant_principal_idempotency_key_key DO NOTHING
     RETURNING ${LEDGER_COLUMNS}`,
    [
      input.uploadId,
      input.tenant,
      input.principalId,
      input.spaceId,
      input.operation,
      input.sourceType,
      input.title,
      input.fileName,
      input.mediaType,
      input.contentLength,
      input.checksumSha256,
      input.targetEntryId ?? null,
      input.targetBaseVersionId ?? null,
      input.correctionReason ?? null,
      input.idempotencyKey,
      input.transferMode,
      input.transferMode === "multipart" ? MULTIPART_SESSION_LIFETIME : UNSIGNED_UPLOAD_GRACE,
      input.targetPath ?? null,
      input.targetBranchId ?? null,
      input.targetMode ?? null,
    ],
  )
  const created = inserted.rows[0]
  if (created !== undefined) return { record: ledgerRecord(created), created: true }

  const existing = await queryable.query<LedgerRow>(
    `SELECT ${LEDGER_COLUMNS}
       FROM upload_ledger
      WHERE tenant = $1 AND principal_id = $2 AND idempotency_key = $3`,
    [input.tenant, input.principalId, input.idempotencyKey],
  )
  const row = existing.rows[0]
  // DO NOTHING can only fire on that unique constraint, so the read-back must find a row. If not, the constraint
  // changed or the row was deleted between the two statements; neither may be treated as "insert again".
  if (row === undefined) throw new EngineError("internal_error", 500, "upload ledger lost a conflicting row")
  return { record: ledgerRecord(row), created: false }
}

export async function readUpload(
  queryable: Queryable,
  scope: UploadLedgerScope,
): Promise<UploadLedgerRecord | undefined> {
  const result = await queryable.query<LedgerRow>(
    `SELECT ${LEDGER_COLUMNS}
       FROM upload_ledger
      WHERE id = $1 AND tenant = $2 AND principal_id = $3`,
    [scope.uploadId, scope.tenant, scope.principalId],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : ledgerRecord(row)
}

/**
 * Backfills the object key and the real expiry after signing. Writes only while the row is still pending.
 *
 * A multipart session is also compared against the session read at initiate before writing. Concurrent initiates with
 * the same key each see no session and each create one; only one write succeeds, and the loser gets `undefined` and
 * aborts the session it just created. Without the comparison the later write would overwrite the earlier one, the first
 * client's complete would be rejected, and its parts would vanish from the ledger with nobody to abort them.
 *
 * A single-part pending row may re-sign the same object after the URL expires. A row claimed by reclaim (including one
 * with an expired lease) must not be revived, or a provider delete still in flight could remove the re-uploaded bytes.
 * A row whose cleanup reached a terminal state must still be reset explicitly. The multipart session expiry fence is
 * unchanged.
 */
export async function attachSignedObject(
  queryable: Queryable,
  input: UploadLedgerScope & {
    readonly objectRef: string
    readonly expiresAt: Date
    readonly multipartUploadId?: string
    /**
     * Required on the multipart path: the session in the ledger at initiate (`null` when none). The single-part path
     * omits it and no comparison is made.
     */
    readonly previousMultipartUploadId?: string | null
  },
): Promise<UploadLedgerRecord | undefined> {
  const result = await queryable.query<LedgerRow>(
    `UPDATE upload_ledger
        SET object_ref = $1,
            expires_at = CASE WHEN transfer_mode = 'multipart' THEN expires_at ELSE $2::timestamptz END,
            multipart_upload_id = $3,
            updated_at = now()
      WHERE id = $4 AND tenant = $5 AND principal_id = $6 AND status = 'pending'
        AND (expires_at > clock_timestamp() OR (
          transfer_mode = 'single' AND cleanup_claim_token IS NULL AND cleanup_terminal_at IS NULL
        ))
        AND (cleanup_claim_token IS NULL OR cleanup_claim_expires_at <= clock_timestamp())
        AND (NOT $7::boolean OR multipart_upload_id IS NOT DISTINCT FROM $8::text)
      RETURNING ${LEDGER_COLUMNS}`,
    [
      input.objectRef,
      input.expiresAt.toISOString(),
      input.multipartUploadId ?? null,
      input.uploadId,
      input.tenant,
      input.principalId,
      input.previousMultipartUploadId !== undefined,
      input.previousMultipartUploadId ?? null,
    ],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : ledgerRecord(row)
}

/**
 * Claims this completion and backfills the receipt fields. Must be called in the transaction that creates the entry,
 * after the version and parse job (the `DurableWriteLedger` hook in `entry-create.ts`).
 *
 * The single UPDATE is both the claim and the backfill: zero rows for `WHERE status = 'pending'` means another
 * connection already completed this upload, so it throws and the whole transaction rolls back together with the
 * Entry/Version/Job just created. Of two concurrent completes only one creates an entry and the loser leaves nothing
 * behind.
 *
 * Do not split it into claim then backfill: a crash in between would leave a row with status=completed and no entry_id,
 * which can neither be retried nor produce a receipt.
 */
export async function completeUploadWithEntry(
  tx: Transaction,
  input: UploadLedgerScope & {
    /**
     * The object this completion merged and wrote into the capture. The multipart path has one object key per session:
     * if a retried initiate replaced the session, `object_ref` in the ledger is no longer this object, and the replaced
     * session must not reach completed, or the entry would point at an object that may later be overwritten or is no
     * longer recorded.
     */
    readonly objectRef: string
    readonly completionIdempotencyKey: string
    readonly entryId: string
    readonly versionId: string
    readonly versionCreated: boolean
    readonly deduplicatedInto?: DeduplicatedInto
    /**
     * Passed only by `/v2`, where "content unchanged" may land on a version produced by reprocessing whose root stage
     * is not necessarily parse. `/v1` is unchanged: a dedupe hit on such a version is still a 500 there.
     */
    readonly anyRootStage?: true
  },
): Promise<UploadLedgerRecord> {
  // The parse job is written in the same transaction as the version, so this read must find it. If not, enqueueing and
  // the version write were split, leaving an orphan version that cannot heal; fail loudly. Matches
  // `acceptedEntryReceipt` in `entry-store.ts` so one write has one job_id.
  const job = await tx.query<{ readonly id: string }>(
    `SELECT id FROM jobs
      WHERE version_id = $1 AND tenant = $2 AND (stage = 'parse' OR $3::boolean)
      ORDER BY stage = 'parse' DESC, created_at DESC, id DESC
      LIMIT 1`,
    [input.versionId, input.tenant, input.anyRootStage === true && !input.versionCreated],
  )
  const jobId = job.rows[0]?.id
  const proposal = (await tx.query<{ id: string; base_version_id: string }>(
    "SELECT id, base_version_id FROM change_proposals WHERE proposed_version_id = $1 AND tenant = $2", [input.versionId, input.tenant])).rows[0]
  if (jobId === undefined && proposal === undefined) throw new EngineError("internal_error", 500, "accepted upload version has no processing job")
  const publicReceipt = EntryWriteReceiptSchema.parse({ ...(proposal === undefined
    ? { entry_id: input.entryId, version_id: input.versionId, job_id: jobId, status: "accepted", version_created: input.versionCreated }
    : { entry_id: input.entryId, proposal_id: proposal.id, base_version_id: proposal.base_version_id, proposed_version_id: input.versionId, status: "proposal_submitted", message: "已提交建议", version_created: false }),
    ...(input.deduplicatedInto === undefined ? {} : { deduplicated_into: input.deduplicatedInto }) })
  const result = await tx.query<LedgerRow>(
    `UPDATE upload_ledger
        SET status = 'completed', completion_idempotency_key = $1,
            entry_id = $2, version_id = $3, job_id = $4, updated_at = now(), completion_receipt = $9::jsonb,
            unused_origin = NOT EXISTS (SELECT 1 FROM captures WHERE object_ref = $8)
      WHERE id = $5 AND tenant = $6 AND principal_id = $7 AND status = 'pending'
        AND object_ref = $8
        AND expires_at > clock_timestamp()
        AND (cleanup_claim_token IS NULL OR cleanup_claim_expires_at <= clock_timestamp())
      RETURNING ${LEDGER_COLUMNS}`,
    [
      input.completionIdempotencyKey,
      input.entryId,
      input.versionId,
      jobId ?? null,
      input.uploadId,
      input.tenant,
      input.principalId,
      input.objectRef,
      JSON.stringify(publicReceipt),
    ],
  )
  const row = result.rows[0]
  if (row === undefined) throw new UploadNoLongerPendingError(input.uploadId)
  return ledgerRecord(row)
}

/**
 * Completes a multipart upload onto a branch: the node points directly at this object, the ledger reaches its terminal
 * state and the reclaim job leaves it alone. When the content is unchanged the node does not use the object, and
 * `unused_origin` hands it to the reclaim job.
 */
export async function completeUploadOnBranch(
  tx: Transaction,
  input: UploadLedgerScope & {
    readonly objectRef: string
    readonly completionIdempotencyKey: string
    readonly receipt: unknown
    readonly unusedOrigin: boolean
  },
): Promise<void> {
  const result = await tx.query(
    `UPDATE upload_ledger
        SET status = 'completed', completion_idempotency_key = $1, updated_at = now(), completion_receipt = $2::jsonb, unused_origin = $7
      WHERE id = $3 AND tenant = $4 AND principal_id = $5 AND status = 'pending'
        AND object_ref = $6
        AND expires_at > clock_timestamp()
        AND (cleanup_claim_token IS NULL OR cleanup_claim_expires_at <= clock_timestamp())
      RETURNING id`,
    [input.completionIdempotencyKey, JSON.stringify(input.receipt), input.uploadId, input.tenant, input.principalId, input.objectRef, input.unusedOrigin],
  )
  if (result.rows.length === 0) throw new UploadNoLongerPendingError(input.uploadId)
}

/**
 * The claim failed. Deliberately not an `EngineError`: callers must tell "lost the race" from a real fault. For the
 * former, read back the winner's receipt and return it idempotently; the latter is rethrown as is.
 */
export class UploadNoLongerPendingError extends Error {
  override readonly name = "UploadNoLongerPendingError"

  constructor(readonly uploadId: string) {
    super(`upload ${uploadId} is no longer pending`)
  }
}

export async function markUploadAborted(
  queryable: Queryable,
  scope: UploadLedgerScope,
  /**
   * The session being abandoned (the object and multipart session that were read). If initiate replaced the session in
   * the meantime, the ledger no longer holds it: zero rows, and the caller reports the race result without marking the
   * new session aborted.
   */
  session: { readonly objectRef: string | undefined; readonly multipartUploadId: string | undefined },
): Promise<UploadLedgerRecord | undefined> {
  const result = await queryable.query<LedgerRow>(
    `UPDATE upload_ledger
        SET status = 'aborted', updated_at = now()
      WHERE id = $1 AND tenant = $2 AND principal_id = $3 AND status = 'pending'
        AND object_ref IS NOT DISTINCT FROM $4::text
        AND multipart_upload_id IS NOT DISTINCT FROM $5::text
      RETURNING ${LEDGER_COLUMNS}`,
    [scope.uploadId, scope.tenant, scope.principalId, session.objectRef ?? null, session.multipartUploadId ?? null],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : ledgerRecord(row)
}

/**
 * Re-checks the same session generation and cleanup lease before and after re-signing; a URL for an old session must
 * not be sent out after a network wait.
 */
export async function isPendingUploadSession(queryable: Queryable, record: UploadLedgerRecord): Promise<boolean> {
  const result = await queryable.query<{ readonly id: string }>(
    `SELECT id FROM upload_ledger
      WHERE id = $1 AND tenant = $2 AND principal_id = $3 AND status = 'pending'
        AND object_ref = $4 AND multipart_upload_id = $5
        AND expires_at > clock_timestamp()
        AND (cleanup_claim_token IS NULL OR cleanup_claim_expires_at <= clock_timestamp())`,
    [record.uploadId, record.tenant, record.principalId, record.objectRef, record.multipartUploadId],
  )
  return result.rows.length === 1
}

/**
 * Lists expired pending uploads for `ObjectStore.cleanupExpiredUploads`.
 *
 * Only rows with `object_ref` are listed: an unsigned row has no bytes in the object store, so asking the store to
 * delete it would be a wasted round trip. The ledger reclaims those itself (`markUploadAborted`).
 */
export async function listExpiredPendingUploads(
  db: Db,
  input: { readonly now: Date; readonly limit: number },
): Promise<readonly ObjectStoreCleanupCandidate[]> {
  const result = await db.query<{
    readonly tenant: string
    readonly principal_id: string
    readonly object_ref: string
    readonly expires_at: string
  }>(
    `SELECT tenant, principal_id, object_ref, expires_at::text AS expires_at
       FROM upload_ledger
      WHERE status = 'pending'
        AND object_ref IS NOT NULL
        AND expires_at <= $1::timestamptz
      ORDER BY expires_at, id
      LIMIT $2`,
    [input.now.toISOString(), input.limit],
  )
  return result.rows.map((row) => ({
    tenantId: TenantIdSchema.parse(row.tenant),
    principalId: PrincipalIdSchema.parse(row.principal_id),
    objectRef: row.object_ref,
    expiresAt: new Date(row.expires_at),
  }))
}
