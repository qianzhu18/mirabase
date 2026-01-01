import { runAcrossAllTenants, type Queryable } from "@mirabase/database"

import { MAX_JOB_ATTEMPTS } from "./fencing.js"
import { knownStage, laneOfClass, type QueueLane } from "./queue-lanes.js"
import { DURATION_BUCKET_BOUNDS, mergeCounters, percentileFromBuckets, type StageCounters } from "./queue-stats.js"
import type { JobStage } from "./types.js"

/**
 * The whole queue at this moment, across all tenants, from one aggregate statement. Metrics (`queue-metrics.ts`) read
 * it once per period and the operator view (`queue-view.ts`) when opened. It scans only unfinished rows
 * (`status IN ('queued', 'running')`, covered by two partial indexes), so the cost follows the backlog, not the
 * history.
 *
 * Definitions (also in the "Metrics" section of `docs/queue-operations.md`):
 * - `due`: due and waiting for a worker (`run_after <= now()`), excluding paused tenants.
 * - `delayed`: runnable only after a backoff or scheduled time (retries, distill pacing, `defer`).
 * - `paused`: the tenant is paused by the operator, due or not.
 * - `running`: claimed; `lease_expired` are those whose lease expired and that await reclaim.
 * - `stranded`: queued with attempts used up (the watchdog marks them dead).
 * - `oldest_due_seconds`: how long the oldest `due` job has been runnable (from `max(created_at, run_after)`).
 */
export type StageDepth = {
  readonly stage: JobStage | "other"
  readonly lane: QueueLane
  readonly due: number
  readonly delayed: number
  readonly paused: number
  readonly running: number
  readonly leaseExpired: number
  readonly stranded: number
  readonly oldestDueSeconds: number | undefined
}

export type WorkerFleet = {
  /** Worker processes that reported in the last 45 seconds. */
  readonly processes: number
  readonly slots: number
  readonly busy: number
  /** Sum of each process's statistics for the last 15 minutes (`job_worker_processes.stats`). */
  readonly window: ReadonlyMap<string, StageCounters>
  readonly windowMinutes: number
}

/**
 * Merges rows by stage (the `fast` and `media` rows of `parse` become one), for per-stage metrics and the operator's
 * stage table. The lane is taken from the row with more queued plus running jobs. Use the unmerged `stages` when
 * grouping by lane.
 */
export function stagesByName(stages: readonly StageDepth[]): StageDepth[] {
  const merged = new Map<string, StageDepth>()
  for (const row of stages) {
    const previous = merged.get(row.stage)
    if (previous === undefined) {
      merged.set(row.stage, row)
      continue
    }
    merged.set(row.stage, {
      stage: row.stage,
      lane: row.due + row.running > previous.due + previous.running ? row.lane : previous.lane,
      due: previous.due + row.due,
      delayed: previous.delayed + row.delayed,
      paused: previous.paused + row.paused,
      running: previous.running + row.running,
      leaseExpired: previous.leaseExpired + row.leaseExpired,
      stranded: previous.stranded + row.stranded,
      oldestDueSeconds: maxDefined(previous.oldestDueSeconds, row.oldestDueSeconds),
    })
  }
  return [...merged.values()]
}

export type QueueSnapshot = {
  readonly at: string
  readonly stages: readonly StageDepth[]
  /** Tenants with due work. Under fair queueing each tenant's share is about 1 / this number. */
  readonly tenantsWithDueWork: number
  readonly pausedTenants: number
  readonly fleet: WorkerFleet
  /**
   * Tenants being deleted and not finished (the owner closed the account, or a deletion started by the operator
   * stalled): how many, and how long the oldest has waited. `{ pending: 0, oldestSeconds: 0 }` when there are none.
   * Callers that build a snapshot by hand may omit it.
   */
  readonly tenantDeletions?: { readonly pending: number; readonly oldestSeconds: number }
}

type StageRow = {
  readonly stage: string
  readonly fair_class: number
  readonly due: number
  readonly delayed: number
  readonly paused: number
  readonly running: number
  readonly lease_expired: number
  readonly stranded: number
  readonly oldest_due_seconds: number | null
}

const STAGE_SQL = `
WITH active AS (
  SELECT j.stage, j.fair_class, j.status, j.tenant, j.run_after, j.created_at, j.attempts, j.lease_expires_at,
         EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = j.tenant) AS paused
    FROM jobs j
   WHERE j.status IN ('queued', 'running')
)
SELECT stage, fair_class,
       count(*) FILTER (WHERE status = 'queued' AND NOT paused AND run_after <= now())::int AS due,
       count(*) FILTER (WHERE status = 'queued' AND NOT paused AND run_after > now())::int AS delayed,
       count(*) FILTER (WHERE status = 'queued' AND paused)::int AS paused,
       count(*) FILTER (WHERE status = 'running')::int AS running,
       count(*) FILTER (WHERE status = 'running' AND lease_expires_at <= now())::int AS lease_expired,
       count(*) FILTER (WHERE status = 'queued' AND attempts >= $1)::int AS stranded,
       floor(extract(epoch FROM now() - min(GREATEST(created_at, run_after))
         FILTER (WHERE status = 'queued' AND NOT paused AND run_after <= now())))::int AS oldest_due_seconds
  FROM active
 GROUP BY stage, fair_class
 ORDER BY stage, fair_class`

const TENANT_SQL = `
SELECT (SELECT count(DISTINCT j.tenant) FROM jobs j
          WHERE j.status = 'queued' AND j.run_after <= now()
            AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = j.tenant))::int AS tenants,
       (SELECT count(*) FROM job_queue_pauses)::int AS paused`

/** Freshness of a process report: three report periods of 15 seconds. */
export const LIVE_PROCESS_SECONDS = 45

/**
 * The wait counts from when the tenant was first marked `deleting` (`deletion_requested_at`, migration 0129); older
 * rows without that value fall back to `updated_at`.
 */
const TENANT_DELETIONS_SQL = `
SELECT count(*)::int AS pending,
       COALESCE(max(extract(epoch FROM now() - COALESCE(deletion_requested_at, updated_at))), 0)::float8 AS oldest_seconds
  FROM tenant_lifecycle_state WHERE state = 'deleting'`

const FLEET_SQL = `
SELECT process_id, slots, busy, stats FROM job_worker_processes
 WHERE heartbeat_at > now() - make_interval(secs => $1)`

type FleetRow = { readonly process_id: string; readonly slots: number; readonly busy: number; readonly stats: unknown }

export async function readQueueSnapshot(db: Queryable): Promise<QueueSnapshot> {
  return runAcrossAllTenants("queue-snapshot", async () => {
    const stages = await db.query<StageRow>(STAGE_SQL, [MAX_JOB_ATTEMPTS])
    const tenants = (await db.query<{ readonly tenants: number; readonly paused: number }>(TENANT_SQL)).rows[0]
    const fleet = await db.query<FleetRow>(FLEET_SQL, [LIVE_PROCESS_SECONDS])
    const deletions = (await db.query<{ readonly pending: number; readonly oldest_seconds: number }>(TENANT_DELETIONS_SQL)).rows[0]
    const merged = new Map<string, StageCounters>()
    let windowMinutes = 0
    for (const row of fleet.rows) {
      const parsed = parseProcessStats(row.stats)
      windowMinutes = Math.max(windowMinutes, parsed.minutes)
      for (const [stage, counters] of parsed.stages) {
        const into = merged.get(stage)
        if (into === undefined) merged.set(stage, counters)
        else mergeCounters(into, counters)
      }
    }
    const byStage = new Map<string, StageDepth>()
    // One row per (stage, lane): `parse` appears under `fast` and `media` depending on the original. The lane comes
    // from the class stored on the row (migration 0126).
    for (const row of stages.rows) {
      const stage = knownStage(row.stage)
      const lane = laneOfClass(row.fair_class)
      const key = `${stage}:${lane}`
      const previous = byStage.get(key)
      byStage.set(key, {
        stage,
        lane,
        due: (previous?.due ?? 0) + row.due,
        delayed: (previous?.delayed ?? 0) + row.delayed,
        paused: (previous?.paused ?? 0) + row.paused,
        running: (previous?.running ?? 0) + row.running,
        leaseExpired: (previous?.leaseExpired ?? 0) + row.lease_expired,
        stranded: (previous?.stranded ?? 0) + row.stranded,
        oldestDueSeconds: maxDefined(previous?.oldestDueSeconds, row.oldest_due_seconds ?? undefined),
      })
    }
    return {
      at: new Date().toISOString(),
      stages: [...byStage.values()],
      tenantsWithDueWork: tenants?.tenants ?? 0,
      pausedTenants: tenants?.paused ?? 0,
      tenantDeletions: { pending: deletions?.pending ?? 0, oldestSeconds: Math.max(0, Math.round(deletions?.oldest_seconds ?? 0)) },
      fleet: {
        processes: fleet.rows.length,
        slots: fleet.rows.reduce((sum, row) => sum + row.slots, 0),
        busy: fleet.rows.reduce((sum, row) => sum + row.busy, 0),
        window: merged,
        windowMinutes,
      },
    }
  })
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

/**
 * Shape of `job_worker_processes.stats` (written by `processStats` in `watchdog.ts`). Unrecognized fields count as 0.
 */
export type ProcessStatsJson = {
  readonly minutes: number
  readonly running: Readonly<Record<string, number>>
  readonly stages: Readonly<Record<string, Partial<Record<keyof StageCounters, number | number[]>>>>
}

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

export function parseProcessStats(raw: unknown): { readonly minutes: number; readonly stages: Map<string, StageCounters>; readonly running: Map<string, number> } {
  const stages = new Map<string, StageCounters>()
  const running = new Map<string, number>()
  if (typeof raw !== "object" || raw === null) return { minutes: 0, stages, running }
  const value = raw as Record<string, unknown>
  const stageValues = typeof value["stages"] === "object" && value["stages"] !== null ? value["stages"] as Record<string, unknown> : {}
  for (const [name, entry] of Object.entries(stageValues)) {
    if (typeof entry !== "object" || entry === null) continue
    const fields = entry as Record<string, unknown>
    const buckets = Array.isArray(fields["durationBuckets"]) ? fields["durationBuckets"] : []
    stages.set(knownStage(name), {
      claimed: finiteOrZero(fields["claimed"]),
      succeeded: finiteOrZero(fields["succeeded"]),
      retried: finiteOrZero(fields["retried"]),
      failed: finiteOrZero(fields["failed"]),
      dead: finiteOrZero(fields["dead"]),
      cancelled: finiteOrZero(fields["cancelled"]),
      leaseLost: finiteOrZero(fields["leaseLost"]),
      notConfigured: finiteOrZero(fields["notConfigured"]),
      reclaimed: finiteOrZero(fields["reclaimed"]),
      throttled: finiteOrZero(fields["throttled"]),
      timeouts: finiteOrZero(fields["timeouts"]),
      unavailable: finiteOrZero(fields["unavailable"]),
      durationBuckets: Array.from({ length: DURATION_BUCKET_BOUNDS.length + 1 }, (_, index) => finiteOrZero(buckets[index])),
      durationSum: finiteOrZero(fields["durationSum"]),
      durationCount: finiteOrZero(fields["durationCount"]),
    })
  }
  const runningValues = typeof value["running"] === "object" && value["running"] !== null ? value["running"] as Record<string, unknown> : {}
  for (const [name, count] of Object.entries(runningValues)) running.set(knownStage(name), finiteOrZero(count))
  return { minutes: finiteOrZero(value["minutes"]), stages, running }
}

export type StageThroughput = {
  readonly completedPerMinute: number
  readonly claimedPerMinute: number
  readonly p50Seconds: number | undefined
  readonly p95Seconds: number | undefined
}

export function throughputOf(counters: StageCounters | undefined, minutes: number): StageThroughput {
  const window = Math.max(1, minutes)
  if (counters === undefined) return { completedPerMinute: 0, claimedPerMinute: 0, p50Seconds: undefined, p95Seconds: undefined }
  return {
    completedPerMinute: Math.round((counters.durationCount / window) * 100) / 100,
    claimedPerMinute: Math.round((counters.claimed / window) * 100) / 100,
    p50Seconds: percentileFromBuckets(counters.durationBuckets, 0.5),
    p95Seconds: percentileFromBuckets(counters.durationBuckets, 0.95),
  }
}
