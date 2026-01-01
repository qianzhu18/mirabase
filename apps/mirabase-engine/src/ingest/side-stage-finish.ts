import type { Transaction } from "@mirabase/database"

import { noteProcessingStepFinished } from "../change-feed/feed.js"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { assertActiveLease, finishLeaseRun } from "../jobs/lease-guard.js"
import { signalJobReadyOnce } from "../jobs/wakeup.js"
import { takeDistillTurn } from "./distill-slots.js"
import type { JobRow } from "./job-row.js"

/** What a settled side stage job runs next: which version it repoints to and after how long. */
export type SideStageFollowUp = {
  readonly versionId: string
  readonly delaySeconds: number
  /**
   * Per-tenant spacing (distillation only): not earlier than the tenant's latest queued job of the same stage plus this
   * interval.
   */
  readonly spacingSeconds?: number
  /**
   * Books a slot when the developer API finds the tenant's hourly distillation count used up: not earlier than the
   * tenant's latest job of the same stage queued in the future plus this many seconds. Unlike `spacingSeconds`, jobs
   * already due do not count: when N backlog jobs come due together, the first goes to the next free slot and each
   * later one a slot behind the previous, so each is claimed once.
   */
  readonly slotSeconds?: number
  /**
   * Marks a job rescheduled far ahead (a booked slot, or distillation paused until next month on the developer API) as
   * parked (`jobs.parked`, migration 0126). Claiming by rank no longer reads it; once due it is found through the index
   * ordered by due time (`claimQueuedJob` in `jobs/fencing.ts`). This only selects the index, not whether the job can
   * be claimed. Jobs of other deployment modes do not set it.
   */
  readonly park?: boolean
}

/**
 * Settles a side stage job (classify / summarize / distill / cue): done when there is no follow-up, otherwise set back to
 * queued in place. The caller runs `assertActiveLease`, writes the result and decides the follow-up in the same
 * transaction.
 *
 * The result and the reschedule must be one transaction. If the job were committed as done and rescheduled separately,
 * a process exit in between would leave the entry with no queued job: reclaim scans only running jobs, and while
 * running this job blocks the one that publish or a Space move tries to enqueue through the per-entry dedup index
 * (migrations 0059 / 0067 / 0068, core migration 3). If the transaction fails, the job stays running and is reclaimed by lease.
 *
 * Rescheduling does not consume retries (attempts is reset). The fencing condition is identical to the completion
 * statement of `commitFencedJob`, and the spacing is computed as in `scheduleEntryDistillation`.
 */
export async function finishSideStageJob(
  tx: Transaction,
  job: JobRow,
  followUp: SideStageFollowUp | undefined,
): Promise<void> {
  if (followUp?.spacingSeconds !== undefined || followUp?.slotSeconds !== undefined) {
    await acquireStagePacingLock(tx, job.tenant, job.stage)
  }
  // When booking a slot, first look for a slot another Space should give up (the Spaces of one tenant take turns);
  // otherwise book at the end of the chain by the rules below.
  const turnAt = followUp?.slotSeconds === undefined ? undefined : await takeDistillTurn(tx, {
    jobId: job.id, tenant: job.tenant, earliestSeconds: followUp.delaySeconds, slotSeconds: followUp.slotSeconds,
  })
  const finished = await tx.query<{ readonly id: string }>(
    `UPDATE jobs
        SET status = CASE WHEN $3::boolean THEN 'queued' ELSE 'done' END,
            version_id = COALESCE($4, version_id),
            attempts = CASE WHEN $3::boolean THEN 0 ELSE attempts END,
            error = CASE WHEN $3::boolean THEN NULL ELSE error END,
            parked = $3::boolean AND $10::boolean,
            slot_at = NULL,
            run_after = CASE WHEN $3::boolean AND $11::timestamptz IS NOT NULL THEN GREATEST(
              now() + make_interval(secs => $5::double precision), $11::timestamptz
            ) WHEN $3::boolean THEN GREATEST(
              now() + make_interval(secs => $5::double precision),
              CASE WHEN $6::double precision IS NULL THEN '-infinity'::timestamptz ELSE COALESCE(
                (SELECT paced.run_after FROM jobs paced
                  WHERE paced.tenant = $7 AND paced.stage = $8 AND paced.status = 'queued'
                  ORDER BY paced.run_after DESC LIMIT 1),
                '-infinity'::timestamptz
              ) + make_interval(secs => $6::double precision) END,
              CASE WHEN $9::double precision IS NULL THEN '-infinity'::timestamptz ELSE COALESCE(
                (SELECT slot.run_after FROM jobs slot
                  WHERE slot.tenant = $7 AND slot.stage = $8 AND slot.status = 'queued' AND slot.run_after > now()
                  ORDER BY slot.run_after DESC LIMIT 1),
                '-infinity'::timestamptz
              ) + make_interval(secs => $9::double precision) END
            ) ELSE run_after END,
            worker_id = NULL,
            lease_token = NULL,
            heartbeat_at = NULL,
            lease_expires_at = NULL,
            updated_at = now()
      WHERE id = $1
        AND lease_token = $2
        AND status = 'running'
        AND cancel_requested_at IS NULL
        AND lease_expires_at > clock_timestamp()
      RETURNING id`,
    [
      job.id,
      job.leaseToken,
      followUp !== undefined,
      followUp?.versionId ?? null,
      followUp?.delaySeconds ?? 0,
      followUp?.spacingSeconds ?? null,
      job.tenant,
      job.stage,
      followUp?.slotSeconds ?? null,
      followUp?.park === true,
      turnAt ?? null,
    ],
  )
  if (finished.rows[0] === undefined) await assertActiveLease(tx, job)
  // The booked slot is recorded on the row (`slot_at = run_after`); later bookings identify slots and turns by it
  // (`distill-slots.ts`).
  if (followUp?.slotSeconds !== undefined) {
    await tx.query("UPDATE jobs SET slot_at = run_after WHERE id = $1 AND status = 'queued'", [job.id])
  }
  await finishLeaseRun(tx, job, { status: "succeeded" })
  if (followUp !== undefined) await signalJobReadyOnce(tx)
  await noteSideStageOutcome(tx, job, followUp)
}

/**
 * Bookkeeping after the step ends, done whether or not processing events are enabled:
 * - Repointed to another version: records the version it moved from (`jobs.moved_from_version_id`, migration 0135),
 *   whose step then reports `skipped`.
 * - Done with no follow-up: an earlier job of the same version and step that failed for good is marked dead with no
 *   reason, so the status no longer reports `failed`. Uses `jobs_version_outcome_ix` and usually changes no row.
 * - Any ending (done, rescheduled, parked) may complete the version: checked once before commit
 *   (`noteProcessingStepFinished`, a no-op when processing events are off).
 */
async function noteSideStageOutcome(tx: Transaction, job: JobRow, followUp: SideStageFollowUp | undefined): Promise<void> {
  if (followUp?.versionId !== undefined && followUp.versionId !== job.version_id) {
    await tx.query("UPDATE jobs SET moved_from_version_id = $2 WHERE id = $1", [job.id, job.version_id])
  }
  if (followUp === undefined) {
    await tx.query(
      `UPDATE jobs SET status = 'dead', updated_at = now()
        WHERE version_id = $1 AND stage = $2 AND status = 'failed' AND id <> $3`,
      [job.version_id, job.stage, job.id],
    )
  }
  noteProcessingStepFinished(tx, { entryId: job.entry_id, versionId: job.version_id, stage: job.stage })
}

/**
 * Repoints the queued side stage job when one is scheduled on a new version (shared by classify, summarize, distill
 * and cue). Records the version it moved from (`moved_from_version_id`) and, when processing events are on, checks
 * before commit whether that version is thereby complete.
 * `runAfterSql` is the caller's `run_after` expression with its original parameter numbers ($1 tenant, $2 entry, $3 new
 * version, $4 delay).
 */
export async function repointQueuedSideStage(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string; readonly stage: "classify" | "summarize" | "distill" | "cue" },
  runAfterSql: string,
  delay: number,
): Promise<number> {
  const rows = (await tx.query<{ readonly id: string; readonly previous: string }>(
    `WITH target AS (
       SELECT id, version_id AS previous FROM jobs
        WHERE tenant = $1 AND entry_id = $2 AND stage = $5 AND status = 'queued'
        FOR UPDATE
     )
     UPDATE jobs
        SET version_id = $3,
            moved_from_version_id = CASE WHEN target.previous <> $3 THEN target.previous ELSE jobs.moved_from_version_id END,
            run_after = ${runAfterSql},
            attempts = 0,
            updated_at = now()
       FROM target
      WHERE jobs.id = target.id
      RETURNING jobs.id, target.previous`,
    [input.tenant, input.entryId, input.versionId, delay, input.stage],
  )).rows
  for (const row of rows) {
    if (row.previous !== input.versionId) {
      noteProcessingStepFinished(tx, { entryId: input.entryId, versionId: row.previous, stage: input.stage })
    }
  }
  return rows.length
}

/**
 * Lock taken before enqueueing at "the tenant's latest queued job of the same stage plus the interval".
 *
 * Under READ COMMITTED two transactions enqueueing at once cannot see each other's uncommitted job, read the same
 * latest value and queue two jobs with no spacing. The lock is held until commit, and the statement that reads the
 * latest value starts only after the lock is taken, so its snapshot is later than the first transaction's commit. Only
 * the same tenant and stage are serialized. It must be taken inside a transaction: on an autocommit handle the lock is
 * released when the statement ends.
 */
export async function acquireStagePacingLock(tx: Transaction, tenant: string, stage: string): Promise<void> {
  await acquireAdvisoryXactLock(tx, ["jobs", "stage-pacing", stage, tenant])
}

/** Seconds before a side stage job rechecks an entry that is in the trash (soft delete) but not yet cleaned up. */
export const SOFT_DELETED_RECHECK_SECONDS = 60

export type LockedSideStageEntry = {
  readonly deleted: boolean
  readonly current_version_id: string | null
  readonly collection_id: string
  readonly memory_exclude: boolean
}

/**
 * Locks the entry when a side stage job commits (same lock order as publish and Space moves: after the jobs row, the
 * entry before anything else). A live entry, or one soft-deleted but not yet cleaned up (`cleanup_pending`, not
 * purged), can be locked; returns undefined after cleanup or purge.
 */
export async function lockSideStageEntry(tx: Transaction, job: JobRow): Promise<LockedSideStageEntry | undefined> {
  const result = await tx.query<LockedSideStageEntry>(
    `SELECT deleted, current_version_id, collection_id, memory_exclude FROM entries
      WHERE id = $1 AND tenant = $2
        AND (deleted = FALSE OR (deletion_status = 'cleanup_pending' AND deletion_mode IS DISTINCT FROM 'purge'))
      FOR UPDATE`,
    [job.entry_id, job.tenant],
  )
  return result.rows[0]
}

/**
 * Soft-deleted and not yet cleaned up: defer, do not mark done. Undoing the delete in this window keeps derived data
 * and reruns nothing (`restoreEntryInTransaction`), so a job that finished as done would leave the restored entry
 * without its summary, classification or distillation. The model is not called while deferred. After cleanup the entry
 * can no longer be locked and the job ends as done; a restore then reprocesses and publish schedules the stages again.
 */
export function deferWhileSoftDeleted(job: JobRow, entry: LockedSideStageEntry): SideStageFollowUp {
  return { versionId: entry.current_version_id ?? job.version_id, delaySeconds: SOFT_DELETED_RECHECK_SECONDS }
}
