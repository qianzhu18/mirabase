import { randomUUID } from "node:crypto"

import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import type { Db } from "../db/db.js"

import type { OperatorNotifier } from "../costs/operator-notifier.js"
import { isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { log } from "../observability/logger.js"
import { MIRABASE_ENGINE_VERSION } from "../version.js"
import { runAlarmDigest } from "./alarm-digest.js"
import { markJobDead, type DeadLetter, type DeadReason } from "./dead-letters.js"
import { LEASE_DURATION_SECONDS, MAX_JOB_ATTEMPTS } from "./fencing.js"
import { recordDeadLetter } from "./queue-events.js"
import { queueStats, type QueueStats } from "./queue-stats.js"
import { signalJobReadyOnce } from "./wakeup.js"

/**
 * Queue watchdog ("Stuck jobs" in `docs/queue-operations.md`). One per pool. Lease reclaim (`reclaimExpiredJobs` in
 * `transitions.ts`) handles dead holders; the watchdog handles what reclaim cannot see:
 *
 * - Process reports: every 15 seconds it writes a row to `job_worker_processes` (lanes, busy lanes, running jobs per
 *   stage, statistics of the last 15 minutes). The operator view and the metrics derive capacity and utilization from
 *   it. Rows not updated for ten minutes are deleted.
 * - Running jobs without a lease (`lease_token` or `lease_expires_at` is null): requeued the first time with a note in
 *   `error`, marked dead the second time (`stuck_unleased`).
 * - Queued jobs with attempts used up (`attempts >= MAX_JOB_ATTEMPTS`): the claim statement skips them, yet they hold
 *   the unique index of active jobs. Marked dead (`stranded_queued`).
 * - Failed purges: a purge left in failed would keep the original in the database and the object store. It is requeued
 *   with backoff (5 minutes, 30 minutes, 2 hours, 6 hours). If the fifth round fails it is marked dead
 *   (`purge_retries_exhausted`) and enters the hourly operator alarm digest (`alarm-digest.ts`). Without a notification
 *   channel only an error log is written; the dead letter still shows in the operator view.
 *
 * Every dead-letter mark is made in a transaction and logged and counted after commit (`queue-events.ts`). Replicas do
 * not repeat each other: each step is a conditional `UPDATE … WHERE status = …` that only one can win.
 */

export const PROCESS_HEARTBEAT_INTERVAL_MS = 15_000
export const WATCHDOG_SWEEP_INTERVAL_MS = 60_000
const PROCESS_STALE_SECONDS = 600

/** Delay before the nth requeue of a failed purge (index = requeues so far). */
export const PURGE_RETRY_DELAYS_SECONDS = [300, 1_800, 7_200, 21_600] as const
export const MAX_PURGE_RETRY_ROUNDS = PURGE_RETRY_DELAYS_SECONDS.length

const UNLEASED_MARK = "watchdog: running without a lease, requeued"
const SWEEP_LIMIT = 100

export type WatchdogResult = {
  readonly requeuedUnleased: number
  readonly retriedPurges: number
  readonly dead: readonly DeadLetter[]
}

export type ProcessIdentity = { readonly processId: string; readonly startedAt: Date }

export function newProcessIdentity(): ProcessIdentity {
  return { processId: randomUUID(), startedAt: new Date() }
}

export function processStats(stats: QueueStats): Record<string, unknown> {
  const window = stats.rollingWindow()
  return {
    minutes: window.minutes,
    running: Object.fromEntries(stats.runningByStage()),
    stages: Object.fromEntries(window.stages),
  }
}

export async function publishProcessHeartbeat(db: Db, identity: ProcessIdentity, stats: QueueStats = queueStats): Promise<void> {
  await runAcrossAllTenants("queue-process-heartbeat", () => db.query(
    `INSERT INTO job_worker_processes (process_id, version, started_at, heartbeat_at, slots, busy, stats)
     VALUES ($1, $2, $3, now(), $4, $5, $6::jsonb)
     ON CONFLICT (process_id) DO UPDATE
       SET heartbeat_at = now(), slots = EXCLUDED.slots, busy = EXCLUDED.busy, stats = EXCLUDED.stats, version = EXCLUDED.version`,
    [identity.processId, MIRABASE_ENGINE_VERSION, identity.startedAt.toISOString(), stats.slots, stats.busyNow, JSON.stringify(processStats(stats))],
  ))
}

export async function retireProcess(db: Db, identity: ProcessIdentity): Promise<void> {
  await runAcrossAllTenants("queue-process-retire", () =>
    db.query("DELETE FROM job_worker_processes WHERE process_id = $1", [identity.processId]))
}

async function pruneStaleProcesses(db: Db): Promise<void> {
  await db.query("DELETE FROM job_worker_processes WHERE heartbeat_at < now() - make_interval(secs => $1)", [PROCESS_STALE_SECONDS])
}

/**
 * Marks one job dead. A tenant being deleted rejects the write (lifecycle write guard); that job is skipped and left to
 * the tenant deletion.
 */
async function markSafely(
  db: Db,
  input: { readonly id: string; readonly reason: DeadReason; readonly error: string; readonly fromStatuses: readonly string[] },
): Promise<DeadLetter | undefined> {
  try {
    return await db.transaction((tx) => markJobDead(tx, input))
  } catch (error) {
    if (isTenantLifecycleWriteRejected(error)) return undefined
    throw error
  }
}

async function sweepUnleased(db: Db): Promise<{ readonly requeued: number; readonly dead: DeadLetter[] }> {
  const rows = await db.query<{ readonly id: string; readonly marked: boolean }>(
    `SELECT id, error IS NOT DISTINCT FROM $3 AS marked FROM jobs
      WHERE status = 'running' AND (lease_token IS NULL OR lease_expires_at IS NULL)
        AND updated_at < now() - make_interval(secs => $1)
      ORDER BY updated_at LIMIT $2`,
    [LEASE_DURATION_SECONDS * 2, SWEEP_LIMIT, UNLEASED_MARK],
  )
  let requeued = 0
  const dead: DeadLetter[] = []
  for (const row of rows.rows) {
    if (row.marked) {
      const marked = await markSafely(db, { id: row.id, reason: "stuck_unleased", error: UNLEASED_MARK, fromStatuses: ["running"] })
      if (marked !== undefined) dead.push(marked)
      continue
    }
    // A tenant being deleted: the lifecycle write guard on jobs rejects this statement. Skip it as `markSafely` does;
    // otherwise every sweep would abort here and never reach the remaining stranded jobs and purge retries.
    let changed: number
    try {
      changed = (await db.query(
        `UPDATE jobs SET status = 'queued', error = $2, worker_id = NULL, lease_token = NULL, heartbeat_at = NULL,
                         lease_expires_at = NULL, run_after = now(), updated_at = now()
          WHERE id = $1 AND status = 'running' AND (lease_token IS NULL OR lease_expires_at IS NULL)
          RETURNING id`,
        [row.id, UNLEASED_MARK],
      )).rows.length
    } catch (error) {
      if (!isTenantLifecycleWriteRejected(error)) throw error
      continue
    }
    requeued += changed === 0 ? 0 : 1
  }
  return { requeued, dead }
}

export const EMBEDDING_HANDOFF_TTL_HOURS = 24
const HANDOFF_SWEEP_ROWS = 5_000

/**
 * Deletes embedding handoff rows older than a day and returns the number deleted. A row is normally deleted when the
 * index stage of its version commits (`ingest/stage-index.ts`), but some versions never get there (parse failure, no
 * retrievable text, cancelled before index), and their rows would stay until the version is purged. If a deleted row is
 * needed after all, the text is embedded again. Rows are found through the `created_at` index, at most 5,000 per tenant
 * and round. Tenants being deleted are skipped: the write guard rejects the delete and the rows cascade with the
 * tenant.
 */
async function sweepStaleEmbeddingHandoff(db: Db): Promise<number> {
  const tenants = await db.query<{ readonly tenant: string }>(
    `SELECT DISTINCT tenant FROM (
       SELECT tenant FROM version_embedding_handoff WHERE created_at < now() - make_interval(hours => $1)
        ORDER BY created_at LIMIT $2
     ) AS stale`,
    [EMBEDDING_HANDOFF_TTL_HOURS, HANDOFF_SWEEP_ROWS],
  )
  let removed = 0
  for (const row of tenants.rows) {
    try {
      const deleted = await db.query<{ readonly removed: number }>(
        // Lock order: version row first, then handoff row, the same as the index commit and purge
        // (`ingest/stage-index.ts`). Rows whose version row is locked are skipped, not waited for: the other side is
        // about to delete them.
        `WITH gone AS (
           DELETE FROM version_embedding_handoff
            WHERE ctid = ANY(ARRAY(
              SELECT stale.ctid FROM version_embedding_handoff AS stale
                JOIN versions AS version ON version.id = stale.version_id
               WHERE stale.tenant = $1 AND stale.created_at < now() - make_interval(hours => $2)
               LIMIT $3
                 FOR NO KEY UPDATE OF version SKIP LOCKED))
           RETURNING 1)
         SELECT count(*)::int AS removed FROM gone`,
        [row.tenant, EMBEDDING_HANDOFF_TTL_HOURS, HANDOFF_SWEEP_ROWS],
      )
      removed += deleted.rows[0]?.removed ?? 0
    } catch (error) {
      if (!isTenantLifecycleWriteRejected(error)) throw error
    }
  }
  if (removed > 0) log.info("queue.embedding_handoff_pruned", { rows: removed })
  return removed
}

async function sweepStranded(db: Db): Promise<DeadLetter[]> {
  const rows = await db.query<{ readonly id: string }>(
    `SELECT id FROM jobs WHERE status = 'queued' AND attempts >= $1 AND updated_at < now() - interval '5 minutes'
      ORDER BY updated_at LIMIT $2`,
    [MAX_JOB_ATTEMPTS, SWEEP_LIMIT],
  )
  const dead: DeadLetter[] = []
  for (const row of rows.rows) {
    const marked = await markSafely(db, {
      id: row.id, reason: "stranded_queued", error: "attempts exhausted while queued", fromStatuses: ["queued"],
    })
    if (marked !== undefined) dead.push(marked)
  }
  return dead
}

type FailedPurge = {
  readonly id: string
  readonly tenant: string
  readonly entry_id: string
  readonly retry_rounds: number
  readonly idle_seconds: number
  readonly error: string | null
}

export type PurgeDeadNotice = { readonly tenant: string; readonly entryId: string; readonly jobId: string; readonly rounds: number; readonly errorCode: string }

async function retryFailedPurges(db: Db): Promise<{ readonly retried: number; readonly dead: DeadLetter[]; readonly notices: PurgeDeadNotice[] }> {
  // `jobs_attention_ix` (partial index on status = 'failed'): scans pending failures only, not history.
  const rows = await db.query<FailedPurge>(
    `SELECT id, tenant, entry_id, retry_rounds, GREATEST(0, floor(extract(epoch FROM now() - updated_at)))::int AS idle_seconds, error
       FROM jobs WHERE status = 'failed' AND stage = 'purge'
      ORDER BY updated_at LIMIT $1`,
    [SWEEP_LIMIT],
  )
  let retried = 0
  const dead: DeadLetter[] = []
  const notices: PurgeDeadNotice[] = []
  for (const row of rows.rows) {
    if (row.retry_rounds >= MAX_PURGE_RETRY_ROUNDS) {
      const marked = await markSafely(db, {
        id: row.id, reason: "purge_retries_exhausted", error: "purge failed", fromStatuses: ["failed"],
      })
      if (marked !== undefined) {
        dead.push(marked)
        notices.push({
          tenant: row.tenant, entryId: row.entry_id, jobId: row.id, rounds: row.retry_rounds + 1,
          errorCode: /^([a-z][a-z0-9_]*):/iu.exec(row.error ?? "")?.[1] ?? "purge_failed",
        })
      }
      continue
    }
    const delay = PURGE_RETRY_DELAYS_SECONDS[row.retry_rounds] ?? PURGE_RETRY_DELAYS_SECONDS.at(-1) ?? 0
    if (row.idle_seconds < delay) continue
    try {
      const requeued = await runInTenantScope(row.tenant, () => db.transaction(async (tx) => {
        const changed = await tx.query<{ readonly id: string }>(
          `UPDATE jobs SET status = 'queued', attempts = 0, retry_rounds = retry_rounds + 1, run_after = now(), updated_at = now()
            WHERE id = $1 AND status = 'failed'
              AND NOT EXISTS (SELECT 1 FROM jobs other WHERE other.version_id = jobs.version_id AND other.stage = 'purge'
                                AND other.status IN ('queued', 'running', 'not_configured'))
            RETURNING id`,
          [row.id],
        )
        if (changed.rows.length === 0) return false
        await tx.query(
          `UPDATE entries SET deletion_status = 'cleanup_pending'
            WHERE id = $1 AND tenant = $2 AND deleted = TRUE AND deletion_status = 'cleanup_failed'`,
          [row.entry_id, row.tenant],
        )
        await signalJobReadyOnce(tx)
        return true
      }))
      if (requeued) {
        retried += 1
        log.warn("lifecycle.purge_retried", { tenant: row.tenant, entry_id: row.entry_id, job_id: row.id, round: row.retry_rounds + 1 })
      }
    } catch (error) {
      if (!isTenantLifecycleWriteRejected(error)) log.error("lifecycle.purge_retry_failed", { tenant: row.tenant, job_id: row.id }, error)
    }
  }
  return { retried, dead, notices }
}

/** Runs one sweep, without the process report. Shared by tests and `startQueueWatchdog`. */
export async function runWatchdogSweep(db: Db, notifier?: OperatorNotifier): Promise<WatchdogResult> {
  const result = await runAcrossAllTenants("queue-watchdog", async () => {
    await pruneStaleProcesses(db)
    const unleased = await sweepUnleased(db)
    const stranded = await sweepStranded(db)
    const purges = await retryFailedPurges(db)
    await sweepStaleEmbeddingHandoff(db)
    return {
      requeuedUnleased: unleased.requeued,
      retriedPurges: purges.retried,
      dead: [...unleased.dead, ...stranded, ...purges.dead],
      notices: purges.notices,
    }
  })
  for (const dead of result.dead) recordDeadLetter(dead)
  for (const notice of result.notices) logPurgeDead(notice)
  if (notifier !== undefined) {
    await runAlarmDigest(db, notifier).catch((error: unknown) => log.error("ops.alarm_digest_failed", undefined, error))
  }
  return { requeuedUnleased: result.requeuedUnleased, retriedPurges: result.retriedPurges, dead: result.dead }
}

/**
 * A purge that failed for good is logged at once. The notification goes into the hourly alarm digest
 * (`alarm-digest.ts`, `ops.alarm_digest`), one message for all worker replicas.
 */
function logPurgeDead(notice: PurgeDeadNotice): void {
  log.error("lifecycle.purge_dead", { tenant: notice.tenant, entry_id: notice.entryId, job_id: notice.jobId, rounds: notice.rounds })
}

export type QueueWatchdogOptions = {
  readonly identity?: ProcessIdentity
  readonly notifier?: OperatorNotifier | undefined
  readonly stats?: QueueStats
  readonly heartbeatIntervalMs?: number
  readonly sweepIntervalMs?: number
}

/**
 * One per pool: a timer for process reports and one for sweeps, each with an `inFlight` guard. Both run once at
 * startup.
 */
export function startQueueWatchdog(db: Db, options: QueueWatchdogOptions = {}): { stop(): Promise<void> } {
  const identity = options.identity ?? newProcessIdentity()
  const stats = options.stats ?? queueStats
  let running = true
  let heartbeatInFlight: Promise<void> | undefined
  let sweepInFlight: Promise<void> | undefined
  const heartbeat = (): void => {
    if (!running || heartbeatInFlight !== undefined) return
    heartbeatInFlight = publishProcessHeartbeat(db, identity, stats)
      .catch((error: unknown) => log.warn("queue.heartbeat_failed", undefined, error))
      .finally(() => {
        heartbeatInFlight = undefined
      })
  }
  const sweep = (): void => {
    if (!running || sweepInFlight !== undefined) return
    sweepInFlight = runWatchdogSweep(db, options.notifier)
      .then((result) => {
        if (result.requeuedUnleased > 0 || result.retriedPurges > 0 || result.dead.length > 0) {
          log.warn("queue.watchdog_acted", {
            requeued_unleased: result.requeuedUnleased, retried_purges: result.retriedPurges, dead: result.dead.length,
          })
        }
      })
      .catch((error: unknown) => log.error("queue.watchdog_failed", undefined, error))
      .finally(() => {
        sweepInFlight = undefined
      })
  }
  heartbeat()
  sweep()
  const heartbeatTimer = setInterval(heartbeat, options.heartbeatIntervalMs ?? PROCESS_HEARTBEAT_INTERVAL_MS)
  const sweepTimer = setInterval(sweep, options.sweepIntervalMs ?? WATCHDOG_SWEEP_INTERVAL_MS)
  heartbeatTimer.unref?.()
  sweepTimer.unref?.()
  return {
    async stop() {
      running = false
      clearInterval(heartbeatTimer)
      clearInterval(sweepTimer)
      await Promise.allSettled([heartbeatInFlight, sweepInFlight])
      await retireProcess(db, identity).catch(() => undefined)
    },
  }
}
