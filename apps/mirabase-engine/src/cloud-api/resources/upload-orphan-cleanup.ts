import { randomUUID } from "node:crypto"

import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import type { Engine } from "../../engine.js"
import { log } from "../../observability/logger.js"
import {
  orphanUploadCleanupFailures,
  orphanUploadCleanupDuration,
  orphanUploadCleanupRecords,
  orphanUploadCleanupRuns,
} from "../../observability/metric-defs.js"
import { ObjectStoreError, type ObjectStore } from "../../object-store/index.js"
import { PrincipalIdSchema, TenantIdSchema, type PrincipalId, type TenantId } from "../../access/auth/model.js"

/**
 * Orphan-upload reaping is deliberately opt-in at deploy time.  A worker that is
 * missing either bound must refuse to start instead of silently choosing an
 * unreviewed scan rate or batch size.
 */
export const ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV = "MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS"
export const ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV = "MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE"

const MIN_INTERVAL_SECONDS = 60
const MAX_INTERVAL_SECONDS = 86_400
const MIN_BATCH_SIZE = 1
const MAX_BATCH_SIZE = 100
// Every provider call is bounded below this lease by its caller's shutdown and
// request timeouts.  A reclaimed claim is still safe because expired uploads
// can no longer be completed (the completion CAS checks expires_at).
const CLAIM_LEASE_SECONDS = 15 * 60
const OWNER_PREFIX = "orphan-upload-cleanup:"
const MAX_CLEANUP_ATTEMPTS = 8
const RETRY_BASE_SECONDS = 60
const RETRY_MAX_SECONDS = 6 * 60 * 60

export type OrphanUploadCleanupConfig = {
  readonly intervalMs: number
  readonly batchSize: number
}

export type OrphanUploadCleanupReceipt = {
  readonly claimed: number
  readonly aborted: number
  readonly deleted: number
  readonly failed: number
}

type OrphanUploadClaim = {
  readonly upload_id: string
  readonly tenant: TenantId
  readonly principal_id: PrincipalId
  readonly object_ref: string | null
  readonly multipart_upload_id: string | null
  readonly cleanup_attempts: number
}

type CleanupFailure = {
  readonly code: CleanupFailureCode
  readonly retryable: boolean
}

type CleanupFailureCode = "aborted" | "object_store_unavailable" | "object_store_request_failed" | "object_stream_integrity_mismatch" | "upload_invalid" | "upload_conflict" | "unknown"

/**
 * Each variable is checked on its own and every problem is returned, so the startup preflight (`startup-config.ts`)
 * reports them all at once.
 */
export function orphanUploadCleanupConfigProblems(environment: Readonly<Record<string, string | undefined>>): readonly Error[] {
  const problems: Error[] = []
  for (const [name, minimum, maximum] of [
    [ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV, MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS],
    [ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV, MIN_BATCH_SIZE, MAX_BATCH_SIZE],
  ] as const) {
    try {
      parseBoundedInteger(environment[name], name, minimum, maximum)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      problems.push(error)
    }
  }
  return problems
}

export function resolveOrphanUploadCleanupConfig(
  environment: Readonly<Record<string, string | undefined>>,
): OrphanUploadCleanupConfig {
  const intervalSeconds = parseBoundedInteger(
    environment[ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV],
    ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS_ENV,
    MIN_INTERVAL_SECONDS,
    MAX_INTERVAL_SECONDS,
  )
  const batchSize = parseBoundedInteger(
    environment[ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV],
    ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE_ENV,
    MIN_BATCH_SIZE,
    MAX_BATCH_SIZE,
  )
  return { intervalMs: intervalSeconds * 1_000, batchSize }
}

function parseBoundedInteger(raw: string | undefined, name: string, minimum: number, maximum: number): number {
  const value = raw?.trim()
  if (value === undefined || value === "") {
    throw new Error(`${name} is required when a cloud worker is enabled`)
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name}=${value} is invalid; expected an integer from ${minimum} to ${maximum}`)
  }
  return parsed
}

/**
 * Claims exactly one expired ledger row.  The claim is durable, lease-bound and
 * uses SKIP LOCKED, so worker replicas never perform provider I/O for the same
 * live claim.  Provider I/O happens after this transaction commits.
 * Single-PUT cancellation cannot revoke an issued URL. Keep its object reference
 * until expiry for one final deletion, including crashes after the abort CAS.
 * Successful cleanup clears that single-PUT reference so it cannot be claimed again.
 */
async function claimExpiredUpload(db: Db, ownerToken: string): Promise<OrphanUploadClaim | undefined> {
  return db.transaction(async (tx) => {
    const claimed = await tx.query<{
      readonly id: string
      readonly tenant: string
      readonly principal_id: string
      readonly object_ref: string | null
      readonly multipart_upload_id: string | null
      readonly cleanup_attempts: number
    }>(
      `WITH candidate AS (
         SELECT id
           FROM upload_ledger
          WHERE (((status = 'pending' OR (status = 'aborted' AND transfer_mode = 'single' AND object_ref IS NOT NULL)) AND expires_at <= clock_timestamp())
              OR (status = 'completed' AND unused_origin AND NOT EXISTS (SELECT 1 FROM captures WHERE object_ref = upload_ledger.object_ref)))
            AND cleanup_terminal_at IS NULL
            AND cleanup_next_attempt_at <= clock_timestamp()
            AND (cleanup_claim_token IS NULL OR cleanup_claim_expires_at <= clock_timestamp())
          ORDER BY expires_at, id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE upload_ledger AS ledger
          SET cleanup_claim_token = $1,
              cleanup_claim_expires_at = clock_timestamp() + make_interval(secs => $2::int),
              updated_at = now()
         FROM candidate
        WHERE ledger.id = candidate.id
          AND (((ledger.status = 'pending' OR (ledger.status = 'aborted' AND ledger.transfer_mode = 'single' AND ledger.object_ref IS NOT NULL)) AND ledger.expires_at <= clock_timestamp())
            OR (ledger.status = 'completed' AND ledger.unused_origin AND NOT EXISTS (SELECT 1 FROM captures WHERE object_ref = ledger.object_ref)))
          AND (ledger.cleanup_claim_token IS NULL OR ledger.cleanup_claim_expires_at <= clock_timestamp())
       RETURNING ledger.id, ledger.tenant, ledger.principal_id, ledger.object_ref,
                 ledger.multipart_upload_id, ledger.cleanup_attempts`,
      [ownerToken, CLAIM_LEASE_SECONDS],
    )
    const row = claimed.rows[0]
    if (row === undefined) return undefined
    return {
      upload_id: row.id,
      tenant: TenantIdSchema.parse(row.tenant),
      principal_id: PrincipalIdSchema.parse(row.principal_id),
      object_ref: row.object_ref,
      multipart_upload_id: row.multipart_upload_id,
      cleanup_attempts: row.cleanup_attempts,
    }
  })
}

async function finalizeClaim(
  db: Db,
  claim: OrphanUploadClaim,
  ownerToken: string,
  failure: CleanupFailure | undefined,
): Promise<boolean> {
  const attempts = claim.cleanup_attempts + 1
  const terminal = failure !== undefined && (!failure.retryable || attempts >= MAX_CLEANUP_ATTEMPTS)
  const retryAt = new Date(Date.now() + retryDelaySeconds(claim.cleanup_attempts) * 1_000).toISOString()
  const result = await db.query<{ readonly id: string }>(
    failure === undefined
      ? `UPDATE upload_ledger
            SET status = CASE WHEN status = 'completed' THEN 'completed' ELSE 'aborted' END, unused_origin = FALSE,
                object_ref = CASE WHEN status <> 'completed' AND transfer_mode = 'single' THEN NULL ELSE object_ref END,
                cleanup_claim_token = NULL,
                cleanup_claim_expires_at = NULL,
                cleanup_last_error = NULL,
                cleanup_next_attempt_at = clock_timestamp(),
                cleanup_terminal_at = NULL,
                cleanup_terminal_reason = NULL,
                updated_at = now()
          WHERE id = $1 AND tenant = $2 AND principal_id = $3
            AND (status = 'pending' OR (status = 'aborted' AND transfer_mode = 'single' AND object_ref IS NOT NULL) OR (status = 'completed' AND unused_origin)) AND cleanup_claim_token = $4
          RETURNING id`
      : `UPDATE upload_ledger
            SET cleanup_attempts = cleanup_attempts + 1,
                cleanup_last_error = $5,
                cleanup_claim_token = NULL,
                cleanup_claim_expires_at = NULL,
                cleanup_next_attempt_at = $6::timestamptz,
                cleanup_terminal_at = CASE WHEN $7 THEN clock_timestamp() ELSE NULL END,
                cleanup_terminal_reason = CASE WHEN $7 THEN $5 ELSE NULL END,
                updated_at = now()
          WHERE id = $1 AND tenant = $2 AND principal_id = $3
            AND (status = 'pending' OR (status = 'aborted' AND transfer_mode = 'single' AND object_ref IS NOT NULL) OR (status = 'completed' AND unused_origin)) AND cleanup_claim_token = $4
          RETURNING id`,
    failure === undefined
      ? [claim.upload_id, claim.tenant, claim.principal_id, ownerToken]
      : [claim.upload_id, claim.tenant, claim.principal_id, ownerToken, failure.code, retryAt, terminal],
  )
  return result.rows[0] !== undefined
}

function retryDelaySeconds(completedAttempts: number): number {
  return Math.min(RETRY_MAX_SECONDS, RETRY_BASE_SECONDS * 2 ** completedAttempts)
}

function cleanupFailure(error: unknown, signal: AbortSignal | undefined): CleanupFailure {
  if (signal?.aborted) return { code: "aborted", retryable: true }
  if (error instanceof ObjectStoreError) {
    switch (error.code) {
      case "object_store_unavailable":
      case "object_store_request_failed":
      case "object_stream_integrity_mismatch":
        return { code: error.code, retryable: true }
      case "upload_invalid":
        return { code: "upload_invalid", retryable: false }
      case "upload_conflict":
        return { code: "upload_conflict", retryable: false }
    }
  }
  return { code: "unknown", retryable: true }
}

function isMissingUpload(error: unknown): boolean {
  return error instanceof ObjectStoreError && error.code === "upload_not_found"
}

/**
 * Terminal rows are deliberately never auto-retried.  An operator who has
 * checked the provider may call this internal helper to reset one exact row;
 * there is intentionally no broad HTTP/admin endpoint for mass retries.
 */
export async function retryTerminalUploadCleanup(db: Db, scope: {
  readonly uploadId: string
  readonly tenant: TenantId
  readonly principalId: PrincipalId
}): Promise<boolean> {
  const result = await db.query<{ readonly id: string }>(
    `UPDATE upload_ledger
        SET cleanup_attempts = 0,
            cleanup_last_error = NULL,
            cleanup_next_attempt_at = clock_timestamp(),
            cleanup_terminal_at = NULL,
            cleanup_terminal_reason = NULL,
            updated_at = now()
      WHERE id = $1 AND tenant = $2 AND principal_id = $3
        AND (status = 'pending' OR (status = 'aborted' AND transfer_mode = 'single' AND object_ref IS NOT NULL) OR (status = 'completed' AND unused_origin)) AND cleanup_terminal_at IS NOT NULL
        AND cleanup_claim_token IS NULL
      RETURNING id`,
    [scope.uploadId, scope.tenant, scope.principalId],
  )
  return result.rows[0] !== undefined
}

/** Worker-only cross-tenant drain. It is bounded and safe to call from every replica. */
export async function processExpiredUploadsForWorker(
  engine: Engine,
  objectStore: ObjectStore,
  input: { readonly limit: number; readonly signal?: AbortSignal },
): Promise<OrphanUploadCleanupReceipt> {
  if (!Number.isSafeInteger(input.limit) || input.limit < MIN_BATCH_SIZE || input.limit > MAX_BATCH_SIZE) {
    throw new Error(`orphan upload cleanup limit must be an integer from ${MIN_BATCH_SIZE} to ${MAX_BATCH_SIZE}`)
  }
  const startedAt = performance.now()
  let claimed = 0
  let aborted = 0
  let deleted = 0
  let failed = 0

  try {
    await runAcrossAllTenants("orphan-upload-cleanup-worker", async () => {
      while (claimed < input.limit && !input.signal?.aborted) {
        const ownerToken = `${OWNER_PREFIX}${randomUUID()}`
        const claim = await claimExpiredUpload(engine.db, ownerToken)
        if (claim === undefined) break
        claimed += 1
        let failure: CleanupFailure | undefined
        try {
          if (claim.object_ref !== null) {
            if (claim.multipart_upload_id !== null) {
              try {
                await objectStore.abortMultipartUpload({
                  tenantId: claim.tenant,
                  objectRef: claim.object_ref,
                  multipartUploadId: claim.multipart_upload_id,
                  ...(input.signal === undefined ? {} : { signal: input.signal }),
                })
              } catch (error) {
                if (!isMissingUpload(error)) throw error
              }
              orphanUploadCleanupRecords.inc({ outcome: "multipart_aborted" })
            }
            try {
              await objectStore.deleteUpload({
                tenantId: claim.tenant,
                principalId: claim.principal_id,
                objectRef: claim.object_ref,
                ...(input.signal === undefined ? {} : { signal: input.signal }),
              })
            } catch (error) {
              if (!isMissingUpload(error)) throw error
            }
            deleted += 1
          }
          if (input.signal?.aborted) throw input.signal.reason ?? new Error("cleanup aborted")
        } catch (error) {
          failure = cleanupFailure(error, input.signal)
        }
        const finalized = await finalizeClaim(engine.db, claim, ownerToken, failure)
        if (failure === undefined && finalized) {
          aborted += 1
        } else if (failure !== undefined) {
          failed += 1
          const disposition = (!failure.retryable || claim.cleanup_attempts + 1 >= MAX_CLEANUP_ATTEMPTS)
            ? "terminal"
            : "retryable"
          orphanUploadCleanupFailures.inc({ disposition, code: failure.code })
          log.error("worker.orphan_upload_cleanup_failed", {
            upload_id: claim.upload_id,
            cleanup_failure_code: failure.code,
            cleanup_failure_disposition: disposition,
          })
        } else {
          // The tenant may have been deleted after our claim, or a lease owner
          // may have won after a long process pause.  In either case no retry is
          // needed from this worker: the surviving owner/state owns the result.
          log.warn("worker.orphan_upload_cleanup_claim_lost", { upload_id: claim.upload_id })
        }
      }
    })
    orphanUploadCleanupRuns.inc({ outcome: failed === 0 ? "succeeded" : "partial_failure" })
  } catch (error) {
    orphanUploadCleanupRuns.inc({ outcome: "failed" })
    throw error
  } finally {
    orphanUploadCleanupRecords.inc({ outcome: "claimed" }, claimed)
    orphanUploadCleanupRecords.inc({ outcome: "aborted" }, aborted)
    orphanUploadCleanupRecords.inc({ outcome: "deleted" }, deleted)
    orphanUploadCleanupRecords.inc({ outcome: "failed" }, failed)
    orphanUploadCleanupDuration.observe({}, (performance.now() - startedAt) / 1_000)
  }
  return { claimed, aborted, deleted, failed }
}
