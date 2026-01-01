import type { AsrHints } from "../../recognition/asr-hints.js"
import type { DuplicateResolution } from "../../entries/write-deduplication.js"
import { cloudEntryWriteReceipt } from "../../entries/entry-store.js"
import type { Queryable, Transaction } from "@mirabase/database"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { updateEntryWithAuthority, type DurableUpdateRequest } from "../../entries/entries.js"
import {
  createEntryWithLedger,
  type DurableWriteLedger,
  type VersionWriteMetadata,
} from "../../entries/entry-create.js"
import {
  beginEntryWriteAuthority, lockEntryWriteTarget, sealEntryWriteActor,
} from "../../entries/entry-write-authority.js"
import type { ObjectCaptureInput } from "../../entries/entry-version.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../../authority/tier-policy.js"
import { authWriteIdentity } from "../../authority/write-authority.js"
import type { AuthContext } from "../../access/auth/index.js"
import { scopeEngine, scopedIdempotencyKey } from "../../access/tenant-scope.js"
import { entryNotFound } from "../../entries/entry-store.js"
import {
  completeUploadWithEntry,
  readUpload,
  UploadNoLongerPendingError,
  type UploadLedgerReceipt,
  type UploadLedgerRecord,
} from "./upload-ledger.js"

/**
 * Verified upload to Entry/Version/Job.
 *
 * The last step of a direct upload and the one place where the ledger and the write path must share a transaction:
 * `completeUploadWithEntry` runs as a `DurableWriteLedger` hook after the version and parse job are written and before
 * commit. Either side committing alone leaves a half-finished state that cannot heal; see that function in
 * `upload-ledger.ts`.
 *
 * `prepareVersion` verifies the hash of the original as a stream without loading the file into API memory. Parsing and
 * indexing are done by the worker.
 */

function uploadActor(auth: AuthContext) {
  return sealEntryWriteActor(authWriteIdentity(auth))
}

/**
 * A pending upload honors only the durably declared target. The current directory and binding are checked inside the
 * transaction the caller already owns.
 */
export async function authorizePendingUpload(
  tx: Transaction,
  engine: Engine,
  auth: AuthContext,
  target: Pick<UploadLedgerRecord, "spaceId" | "targetEntryId">,
): Promise<void> {
  const policy = await beginEntryWriteAuthority(tx, scopeEngine(engine, auth), uploadActor(auth), "write")
  try {
    await lockEntryWriteTarget(policy, {
      spaceId: target.spaceId,
      ...(target.targetEntryId === undefined ? {} : { entryId: target.targetEntryId }),
    })
  } catch (error) {
    // The public initiate contract names the declared target; principal or capability failures are outside what this
    // catch handles.
    if (target.targetEntryId === undefined && error instanceof EngineError
      && error.status === 404 && error.code === "not_found" && error.field === undefined) {
      throw new EngineError(error.code, error.status, error.message, "space_id")
    }
    throw error
  }
}

/**
 * A short transaction of its own before the provider call. A terminal state reached while waiting for the authorization
 * lock is replayed by the route.
 */
export async function preflightUploadCompletion(
  engine: Engine, auth: AuthContext, record: UploadLedgerRecord,
): Promise<void> {
  await scopeEngine(engine, auth).db.transaction(async (tx) => {
    await assertUploadPending(tx, record)
    await authorizePendingUpload(tx, engine, auth, record)
    // Another request may have completed while this one waited for the authorization lock; do not call the provider
    // again for a consumed multipart session.
    await assertUploadPending(tx, record)
  })
}

/**
 * Signals that the Space discovered for a completed receipt changed. It never propagates to the outer write-race
 * handler.
 */
class ReceiptSpaceChangedError extends Error {}

async function receiptSpace(tx: Transaction, tenantId: string, entryId: string): Promise<string | null | undefined> {
  return (await tx.query<{ readonly collection_id: string | null }>(
    "SELECT collection_id FROM entries WHERE tenant = $1 AND id = $2", [tenantId, entryId],
  )).rows[0]?.collection_id
}

/**
 * A completed receipt is authorized against the current binding of the result; the old pending target no longer
 * constrains a legitimate move or tombstone.
 */
export async function authorizeUploadReceipt(
  engine: Engine, auth: AuthContext, record: UploadLedgerRecord,
): Promise<UploadLedgerReceipt> {
  const scoped = scopeEngine(engine, auth)
  const authorize = (refreshLedger: boolean) => scoped.db.transaction(async (tx) => {
    const policy = await beginEntryWriteAuthority(tx, scoped, uploadActor(auth), "write")
    const current = refreshLedger ? await readUpload(tx, record) : record
    if (current === undefined) throw new EngineError("not_found", 404, "upload not found", "upload_id")
    if (current.status !== "completed" || current.completionIdempotencyKey !== record.completionIdempotencyKey) {
      throw new EngineError("conflict", 409, "upload completion changed", "idempotency_key")
    }
    const receipt = current.receipt
    if (receipt === undefined) {
      throw new EngineError("internal_error", 500, "completed upload has no entry receipt")
    }
    if (policy.reauthorizeReplay) {
      const discovered = await receiptSpace(tx, auth.tenant_id, receipt.entryId)
      if (typeof discovered !== "string") throw entryNotFound()
      try {
        // Pin this round's discovery: a move that happens while waiting for the old Space lock must not be masked by
        // loss of access to the old Space.
        await lockEntryWriteTarget(policy, { entryId: receipt.entryId, spaceId: discovered, includeDeleted: true })
      } catch (error) {
        const targetChanged = error instanceof EngineError
          && ((error.status === 404 && error.code === "not_found")
            || (error.status === 409 && error.code === "conflict" && error.field === "space_id"))
        if (targetChanged) {
          const latest = await receiptSpace(tx, auth.tenant_id, receipt.entryId)
          if (typeof latest === "string" && latest !== discovered) throw new ReceiptSpaceChangedError()
        }
        throw error
      }
    }
    return receipt
  })
  try {
    return await authorize(false)
  } catch (error) {
    if (!(error instanceof ReceiptSpaceChangedError)) throw error
  }
  // The old transaction has rolled back and released its locks. Re-read the ledger and authorize once more without
  // rerunning the provider call, CAS or write.
  try {
    return await authorize(true)
  } catch (error) {
    if (error instanceof ReceiptSpaceChangedError) {
      throw new EngineError("conflict", 409, "Entry changed Space during receipt authorization", "space_id")
    }
    throw error
  }
}

export async function assertUploadPending(queryable: Queryable, record: UploadLedgerRecord): Promise<void> {
  // No ledger row lock is taken; the final CAS alone decides who claims the pending, expiry or cleanup transition.
  const current = await readUpload(queryable, record)
  if (current?.status !== "pending") throw new UploadNoLongerPendingError(record.uploadId)
  // A retried initiate replaced the session (and with it the object key) in the meantime, so this completion is no
  // longer the one in the ledger.
  if (current.objectRef !== record.objectRef) throw new UploadNoLongerPendingError(record.uploadId)
}

/**
 * Maps the write intent in the ledger to the server-only external object input. `objectRef` can only come from the
 * ledger.
 */
function objectInput(record: UploadLedgerRecord, objectRef: string): ObjectCaptureInput {
  return {
    kind: "object",
    objectRef,
    fileName: record.fileName,
    mediaType: record.mediaType,
    contentLength: record.contentLength,
    checksumSha256: record.checksumSha256,
  }
}

function writeMetadata(record: UploadLedgerRecord): VersionWriteMetadata {
  return {
    title: record.title,
    operation: record.operation,
    ...(record.correctionReason === undefined ? {} : { reason: record.correctionReason }),
  }
}

/**
 * `append`, `replace` and `correct` do not branch in the domain layer: `updateEntry` detects conflicts by
 * `base_version_id` only and all three produce identical results. They map to `replace`, and provenance carries the
 * real operation, as in `entry-routes.ts`.
 */
function domainUpdateRequest(
  record: UploadLedgerRecord,
  input: ObjectCaptureInput,
  baseVersionId: string,
): DurableUpdateRequest {
  const shared = {
    base_version_id: baseVersionId,
    input,
    source: { source_type: record.sourceType, tier: "knowledge" as const },
  }
  return record.operation === "correct"
    ? { ...shared, operation: "correct", reason: record.correctionReason ?? "" }
    : { ...shared, operation: "replace" }
}

export async function ingestCompletedUpload(
  engine: Engine,
  auth: AuthContext,
  record: UploadLedgerRecord,
  input: { readonly objectRef: string; readonly asrHints?: AsrHints; readonly completionIdempotencyKey: string; readonly duplicateResolution?: DuplicateResolution },
): Promise<UploadLedgerReceipt> {
  const capture = { ...objectInput(record, input.objectRef), ...(input.asrHints === undefined ? {} : { asr_hints: input.asrHints }) }
  const scoped = scopeEngine(engine, auth)

  const actor = uploadActor(auth)
  const assertLedgerPending = (tx: Transaction) => assertUploadPending(tx, record)
  // Another request may have won by the time the provider returns. Switch to the shared replay first; the final
  // transaction covers the remaining race window.
  await assertUploadPending(scoped.db, record)

  let receipt: UploadLedgerReceipt | undefined
  const ledger: DurableWriteLedger = async (tx: Transaction, written): Promise<void> => {
    const completed = await completeUploadWithEntry(tx, {
      tenant: auth.tenant_id,
      principalId: auth.principal_id,
      uploadId: record.uploadId,
      objectRef: input.objectRef,
      completionIdempotencyKey: input.completionIdempotencyKey,
      entryId: written.entryId,
      versionId: written.versionId,
      versionCreated: written.versionCreated,
      ...(written.deduplicatedInto === undefined ? {} : { deduplicatedInto: written.deduplicatedInto }),
    })
    receipt = completed.receipt
  }

  if (record.operation === "create") {
    const created = await createEntryWithLedger(scoped, {
      request: {
        input: capture,
        source: {
          source_type: record.sourceType,
          collection_id: record.spaceId,
          tier: "knowledge",
        },
        // Do not enable content dedupe (same reason as in `entry-routes.ts`): the dedupe key does not include the
        // principal, so when two people in one tenant upload the same file the later one would get the earlier one's
        // entry_id.
        options: { dedupe: false },
        // The idempotency key is derived from upload_id: the ledger row maps one-to-one to the entry, and a replayed
        // complete is served from the ledger's terminal receipt and never reaches this point.
        idempotency_key: scopedIdempotencyKey(auth, `upload:${record.uploadId}`),
      },
      authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
      metadata: { ...writeMetadata(record), ...(input.duplicateResolution === undefined ? {} : { duplicateResolution: input.duplicateResolution }) },
      ledger,
      actor,
      assertLedgerPending,
    })
    if (created.needs_confirmation) return { entryId: created.entry_id, versionId: created.version_id, publicReceipt: await cloudEntryWriteReceipt(scoped.db, auth, created) }
    return requireReceipt(receipt)
  }

  const targetEntryId = record.targetEntryId
  const baseVersionId = record.targetBaseVersionId
  // A CHECK constraint guarantees both are present on non-create rows (migration 0027). Any other shape means schema
  // and code disagree; do not guess.
  if (targetEntryId === undefined || baseVersionId === undefined) {
    throw new EngineError("internal_error", 500, "upload ledger row has no write target")
  }
  const updated = await updateEntryWithAuthority(scoped, {
    entryId: targetEntryId,
    declaredSpaceId: record.spaceId,
    request: domainUpdateRequest(record, capture, baseVersionId),
    authorization: KNOWLEDGE_APPEND_AUTHORIZATION,
    metadata: writeMetadata(record),
    actor,
    ledger,
    assertLedgerPending,
  })
  if (updated === undefined) {
    await assertUploadPending(scoped.db, record)
    throw entryNotFound()
  }
  return requireReceipt(receipt)
}

function requireReceipt(receipt: UploadLedgerReceipt | undefined): UploadLedgerReceipt {
  if (receipt === undefined) {
    throw new EngineError("internal_error", 500, "upload write did not reach the ledger")
  }
  return receipt
}
