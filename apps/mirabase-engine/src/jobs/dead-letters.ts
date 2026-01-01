import type { Queryable } from "@mirabase/database"

import { changeMark, noteProcessingStepFinished, recordProcessingEvent, rewindChanges } from "../change-feed/feed.js"
import { isMainChainStage } from "./main-chain.js"

/**
 * Reasons for a dead letter (`jobs.status = 'dead'` with a non-null `dead_reason`, migration 0123). Rows marked dead
 * when a failed entry is retried (`entries/entry-retry.ts`) carry no reason; only the watchdog writes one:
 *
 * - `reclaim_failed`: reclaiming the expired lease threw.
 * - `stranded_queued`: queued with its attempts used up (`attempts >= MAX_JOB_ATTEMPTS`). The claim statement skips it,
 *   yet it holds the unique index of active jobs and blocks the same version and stage from being queued again.
 * - `stuck_unleased`: running without a lease (`lease_token` or `lease_expires_at` is null), which reclaim never sees.
 *   The watchdog requeues it once and marks it dead the second time.
 * - `purge_retries_exhausted`: a purge still fails after its backoff retries (`jobs/watchdog.ts`); the operator is
 *   notified.
 *
 * The public API reports `dead` as `failed`, so callers see no new status. `jobs.error` keeps the last cause.
 */
export const DEAD_REASONS = ["reclaim_failed", "stranded_queued", "stuck_unleased", "purge_retries_exhausted"] as const
export type DeadReason = (typeof DEAD_REASONS)[number]

/**
 * Error stored on a main-chain version that is still in progress. It carries no error-code prefix, so the public API
 * reports the generic `job_failed`, as it does when reclaim runs out of attempts.
 */
export const DEAD_VERSION_ERROR = "processing abandoned after repeated failures"

export type DeadLetter = { readonly id: string; readonly tenant: string; readonly stage: string; readonly reason: DeadReason }

/**
 * Marks a job as a dead letter. Touches only rows that are queued, running or terminally failed (the last purge round).
 * A main-chain version still in progress is set to failed with it; a delete stage marks the entry `cleanup_failed`. The
 * version and entry statements run in a savepoint, so their failure cannot undo the dead-letter mark.
 */
export async function markJobDead(
  tx: Queryable,
  input: { readonly id: string; readonly reason: DeadReason; readonly error: string; readonly fromStatuses?: readonly string[] },
): Promise<DeadLetter | undefined> {
  const marked = await tx.query<{ readonly id: string; readonly tenant: string; readonly stage: string; readonly entry_id: string; readonly version_id: string; readonly lease_token: string | null }>(
    `WITH target AS (
       SELECT id, lease_token FROM jobs WHERE id = $1 AND status = ANY($4::text[]) FOR UPDATE
     )
     UPDATE jobs
        SET status = 'dead', dead_reason = $2, error = COALESCE(jobs.error, $3),
            worker_id = NULL, lease_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, updated_at = now()
       FROM target
      WHERE jobs.id = target.id
      RETURNING jobs.id, jobs.tenant, jobs.stage, jobs.entry_id, jobs.version_id, target.lease_token`,
    [input.id, input.reason, input.error, [...(input.fromStatuses ?? ["queued", "running"])]],
  )
  const row = marked.rows[0]
  if (row === undefined) return undefined
  if (row.lease_token !== null) {
    await tx.query(
      `UPDATE job_runs SET status = 'abandoned', error_code = 'DEAD_LETTERED', finished_at = now()
        WHERE lease_token = $1 AND status = 'running'`,
      [row.lease_token],
    )
  }
  // Rolling back to the savepoint also discards the processing events recorded since (`changeMark` / `rewindChanges`).
  const mark = changeMark(tx)
  await tx.query("SAVEPOINT dead_letter_side_effects")
  try {
    if (isMainChainStage(row.stage)) {
      const failed = await tx.query(
        `UPDATE versions SET status = 'failed', error = $2, updated_at = now()
          WHERE id = $1 AND status IN ('accepted', 'processing', 'indexed') RETURNING id`,
        [row.version_id, DEAD_VERSION_ERROR],
      )
      if (failed.rows.length > 0) {
        recordProcessingEvent(tx, { entryId: row.entry_id, versionId: row.version_id, op: "processing_failed", detail: { state: "failed", error_code: "job_failed" } })
      }
    } else if (row.stage === "cleanup" || row.stage === "purge") {
      await tx.query(
        "UPDATE entries SET deletion_status = 'cleanup_failed' WHERE id = $1 AND deletion_status = 'cleanup_pending'",
        [row.entry_id],
      )
    }
    await tx.query("RELEASE SAVEPOINT dead_letter_side_effects")
    noteProcessingStepFinished(tx, { entryId: row.entry_id, versionId: row.version_id, stage: row.stage })
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT dead_letter_side_effects")
    rewindChanges(tx, mark)
    await tx.query("RELEASE SAVEPOINT dead_letter_side_effects")
  }
  return { id: row.id, tenant: row.tenant, stage: row.stage, reason: input.reason }
}
