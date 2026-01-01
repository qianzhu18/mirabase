import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import { z } from "zod"

import type { ExternalObjectStore } from "../entries/external-objects.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { log } from "../observability/logger.js"
import type { AuthContext } from "../access/auth/index.js"
import { spaceAccessMode, spaceAccessPredicate, spaceOwnerExpression } from "../access/space-access.js"
import { TREE_JOB_LEASE_SECONDS, TREE_JOB_RETENTION_DAYS, TreeJobLeaseLost, type LeasedTreeJob, type TreeJobResult } from "./store.js"

/**
 * What export jobs add on top of `tree_jobs`: the multipart upload in the cursor, progress, a terminal state with an
 * artifact, invalidation by purge and artifact retention. Same conventions as `store.ts`: time is compared only in SQL
 * and leases are fenced by token.
 */

/**
 * Cursor: the multipart upload opened by this claim. If the process dies, the next executor aborts it; a failed job
 * keeps it for the retention sweep.
 */
export const ExportCursorSchema = z.object({
  upload: z.object({ object_ref: z.string().min(1), upload_id: z.string().min(1) }).strict(),
}).strict()

export type ExportUpload = { readonly objectRef: string; readonly uploadId: string }

export function exportUploadOf(cursor: string | null): ExportUpload | undefined {
  if (cursor === null) return undefined
  const parsed = ExportCursorSchema.safeParse(JSON.parse(cursor))
  return parsed.success ? { objectRef: parsed.data.upload.object_ref, uploadId: parsed.data.upload.upload_id } : undefined
}

function uploadCursor(upload: ExportUpload): string {
  return JSON.stringify({ upload: { object_ref: upload.objectRef, upload_id: upload.uploadId } })
}

/**
 * Records a newly opened multipart upload in the cursor and renews the lease; the caller has already aborted the old
 * one. Throws `TreeJobLeaseLost` when the lease is no longer held, and the caller then aborts the upload it just opened
 * and lets go.
 */
export async function recordExportUpload(db: Queryable, job: LeasedTreeJob, upload: ExportUpload | undefined): Promise<void> {
  const rows = await db.query(
    `UPDATE tree_jobs
        SET cursor = $3, done_count = 0, lease_expires_at = now() + make_interval(secs => $4),
            next_run_at = now() + make_interval(secs => $4), updated_at = now()
      WHERE tenant = $1 AND id = $2 AND lease_token = $5 AND status = 'running'
      RETURNING id`,
    [job.tenant, job.id, upload === undefined ? null : uploadCursor(upload), TREE_JOB_LEASE_SECONDS, job.lease_token],
  )
  if (rows.rows.length === 0) throw new TreeJobLeaseLost()
}

/** Reports progress every 200 files and renews the lease. */
export async function reportExportProgress(db: Queryable, job: LeasedTreeJob, done: number, total: number): Promise<void> {
  const rows = await db.query(
    `UPDATE tree_jobs
        SET done_count = $3, total_count = $4, lease_expires_at = now() + make_interval(secs => $5),
            next_run_at = now() + make_interval(secs => $5), updated_at = now()
      WHERE tenant = $1 AND id = $2 AND lease_token = $6 AND status = 'running'
      RETURNING id`,
    [job.tenant, job.id, done, total, TREE_JOB_LEASE_SECONDS, job.lease_token],
  )
  if (rows.rows.length === 0) throw new TreeJobLeaseLost()
}

export type ExportArtifact = {
  readonly upload: ExportUpload
  readonly sizeBytes: number
  readonly sha256: string
  readonly result: TreeJobResult
}

/**
 * Writes the artifact and the succeeded terminal state, only if the job was not invalidated (`artifact_expires_at IS
 * NULL`). If a purge invalidated it, the job fails with `export_invalidated` and the cursor keeps the upload; the
 * caller deletes the object at once and the retention sweep collects what could not be deleted. The job row is locked
 * `FOR UPDATE`; it contends with purge invalidation (Space, then job row) on this row only, never in the opposite
 * order.
 */
export async function finishExport(tx: Transaction, job: LeasedTreeJob, artifact: ExportArtifact): Promise<"succeeded" | "invalidated"> {
  const locked = await tx.query<{ readonly invalidated: boolean }>(
    `SELECT artifact_expires_at IS NOT NULL AS invalidated FROM tree_jobs
      WHERE tenant = $1 AND id = $2 AND lease_token = $3 AND status = 'running' FOR UPDATE`,
    [job.tenant, job.id, job.lease_token],
  )
  const row = locked.rows[0]
  if (row === undefined) throw new TreeJobLeaseLost()
  if (row.invalidated) {
    await tx.query(
      `UPDATE tree_jobs
          SET status = 'failed', request = NULL, cursor = $3, error_code = 'export_invalidated', error_field = NULL,
              lease_token = NULL, lease_expires_at = NULL, finished_at = now(), updated_at = now()
        WHERE tenant = $1 AND id = $2`,
      [job.tenant, job.id, uploadCursor(artifact.upload)],
    )
    return "invalidated"
  }
  await tx.query(
    `UPDATE tree_jobs
        SET status = 'succeeded', request = NULL, cursor = NULL, lease_token = NULL, lease_expires_at = NULL,
            artifact_object_ref = $3, artifact_size_bytes = $4, artifact_sha256 = $5,
            artifact_expires_at = now() + make_interval(days => $6),
            result = $7::jsonb, done_count = COALESCE(total_count, done_count), finished_at = now(), updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [job.tenant, job.id, artifact.upload.objectRef, artifact.sizeBytes, artifact.sha256, TREE_JOB_RETENTION_DAYS, JSON.stringify(artifact.result)],
  )
  return "succeeded"
}

/**
 * Checks mid-run whether a purge already invalidated the job, so there is no point streaming further. Takes no lock;
 * the terminal step checks again.
 */
export async function exportInvalidated(db: Queryable, job: Pick<LeasedTreeJob, "tenant" | "id">): Promise<boolean> {
  const rows = await db.query<{ readonly invalidated: boolean }>(
    "SELECT artifact_expires_at IS NOT NULL AS invalidated FROM tree_jobs WHERE tenant = $1 AND id = $2",
    [job.tenant, job.id],
  )
  return rows.rows[0]?.invalidated === true
}

/**
 * A step of purge: an archive may contain bytes of the purged file, so every export in the entry's Space that has an
 * artifact, is running or holds an upload in its cursor is invalidated; the granularity is the whole Space. Queued jobs
 * that have not started are left alone: their manifest is read at execution and will no longer contain the file. Runs
 * in the same transaction as `erasePathsOfEntry`, after the Space lock (Space, then job row). The entry's tombstone row
 * keeps `collection_id`, so the Space is still known at purge.
 */
export async function invalidateSpaceExportsOfEntry(tx: Transaction, tenantId: string, entryId: string): Promise<void> {
  await tx.query(
    `UPDATE tree_jobs AS job
        SET artifact_expires_at = now(), updated_at = now()
      WHERE job.tenant = $1 AND job.kind = 'export'
        AND job.space_id = (SELECT e.collection_id FROM entries AS e WHERE e.tenant = $1 AND e.id = $2)
        AND (job.artifact_object_ref IS NOT NULL OR (job.finished_at IS NULL AND (job.status <> 'queued' OR job.cursor IS NOT NULL)))
        AND (job.artifact_expires_at IS NULL OR job.artifact_expires_at > now())`,
    [tenantId, entryId],
  )
}

/**
 * Narrowing a read root: an archive's content was decided by the initiator's read root at the time and is retained for
 * 7 days, and download checks only the initiator and Space visibility. When the member endpoint changes a member's
 * `read_root`, the same transaction invalidates that member's unfinished or artifact-holding exports in the Space
 * (readers get 410, a running job fails with `export_invalidated`), so revocation takes effect on async jobs as fast as
 * on requests. Same lock direction as purge invalidation: Space, then job row.
 */
export async function invalidateMemberExports(
  tx: Transaction,
  input: { readonly tenantId: string; readonly spaceId: string; readonly principalId: string },
): Promise<void> {
  await tx.query(
    `UPDATE tree_jobs AS job
        SET artifact_expires_at = now(), updated_at = now()
      WHERE job.tenant = $1 AND job.kind = 'export' AND job.space_id = $2 AND job.principal_id = $3
        AND (job.artifact_object_ref IS NOT NULL OR job.finished_at IS NULL)
        AND (job.artifact_expires_at IS NULL OR job.artifact_expires_at > now())`,
    [input.tenantId, input.spaceId, input.principalId],
  )
}

export type ExportArtifactRead = {
  readonly id: string
  readonly spaceId: string
  readonly kind: string
  readonly status: "queued" | "running" | "succeeded" | "failed"
  readonly objectRef: string | null
  readonly sizeBytes: number | null
  readonly sha256: string | null
  readonly expiresAt: string | null
  readonly expired: boolean
}

type ArtifactRow = {
  readonly id: string
  readonly space_id: string
  readonly kind: string
  readonly status: ExportArtifactRead["status"]
  readonly artifact_object_ref: string | null
  readonly artifact_size_bytes: string | null
  readonly artifact_sha256: string | null
  readonly expires_at: string | null
  readonly expired: boolean
}

/**
 * Read for `GET /v2/jobs/{id}/content-url`. Same visibility as `readTreeJob`: initiator or owner, and the Space is
 * visible including key narrowing.
 */
export async function readExportArtifact(queryable: Queryable, auth: AuthContext, jobId: string): Promise<ExportArtifactRead | undefined> {
  const rows = await queryable.query<ArtifactRow>(
    `SELECT j.id, j.space_id, j.kind, j.status, j.artifact_object_ref, j.artifact_size_bytes::text AS artifact_size_bytes,
            j.artifact_sha256, ${utcTimestampText("j.artifact_expires_at")} AS expires_at,
            COALESCE(j.artifact_expires_at <= now(), FALSE) AS expired
       FROM tree_jobs AS j
       JOIN collections AS s ON s.tenant = j.tenant AND s.id = j.space_id
      WHERE j.id = $1 AND j.tenant = $2
        AND (j.principal_id = $3 OR ${spaceOwnerExpression("s")} = $3)
        AND s.deleted = FALSE AND ${spaceAccessPredicate("s", "$3", spaceAccessMode(auth))}`,
    [jobId, auth.tenant_id, auth.principal_id],
  )
  const row = rows.rows[0]
  if (row === undefined) return undefined
  return {
    id: row.id, spaceId: row.space_id, kind: row.kind, status: row.status, objectRef: row.artifact_object_ref,
    sizeBytes: row.artifact_size_bytes === null ? null : Number(row.artifact_size_bytes), sha256: row.artifact_sha256,
    expiresAt: row.artifact_object_ref === null ? null : row.expires_at, expired: row.expired,
  }
}

type SweepRow = {
  readonly tenant: string
  readonly id: string
  readonly artifact_object_ref: string | null
  readonly cursor: string | null
  readonly expired: boolean
}

const SWEEP_BATCH = 100
const SWEEP_MAX_BATCHES = 20
/** Limit for one provider call, in addition to the S3 client's own request timeout. */
const OBJECT_CALL_TIMEOUT_MS = 10_000

/**
 * Retention: delete the object first, then clear the columns; the job row is deleted after 7 days only once the
 * artifact is gone (`sweepFinishedTreeJobs`). Two kinds are swept: expired or invalidated artifacts, and multipart
 * uploads left in the cursor of failed exports (abort the session, then delete an object that may already be merged).
 * Tenants being deleted are skipped; tenant deletion collects theirs. Object deletion is idempotent, so replicas
 * sweeping at once delete at most twice. A deployment without an object store does nothing.
 */
export async function sweepExportArtifacts(db: Db, objects: ExternalObjectStore | undefined, signal?: AbortSignal): Promise<number> {
  if (objects === undefined) return 0
  let cleared = 0
  const stopped = (): boolean => signal?.aborted === true
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch += 1) {
    if (stopped()) break
    const rows = (await runAcrossAllTenants("tree-jobs-export-artifacts", () => db.query<SweepRow>(
      `SELECT job.tenant, job.id, job.artifact_object_ref, job.cursor, COALESCE(job.artifact_expires_at <= now(), FALSE) AS expired
         FROM tree_jobs AS job
        WHERE job.kind = 'export'
          AND ((job.artifact_object_ref IS NOT NULL AND job.artifact_expires_at <= now())
            OR (job.finished_at IS NOT NULL AND job.cursor IS NOT NULL))
          AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = job.tenant AND state.state <> 'active')
        ORDER BY job.updated_at, job.id
        LIMIT $1`,
      [SWEEP_BATCH],
    ))).rows
    if (rows.length === 0) break
    for (const row of rows) {
      if (stopped()) break
      const callSignal = signal === undefined ? AbortSignal.timeout(OBJECT_CALL_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(OBJECT_CALL_TIMEOUT_MS)])
      try {
        const upload = exportUploadOf(row.cursor)
        if (upload !== undefined) {
          await objects.abortServerWriter?.({ tenantId: row.tenant, objectRef: upload.objectRef, uploadId: upload.uploadId, signal: callSignal })
        }
        if (row.artifact_object_ref !== null && row.expired) {
          await objects.deleteObject({ tenantId: row.tenant, objectRef: row.artifact_object_ref, signal: callSignal })
        }
      } catch (error) {
        // If the delete fails, keep the row and retry next round, so the object never becomes an orphan.
        log.warn("tree_jobs.export_artifact_sweep_failed", { job_id: row.id }, error)
        continue
      }
      await runAcrossAllTenants("tree-jobs-export-artifacts", () => db.query(
        `UPDATE tree_jobs
            SET cursor = CASE WHEN finished_at IS NOT NULL THEN NULL ELSE cursor END,
                artifact_object_ref = CASE WHEN artifact_expires_at <= now() THEN NULL ELSE artifact_object_ref END,
                artifact_size_bytes = CASE WHEN artifact_expires_at <= now() THEN NULL ELSE artifact_size_bytes END,
                artifact_sha256 = CASE WHEN artifact_expires_at <= now() THEN NULL ELSE artifact_sha256 END,
                updated_at = now()
          WHERE tenant = $1 AND id = $2 AND artifact_object_ref IS NOT DISTINCT FROM $3 AND cursor IS NOT DISTINCT FROM $4`,
        [row.tenant, row.id, row.artifact_object_ref, row.cursor],
      ))
      cleared += 1
    }
    if (rows.length < SWEEP_BATCH) break
  }
  return cleared
}
