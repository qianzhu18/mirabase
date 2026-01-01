import { isMainChainStage } from "./main-chain.js"
import { isPostPublishRequestError } from "./failure-policy.js"
import { settleFreshText } from "../fresh-text/buffer.js"
import { noteProcessingStepFinished, recordProcessingEvent } from "../change-feed/feed.js"
import { fallBackFromUnusableLatest } from "../processing/fallback-latest.js"
import { z } from "zod"

import type { Db } from "../db/db.js"
import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"
import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import type { CapabilitySlot } from "../processing-contracts.js"
import {
  ContendedRetryError,
  DeferredRetryError,
  isPermanentProcessorError,
  dependencyOutageRetryDelaySeconds,
  isTransientDependencyFailure,
  isTransientProviderFailure,
  ProviderRateLimitError,
  resolveRateLimitBackoffSeconds,
  sanitizeProcessorError,
} from "../processing-contracts.js"
import { jobLeaseReclaimSkipped, processingFailures, projectionOutboxDead } from "../observability/metric-defs.js"
import { deadLetterProjectionWork, tryLockProjectionWork } from "../search-projection/outbox.js"
import { assertActiveLease, finishLeaseRun } from "./lease-guard.js"
import { BALANCE_PARK_SECONDS, BalanceInsufficientError } from "../processing-contracts/balance-insufficient.js"
import { lockActiveJobTenants } from "./tenant-fences.js"
import { lockExpiredReclaimCandidates } from "./reclaim-candidates.js"
import { markJobDead, type DeadLetter } from "./dead-letters.js"
import { queueStats } from "./queue-stats.js"
import { recordDeadLetter } from "./queue-events.js"
import { log } from "../observability/logger.js"
import type {
  CancellationRequestResult,
  FailureResult,
  ReclaimResult,
} from "./fencing.js"
import { MAX_EDIT_JOB_ATTEMPTS, MAX_JOB_ATTEMPTS, MAX_RATE_LIMITED_CLAIMS } from "./fencing.js"
import { JobStageSchema, type JobLease, type JobStage } from "./types.js"

const JobStatusSchema = z.object({ status: z.string() }).strict()

function recordProcessingFailure(stage: JobStage): void {
  if (stage === "cleanup" || stage === "purge" || stage === "projection") return
  processingFailures.inc({ chain: isMainChainStage(stage) ? "main" : "side", stage })
}

type FailureJob = Pick<JobLease, "tenant" | "entryId" | "versionId" | "stage">

/**
 * Returns the error code for processing events: the `code:` prefix of the stored failure reason when present, otherwise
 * the generic `job_failed`. `/v2` responses use the same rule.
 */
export function processingErrorCode(message: string | null | undefined): string {
  if (message === null || message === undefined || message.trim() === "") return "job_failed"
  return /^([a-z][a-z0-9_]*):/iu.exec(message)?.[1] ?? "job_failed"
}

/**
 * Shares the entry row lock with publish and edit, so current and latest cannot change between the decision and the
 * rollback of latest.
 */
async function lockFailureVersion(
  db: Parameters<typeof assertActiveLease>[0], job: FailureJob, skipLocked = false,
): Promise<"editing" | "initial" | "skipped"> {
  const main = isMainChainStage(job.stage)
  if (!main && job.stage !== "cleanup" && job.stage !== "purge") return "initial"
  const result = await db.query<{
    readonly current_version_id: string | null
    readonly parent_version_ids: string[] | null
    readonly current_status: string | null
    readonly current_has_chunks: boolean
    readonly skipped: boolean
  }>(
    `WITH locked AS (
       SELECT e.current_version_id, v.parent_version_ids, cv.status AS current_status,
              EXISTS (SELECT 1 FROM chunks c WHERE c.entry_id = e.id AND c.version_id = e.current_version_id) AS current_has_chunks
         FROM entries e LEFT JOIN versions v ON v.entry_id = e.id AND v.id = $2
         LEFT JOIN versions cv ON cv.entry_id = e.id AND cv.id = e.current_version_id
        WHERE e.id = $1 FOR NO KEY UPDATE OF e${skipLocked ? " SKIP LOCKED" : ""}
     )
     SELECT current_version_id, parent_version_ids, current_status, current_has_chunks, FALSE AS skipped FROM locked
     UNION ALL
     SELECT NULL, NULL, NULL, FALSE, EXISTS (SELECT 1 FROM entries WHERE id = $1) AS skipped
      WHERE NOT EXISTS (SELECT 1 FROM locked)`,
    [job.entryId, job.versionId],
  )
  const row = result.rows[0]
  // An empty SKIP LOCKED result can also mean the entry no longer exists; the same statement snapshot tells the two
  // apart. A job without an entry still uses the ordinary reclaim attempts and must not stay running forever.
  if (skipLocked && row?.skipped === true) return "skipped"
  if (row === undefined) return "initial"
  // Recovery after cleanup rebuilds only latest. When current has no chunks, falling back would silently restore a
  // published version that retrieval cannot find, so latest is kept and the job follows the first-version attempts and
  // the failed-retry path. A cleared `no_recallable_content` current needs no chunks.
  return main && row.current_version_id !== null
    && row.current_version_id !== job.versionId && (row.parent_version_ids?.length ?? 0) > 0
    && (row.current_has_chunks || row.current_status === "no_recallable_content")
    ? "editing" : "initial"
}

/**
 * Delay before the first and second retry when a main-chain upstream is temporarily unavailable (index = failures so
 * far).
 */
const MAIN_PATH_TRANSIENT_RETRY_DELAYS_SECONDS = [30, 300] as const
// An edit has one retry left, so it leaves the provider time to recover. A lost lease uses the same delay.
const EDIT_RETRY_DELAY_SECONDS = 300
// `attempts` may be 0: rate-limit rounds do not increase it.
const FailedJobSchema = z
  .object({ status: z.enum(["queued", "failed"]), attempts: z.number().int().min(0) })
  .strict()
const ExpiredJobSchema = z
  .object({
    id: z.string().min(1),
    entry_id: z.string().min(1),
    version_id: z.string().min(1),
    tenant: z.string().min(1),
    stage: JobStageSchema,
    attempts: z.number().int().min(0),
    lease_token: z.string().min(1),
    cancel_requested: z.boolean(),
  })
  .strict()

/**
 * Writes the terminal state of this stage.
 *
 * Returns whether a projection dead letter was marked and does not record the metric itself: the function runs inside
 * `db.transaction`, which may roll back, and a counter incremented there could never be taken back. The caller records
 * it after commit.
 */
async function applyTerminalFailure(
  db: Parameters<typeof assertActiveLease>[0],
  job: FailureJob,
  message: string,
  editing: boolean,
): Promise<boolean> {
  // Processing events (a no-op when disabled): a side job that failed for good also counts as finished, so check before
  // commit whether this version is fully processed.
  noteProcessingStepFinished(db, job)
  switch (job.stage) {
    case "parse":
    case "index":
    case "publish": {
      const changed = await db.query<{ readonly id: string }>(
        `UPDATE versions SET status = $3, error = $1, updated_at = now()
          WHERE id = $2 AND status IN ('accepted', 'processing', 'indexed', 'failed') RETURNING id`,
        [message, job.versionId, editing ? "discarded" : "failed"],
      )
      if (changed.rows.length > 0) {
        recordProcessingEvent(db, {
          entryId: job.entryId, versionId: job.versionId, op: "processing_failed",
          detail: { state: editing ? "discarded" : "failed", error_code: processingErrorCode(message) },
        })
      }
      if (editing && changed.rows.length > 0) {
        // A late job discards only its own version. It must never overwrite a newer latest left by another edit.
        await fallBackFromUnusableLatest(db, job)
      }
      // Runs after the fallback, which takes the Space lock when it rewrites `entries`. A first version without
      // fallback takes no other lock, so no cycle can form.
      if (changed.rows.length > 0) await settleFreshText(db, job)
      return false
    }
    case "cleanup":
    case "purge":
      await db.query("UPDATE entries SET deletion_status = 'cleanup_failed' WHERE id = $1", [job.entryId])
      return false
    case "relate":
    case "snapshot":
    // `classify`, `summarize`, `distill` and `cue` are side stages after publish, like relate and snapshot: their
    // failure must not mark retrievable content as failed. Distilled memory facts only route retrieval, so a distill
    // failure does not touch the version; a memory without generated cues is still found by its words. Exhausted
    // retries end only the job row (retry timing is in `ingest/side-stage-policy.ts`); repair is left to the backfill
    // command.
    case "classify":
    case "summarize":
    case "distill":
    case "cue":
      return false
    // A projection has no `versions` row to end: `job.version_id` of this stage is the work id of the projection intent
    // (see `scheduleRepairJob` in `search-projection/service.ts` and the enqueue in `ingest/stage-publish.ts`). Without
    // a dead-letter mark the outbox row would stay `pending` and the entry would silently be missing from retrieval.
    // Dead letters are replayed by the periodic reconciliation (`listDeadProjectionWork`).
    case "projection":
      return deadLetterProjectionWork(db, job.versionId)
    default: {
      const unreachable: never = job.stage
      return unreachable
    }
  }
}

/**
 * The account's prepaid balance cannot pay for this step: the job goes back to the queue **parked**, without spending an
 * attempt, a day out (a safety net), and is woken by the next credit (
 * `wakeParkedJobs`, which looks for the `balance_insufficient:` reason). Nothing about the version changes: the content
 * is stored and stays readable; it just is not processed further until there is balance.
 */
async function parkForBalance(db: Db, lease: JobLease, error: BalanceInsufficientError): Promise<FailureResult> {
  return db.transaction(async (tx): Promise<FailureResult> => {
    await assertActiveLease(tx, lease)
    const parked = await tx.query<{ readonly attempts: number }>(
      `UPDATE jobs
          SET status = 'queued', parked = TRUE, error = $3, run_after = now() + make_interval(secs => $4),
              worker_id = NULL, lease_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = $1 AND lease_token = $2 AND status = 'running' AND cancel_requested_at IS NULL
          AND lease_expires_at > clock_timestamp()
        RETURNING attempts`,
      [lease.id, lease.leaseToken, error.jobMessage, BALANCE_PARK_SECONDS],
    )
    const row = parked.rows[0]
    if (row === undefined) {
      await assertActiveLease(tx, lease)
      return { kind: "lost" }
    }
    await finishLeaseRun(tx, lease, { status: "failed", errorCode: "balance_insufficient" })
    // A parked side job does not block `processed`: check whether everything else for this version is done.
    noteProcessingStepFinished(tx, lease)
    return { kind: "retried", attempts: row.attempts }
  })
}

export async function failLeasedJob(db: Db, lease: JobLease, error: Error): Promise<FailureResult> {
  // The prepaid token balance cannot pay for this step (thrown only with `MIRABASE_DEVELOPER_BILLING=on`). This is not
  // a failure: the job is parked until there is balance.
  if (error instanceof BalanceInsufficientError) return parkForBalance(db, lease, error)
  // The transaction only collects what happened; metrics are recorded after commit so a rollback discards them.
  let deadLettered = false
  const outcome = await db.transaction(async (tx): Promise<FailureResult> => {
    await assertActiveLease(tx, lease)
    const editing = await lockFailureVersion(tx, lease) === "editing"
    const sanitized = sanitizeProcessorError(error)
    // Backoff depends on the error type. Quotas are settled per minute, so second-scale backoff would hit the same
    // window three times and fail the content. An edit has one retry left and always waits 300 seconds, even for
    // unclassified errors; a first version keeps the ordinary backoff.
    // Backoff must stay at the job level: sleeping inside the embedder would hold the lease while the heartbeat renews
    // it, and the content would hang in processing.
    const rateLimited = error instanceof ProviderRateLimitError
    const rateLimitSeconds = rateLimited ? resolveRateLimitBackoffSeconds(error) : null
    // The thrower may set the earliest retry time (`DeferredRetryError`, model failures of side stages): attempts are
    // spent as usual and only the 2^n seconds are replaced. A rate limit takes precedence because it has its own lower
    // bound.
    // A transient upstream 5xx or timeout on the main chain gets minute-scale delays, so both retries do not fall into
    // the same outage.
    const transientDelaySeconds = isMainChainStage(lease.stage) && isTransientProviderFailure(error)
      ? MAIN_PATH_TRANSIENT_RETRY_DELAYS_SECONDS[Math.min(lease.attempts, MAIN_PATH_TRANSIENT_RETRY_DELAYS_SECONDS.length - 1)] ?? null
      : null
    // A lock wait that hit its limit (`ContendedRetryError`; purges of one tenant are serialized) is queueing, not a
    // failure. Like a rate limit it spends no attempt and the job is claimed again after the given delay, bounded by
    // the claim count (`rateLimitGrind` below).
    const contended = error instanceof ContendedRetryError
    // The vector index or the object store did not answer (`processing-contracts/dependency-unavailable.ts`). On any
    // stage this is an outage to wait out, not a failed attempt: like a rate limit it spends no attempt and is bounded
    // by the claim count, with its own growing delay.
    const dependencyDown = isTransientDependencyFailure(error)
    const retryDelaySeconds = rateLimitSeconds
      ?? (contended ? error.delaySeconds
        : dependencyDown ? dependencyOutageRetryDelaySeconds(lease.claimSequence)
        : editing ? EDIT_RETRY_DELAY_SECONDS : error instanceof DeferredRetryError ? error.delaySeconds : transientDelaySeconds)
    // A failure whose outcome cannot change on retry, such as an unsupported file type, is terminal at once. Retrying
    // would occupy a worker slot and delay the result.
    const permanent = isPermanentProcessorError(error) || isPostPublishRequestError(lease.stage, error)
    // Rate limits do not spend attempts. Quotas are settled per minute and `MAX_JOB_ATTEMPTS` is only 3, so a bulk
    // import hitting one quota window would fail real content after three 429 responses.
    // The bound is `claim_sequence`, which increases on every claim regardless of attempts. Past it the job follows the
    // ordinary failure path, so an upstream that always returns 429 gets no endless retry. `permanent` takes
    // precedence: a permanent error that also reports 429 is not retried.
    const rateLimitGrind = (rateLimited || contended || dependencyDown) && !permanent
      && lease.claimSequence <= MAX_RATE_LIMITED_CLAIMS
    const result = await tx.query<Record<string, unknown>>(
      `UPDATE jobs
          SET status = CASE
                WHEN $7::boolean THEN 'queued'
                WHEN $6::boolean OR attempts + 1 >= $3 THEN 'failed'
                ELSE 'queued'
              END,
              attempts = attempts + CASE WHEN $7::boolean THEN 0 ELSE 1 END,
              error = $4,
              run_after = CASE
                WHEN NOT $7::boolean AND ($6::boolean OR attempts + 1 >= $3) THEN run_after
                WHEN $5::double precision IS NOT NULL
                  THEN now() + ($5::double precision::text || ' seconds')::interval
                ELSE now() + ((2 ^ (attempts + 1)) || ' seconds')::interval
              END,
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
        RETURNING status, attempts`,
      [
        lease.id,
        lease.leaseToken,
        editing ? MAX_EDIT_JOB_ATTEMPTS : MAX_JOB_ATTEMPTS,
        sanitized.message,
        retryDelaySeconds,
        permanent,
        rateLimitGrind,
      ],
    )
    const value = result.rows[0]
    if (value === undefined) {
      await assertActiveLease(tx, lease)
      return { kind: "lost" }
    }
    const job = FailedJobSchema.parse(value)
    await finishLeaseRun(tx, lease, { status: "failed", errorCode: sanitized.code })
    if (job.status === "failed") {
      deadLettered = await applyTerminalFailure(tx, lease, sanitized.message, editing)
      return { kind: "failed", attempts: job.attempts }
    }
    return { kind: "retried", attempts: job.attempts }
  })
  if (deadLettered) projectionOutboxDead.inc()
  if (outcome.kind === "failed") {
    recordProcessingFailure(lease.stage)
    queueStats.failed(lease.stage)
  } else if (outcome.kind === "retried") {
    queueStats.retried(lease.stage)
  }
  return outcome
}

/**
 * Self-describing string that `blockLeasedJob` writes to `versions.error`. The machine prefix `not_configured:` lets
 * the existing prefix extraction (`errorCode()` in entry-store.ts and job-routes.ts) produce
 * `error_code:"not_configured"`; the rest is for people. It carries no slot: `jobs.error` (`not_configured:<slot>`) and
 * `processing_runs.error_code` (`NOT_CONFIGURED:<slot>`) already record it.
 */
export const NOT_CONFIGURED_VERSION_ERROR = "not_configured: the required recognition capability is not enabled in this deployment"

export async function blockLeasedJob(
  db: Db,
  lease: JobLease,
  slot: CapabilitySlot,
): Promise<boolean> {
  let deadLettered = false
  const blocked = await db.transaction(async (tx) => {
    await assertActiveLease(tx, lease)
    const editing = await lockFailureVersion(tx, lease) === "editing"
    const result = await tx.query<{ readonly id: string }>(
      `UPDATE jobs
          SET status = 'not_configured',
              error = $3,
              worker_id = NULL,
              lease_token = NULL,
              heartbeat_at = NULL,
              lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1
          AND lease_token = $2
          AND status = 'running'
          AND lease_expires_at > clock_timestamp()
        RETURNING id`,
      [lease.id, lease.leaseToken, `not_configured:${slot}`],
    )
    if (result.rows[0] === undefined) return false
    await finishLeaseRun(tx, lease, { status: "not_configured", errorCode: `NOT_CONFIGURED:${slot}` })
    // The version is ended in the same transaction, as in `failLeasedJob`. Otherwise it would stay in `processing`
    // forever and `retryEntry` would refuse it as not failed.
    deadLettered = await applyTerminalFailure(tx, lease, NOT_CONFIGURED_VERSION_ERROR, editing)
    return true
  })
  if (deadLettered) projectionOutboxDead.inc()
  if (blocked) recordProcessingFailure(lease.stage)
  return blocked
}

export async function cancelLeasedJob(db: Db, lease: JobLease): Promise<boolean> {
  try {
    return await db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, lease.tenant)
      const result = await tx.query<{ readonly id: string }>(
        `UPDATE jobs
            SET status = 'cancelled',
                worker_id = NULL,
                lease_token = NULL,
                heartbeat_at = NULL,
                lease_expires_at = NULL,
                updated_at = now()
          WHERE id = $1
            AND lease_token = $2
            AND status = 'running'
            AND cancel_requested_at IS NOT NULL
            AND lease_expires_at > now()
          RETURNING id`,
        [lease.id, lease.leaseToken],
      )
      if (result.rows[0] === undefined) return false
      await finishLeaseRun(tx, lease, { status: "cancelled", errorCode: "JOB_CANCELLED" })
      noteProcessingStepFinished(tx, lease)
      return true
    })
  } catch (error) {
    if (isTenantLifecycleWriteRejected(error)) return false
    throw error
  }
}

/**
 * Hands a running job back to the queue without spending an attempt. Used when a worker process receives SIGTERM and
 * the job is still running at the drain deadline; otherwise each scale-in would cost long jobs one of their attempts
 * through lease expiry and reclaim. Only a row that still holds this lease is affected, and a job with a cancel request
 * becomes cancelled. Stage code that is still running then hits the lease fence at commit and writes nothing.
 */
export async function releaseLeasedJob(db: Db, lease: JobLease): Promise<"released" | "cancelled" | "lost"> {
  try {
    // Narrows to the job's tenant. Draining runs outside the job's scope (`drain` in `worker-pool.ts`) and the process
    // engine is bound to another tenant, so row-level security would reject the lifecycle write guard.
    return await runInTenantScope(lease.tenant, () => db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, lease.tenant)
      const result = await tx.query<{ readonly status: string }>(
        `UPDATE jobs
            SET status = CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE 'queued' END,
                run_after = now(),
                worker_id = NULL,
                lease_token = NULL,
                heartbeat_at = NULL,
                lease_expires_at = NULL,
                updated_at = now()
          WHERE id = $1 AND lease_token = $2 AND status = 'running'
          RETURNING status`,
        [lease.id, lease.leaseToken],
      )
      const status = result.rows[0]?.status
      if (status === undefined) return "lost"
      await finishLeaseRun(tx, lease, { status: status === "cancelled" ? "cancelled" : "abandoned", errorCode: "WORKER_SHUTDOWN" })
      await tx.query(
        `UPDATE processing_runs SET status = 'failed', error_code = 'WORKER_SHUTDOWN', finished_at = now()
          WHERE job_id = $1 AND status = 'running'`,
        [lease.id],
      )
      return status === "cancelled" ? "cancelled" : "released"
    }))
  } catch (error) {
    if (isTenantLifecycleWriteRejected(error)) return "lost"
    throw error
  }
}

export async function requestJobCancellation(db: Db, jobId: string): Promise<CancellationRequestResult> {
  try {
    return await db.transaction(async (tx) => {
      const observed = await tx.query<{ readonly tenant: string }>("SELECT tenant FROM jobs WHERE id = $1", [jobId])
      const tenant = observed.rows[0]?.tenant
      if (tenant === undefined) return { kind: "not_found" }
      await guardTenantLifecycleWrite(tx, tenant)
      const result = await tx.query<Record<string, unknown>>(
        "SELECT status FROM jobs WHERE id = $1 FOR UPDATE",
        [jobId],
      )
      const value = result.rows[0]
      if (value === undefined) return { kind: "not_found" }
      const row = JobStatusSchema.parse(value)
      if (row.status === "queued" || row.status === "not_configured") {
        await tx.query(
          `UPDATE jobs
              SET status = 'cancelled', cancel_requested_at = now(), updated_at = now()
            WHERE id = $1`,
          [jobId],
        )
        return { kind: "cancelled" }
      }
      if (row.status === "running") {
        await tx.query(
          "UPDATE jobs SET cancel_requested_at = now(), updated_at = now() WHERE id = $1",
          [jobId],
        )
        return { kind: "requested" }
      }
      return { kind: "already_terminal" }
    })
  } catch (error) {
    if (isTenantLifecycleWriteRejected(error)) return { kind: "not_found" }
    throw error
  }
}

/**
 * Reclaims expired leases. One timer per pool scans the whole queue, so this is cross-tenant by nature: a crashed
 * holder process is not one tenant's worker.
 */
export async function reclaimExpiredJobs(db: Db): Promise<ReclaimResult> {
  return runAcrossAllTenants("job-lease-reclaim", () => reclaimExpiredJobsScoped(db))
}

async function reclaimExpiredJobsScoped(db: Db): Promise<ReclaimResult> {
  // As in `failLeasedJob`: one reclaim round may mark several projection dead letters, but it is one transaction, and a
  // rollback voids them all. They are counted here and recorded once after commit.
  const committed = await db.transaction(async (tx) => {
    // Each run of the closure counts separately. If the adapter reruns the transaction, only the committed run is
    // returned.
    let deadLettered = 0
    const failedStages: JobStage[] = []
    const requeuedStages: JobStage[] = []
    const deadJobs: DeadLetter[] = []
    const candidates = await tx.query<{ readonly tenant: string }>(
      `SELECT DISTINCT tenant FROM jobs
        WHERE status = 'running' AND lease_token IS NOT NULL AND lease_expires_at <= now()`,
    )
    const active = await lockActiveJobTenants(tx, candidates.rows.map((row) => row.tenant))
    const { jobs, skipped } = await lockExpiredReclaimCandidates(tx, active)
    let failed = 0
    let requeued = 0
    let cancelled = 0
    for (const value of jobs) {
      // One savepoint per job. With one transaction for the whole batch, a single job that throws here would roll back
      // the batch and hit the next round again, so no expired job would ever be reclaimed. That job now rolls back to
      // its savepoint and is marked dead (`dead-letters.ts`) while the others are reclaimed. Errors that pass with
      // waiting, such as lock conflicts and deadlocks, do not mark the job dead and are left to the next round.
      await tx.query("SAVEPOINT reclaim_job")
      try {
        const outcome = await reclaimOne(tx, value)
        await tx.query("RELEASE SAVEPOINT reclaim_job")
        if (outcome.kind === "skipped") skipped[outcome.resource] += 1
        else if (outcome.kind === "cancelled") cancelled += 1
        else if (outcome.kind === "failed") {
          if (outcome.died) deadLettered += 1
          failedStages.push(outcome.stage)
          failed += 1
        } else {
          requeuedStages.push(outcome.stage)
          requeued += 1
        }
      } catch (error) {
        await tx.query("ROLLBACK TO SAVEPOINT reclaim_job")
        await tx.query("RELEASE SAVEPOINT reclaim_job")
        if (isRetryableLockError(error) || isTenantLifecycleWriteRejected(error)) {
          skipped.entry += 1
          continue
        }
        const id = typeof value["id"] === "string" ? value["id"] : undefined
        if (id === undefined) throw error
        log.error("job.reclaim_poisoned", { job_id: id }, error)
        const dead = await markJobDead(tx, { id, reason: "reclaim_failed", error: "lease expired; reclaim failed", fromStatuses: ["running"] })
        if (dead !== undefined) deadJobs.push(dead)
      }
    }
    return {
      reclaimed: { abandoned: requeued + failed + cancelled + deadJobs.length, requeued, failed, cancelled },
      deadLettered, skipped, failedStages, requeuedStages, deadJobs,
    }
  })
  if (committed.deadLettered > 0) projectionOutboxDead.inc({}, committed.deadLettered)
  for (const resource of ["entry", "projection"] as const) {
    if (committed.skipped[resource] > 0) jobLeaseReclaimSkipped.inc({ resource }, committed.skipped[resource])
  }
  for (const stage of committed.failedStages) {
    recordProcessingFailure(stage)
    queueStats.failed(stage)
  }
  for (const stage of committed.requeuedStages) queueStats.reclaimed(stage)
  for (const dead of committed.deadJobs) recordDeadLetter(dead)
  return committed.reclaimed
}

type ReclaimOutcome =
  | { readonly kind: "skipped"; readonly resource: "entry" | "projection" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed"; readonly stage: JobStage; readonly died: boolean }
  | { readonly kind: "requeued"; readonly stage: JobStage }

async function reclaimOne(tx: Parameters<typeof assertActiveLease>[0], value: Record<string, unknown>): Promise<ReclaimOutcome> {
  const job = ExpiredJobSchema.parse(value)
  const failureJob = { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id, stage: job.stage }
  if (!job.cancel_requested && job.stage === "projection" && !await tryLockProjectionWork(tx, job.version_id)) {
    return { kind: "skipped", resource: "projection" }
  }
  // A relate side stage may hold entry B and then update entry A. A reclaim batch must not hold A while waiting for B,
  // so busy entries are left to the next round.
  const versionKind = job.cancel_requested ? "initial" : await lockFailureVersion(tx, failureJob, true)
  if (versionKind === "skipped") return { kind: "skipped", resource: "entry" }
  const editing = versionKind === "editing"
  const terminal = job.attempts + 1 >= (editing ? MAX_EDIT_JOB_ATTEMPTS : MAX_JOB_ATTEMPTS)
  await tx.query(
    `UPDATE job_runs
        SET status = 'abandoned', error_code = 'LEASE_EXPIRED', finished_at = now()
      WHERE lease_token = $1 AND status = 'running'`,
    [job.lease_token],
  )
  await tx.query(
    `UPDATE processing_runs
        SET status = $2, error_code = $3, finished_at = now()
      WHERE job_id = $1 AND status = 'running'`,
    [job.id, job.cancel_requested ? "cancelled" : "failed", job.cancel_requested ? "JOB_CANCELLED" : "LEASE_EXPIRED"],
  )
  await tx.query(
    `UPDATE jobs
        SET status = $2,
            attempts = attempts + $3,
            error = $4,
            run_after = now() + $5::double precision * interval '1 second',
            worker_id = NULL,
            lease_token = NULL,
            heartbeat_at = NULL,
            lease_expires_at = NULL,
            updated_at = now()
      WHERE id = $1`,
    [
      job.id,
      job.cancel_requested ? "cancelled" : terminal ? "failed" : "queued",
      job.cancel_requested ? 0 : 1,
      job.cancel_requested ? "cancelled" : "lease expired",
      editing && !terminal && !job.cancel_requested ? EDIT_RETRY_DELAY_SECONDS : 0,
    ],
  )
  if (job.cancel_requested) return { kind: "cancelled" }
  if (terminal) {
    const died = await applyTerminalFailure(tx, failureJob, "lease expired", editing)
    return { kind: "failed", stage: job.stage, died }
  }
  return { kind: "requeued", stage: job.stage }
}

/** Lock conflict, deadlock or serialization failure: it passes with waiting and says nothing about the job itself. */
function isRetryableLockError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { readonly code?: unknown }).code : undefined
  return code === "40P01" || code === "40001" || code === "55P03"
}

/**
 * Repairs existing rows with `jobs.status = 'not_configured'` and `versions.status = 'processing'`, written before
 * `blockLeasedJob` ended the version. It runs once at startup (`server.ts`), next to
 * `reclaimExpiredJobs` and `requeueStuckDeletions`, and is a plain function, not a migration: the single
 * `UPDATE ... FROM ...` is idempotent and involves no DDL.
 */
export async function reconcileNotConfiguredVersions(db: Db): Promise<{ readonly corrected: number }> {
  return runAcrossAllTenants("not-configured-version-reconcile", () =>
    reconcileNotConfiguredVersionsScoped(db),
  )
}

async function reconcileNotConfiguredVersionsScoped(db: Db): Promise<{ readonly corrected: number }> {
  return db.transaction(async (tx) => {
    const candidates = await tx.query<{ readonly tenant: string }>(
      `SELECT DISTINCT job.tenant FROM jobs job JOIN versions version ON version.id = job.version_id
        WHERE job.status = 'not_configured' AND version.status = 'processing'`,
    )
    const active = await lockActiveJobTenants(tx, candidates.rows.map((row) => row.tenant))
    const result = await tx.query<{ readonly id: string }>(
      `UPDATE versions v
          SET status = 'failed',
              error = $1,
              updated_at = now()
         FROM jobs j
        WHERE j.version_id = v.id
          AND j.tenant = ANY($2::text[])
          AND j.status = 'not_configured'
          AND v.status = 'processing'
        RETURNING v.id`,
      [NOT_CONFIGURED_VERSION_ERROR, active],
    )
    return { corrected: result.rows.length }
  })
}
