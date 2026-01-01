import { runAcrossAllTenants } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { log } from "../observability/logger.js"
import { projectionOutboxRequeued } from "../observability/metric-defs.js"
import { scheduleRepairJob } from "./service.js"

/**
 * Short-interval rescue of projection intents that nothing is working on.
 *
 * A pending intent normally has a projection job: both are written in one transaction. When it has none (the job was
 * removed or lost its row to a conflict, a writer recorded the intent without a job), or when its job used up its
 * attempts and the intent is dead, the entry is missing from dense retrieval and nothing reports an error. Full
 * reconciliation finds it, but it runs every six hours, covers 50 tenants a round and lists every point of each. This
 * sweep reads only the ledger and the job table, so it can run every 30 seconds: the time an entry can stay missing is
 * the threshold below, not the reconciliation interval.
 *
 * It does not compare the index: points the ledger does not know (orphans) and points that drifted while their intent
 * says `applied` remain the job of full reconciliation.
 */

export const PROJECTION_PENDING_REQUEUE_SECONDS_ENV = "MIRABASE_PROJECTION_PENDING_REQUEUE_SECONDS"

/**
 * Five minutes by default. Longer than any ordinary wait of a live job, and an intent whose job is still queued or
 * running (including one waiting out an index outage) is never touched, whatever its age.
 */
const DEFAULT_PENDING_AFTER_SECONDS = 300
const MIN_PENDING_AFTER_SECONDS = 60
const MAX_PENDING_AFTER_SECONDS = 86_400

/**
 * A dead intent waits this many times longer than a pending one. Its job already failed every attempt; if the cause is
 * a request the index refuses, an early replay only fails again, and this spacing keeps that loop slow.
 */
const DEAD_AFTER_MULTIPLIER = 6

/** Intents replayed per sweep. Each schedules one job; the remainder is picked up 30 seconds later. */
const DEFAULT_BATCH_SIZE = 200

export type ProjectionPendingRequeueConfig = {
  readonly pendingAfterSeconds: number
  readonly deadAfterSeconds: number
}

/**
 * `0` turns the sweep off; unset uses the default. Any other invalid value fails startup and names the variable.
 */
export function resolveProjectionPendingRequeueConfig(
  environment: Readonly<Record<string, string | undefined>>,
): ProjectionPendingRequeueConfig | undefined {
  const raw = environment[PROJECTION_PENDING_REQUEUE_SECONDS_ENV]?.trim()
  const seconds = raw === undefined || raw === "" ? DEFAULT_PENDING_AFTER_SECONDS : Number(raw)
  if (seconds === 0) return undefined
  if (!Number.isInteger(seconds) || seconds < MIN_PENDING_AFTER_SECONDS || seconds > MAX_PENDING_AFTER_SECONDS) {
    throw new Error(
      `${PROJECTION_PENDING_REQUEUE_SECONDS_ENV}=${raw ?? ""} is invalid;`
        + ` expected 0 (disabled) or an integer from ${MIN_PENDING_AFTER_SECONDS} to ${MAX_PENDING_AFTER_SECONDS}`,
    )
  }
  return { pendingAfterSeconds: seconds, deadAfterSeconds: seconds * DEAD_AFTER_MULTIPLIER }
}

type StuckRow = {
  readonly tenant: string
  readonly entry_id: string
  readonly status: "pending" | "dead"
}

export type ProjectionPendingRequeueReceipt = {
  /** Pending intents that had no live job and got one. */
  readonly pending: number
  /** Dead intents put back to pending with a new job. */
  readonly dead: number
}

/**
 * Replays stuck intents through the ordinary repair path (`scheduleRepairJob`: realign the ledger with the entry's
 * current version, mark the intent pending, enqueue its job, all in one transaction).
 *
 * Safe to run on every replica at once: the repair refreshes `updated_at`, which takes the row out of the next scan,
 * and a second enqueue for the same intent is dropped by the unique index on live jobs.
 */
export async function requeueStuckProjectionWork(
  engine: Engine,
  config: ProjectionPendingRequeueConfig,
  options: { readonly limit?: number; readonly signal?: AbortSignal } = {},
): Promise<ProjectionPendingRequeueReceipt> {
  const aborted = (): boolean => options.signal?.aborted === true
  // The job predicate is spelled like the partial unique index `jobs_active_stage_uq` so that the anti-join uses it.
  const stuck = await runAcrossAllTenants("search-projection-pending-requeue-scan", () =>
    engine.db.query<StuckRow>(
      `SELECT outbox.tenant, outbox.entry_id, outbox.status
         FROM search_projection_outbox AS outbox
        WHERE ((outbox.status = 'pending' AND outbox.updated_at < now() - make_interval(secs => $1))
            OR (outbox.status = 'dead' AND outbox.updated_at < now() - make_interval(secs => $2)))
          AND NOT EXISTS (
                SELECT 1 FROM jobs AS job
                 WHERE job.version_id = outbox.work_id AND job.stage = 'projection'
                   AND job.status IN ('queued', 'running', 'not_configured'))
        ORDER BY outbox.updated_at, outbox.entry_id
        LIMIT $3`,
      [config.pendingAfterSeconds, config.deadAfterSeconds, options.limit ?? DEFAULT_BATCH_SIZE],
    ))
  let pending = 0
  let dead = 0
  for (const row of stuck.rows) {
    if (aborted()) break
    // Watermark 0 replays the ledger version as it is; nothing here has looked at the index.
    await scheduleRepairJob(withEngineTenant(engine, row.tenant), { entryId: row.entry_id, observedProjectionVersion: 0 })
    if (row.status === "dead") dead += 1
    else pending += 1
  }
  if (pending > 0) projectionOutboxRequeued.inc({ reason: "pending" }, pending)
  if (dead > 0) projectionOutboxRequeued.inc({ reason: "dead" }, dead)
  if (pending + dead > 0) log.warn("projection.pending_requeued", { pending, dead })
  return { pending, dead }
}
