import { runAcrossAllTenants, runInTenantScope, type Queryable } from "@mirabase/database"

import { LIVE_PROCESS_SECONDS, parseProcessStats } from "./queue-snapshot.js"

/**
 * The queue of one tenant: queued and running jobs, whether the operator paused it, and an estimate of the remaining
 * time. Shown to callers (`GET /v2/queue`, batch write receipts, `Retry-After` of the 429 `ingest_backlog`); only the
 * tenant's own jobs are counted.
 *
 * The remaining time is an estimate: jobs completed per minute by the whole cluster in the last 15 minutes (the window
 * each worker process reports, `watchdog.ts`), times the tenant's share under fair queueing (1 / tenants with due
 * work), divided into the tenant's due jobs. Without a recent rate no estimate is given. The two cluster numbers are
 * cached in the process for 30 seconds, because the 429 path needs them too.
 */

export type TenantQueueState = {
  readonly queued: number
  readonly due: number
  readonly delayed: number
  readonly running: number
  readonly paused: boolean
  readonly paused_at?: string
  readonly oldest_queued_seconds?: number
  readonly eta_seconds?: number
}

type ClusterRate = { readonly completedPerMinute: number; readonly tenantsWithDueWork: number }

const CLUSTER_CACHE_MS = 30_000
let cached: { readonly value: ClusterRate; readonly at: number } | undefined

export function resetClusterRateCache(): void {
  cached = undefined
}

async function clusterRate(db: Queryable): Promise<ClusterRate> {
  const now = Date.now()
  if (cached !== undefined && now - cached.at < CLUSTER_CACHE_MS) return cached.value
  const value = await runAcrossAllTenants("queue-estimate-cluster", async () => {
    const fleet = await db.query<{ readonly stats: unknown }>(
      "SELECT stats FROM job_worker_processes WHERE heartbeat_at > now() - make_interval(secs => $1)",
      [LIVE_PROCESS_SECONDS],
    )
    let completed = 0
    let minutes = 0
    for (const row of fleet.rows) {
      const parsed = parseProcessStats(row.stats)
      minutes = Math.max(minutes, parsed.minutes)
      for (const counters of parsed.stages.values()) completed += counters.durationCount
    }
    const tenants = (await db.query<{ readonly tenants: number }>(
      `SELECT count(DISTINCT j.tenant)::int AS tenants FROM jobs j
        WHERE j.status = 'queued' AND j.run_after <= now()
          AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = j.tenant)`,
    )).rows[0]?.tenants ?? 0
    return { completedPerMinute: minutes > 0 ? completed / minutes : 0, tenantsWithDueWork: tenants }
  })
  cached = { value, at: now }
  return value
}

type TenantRow = {
  readonly queued: number
  readonly due: number
  readonly delayed: number
  readonly running: number
  readonly oldest: number | null
  readonly paused_at: string | null
}

/** Estimates the seconds needed to finish `due` due jobs. Returns undefined when there is no rate. */
export function estimateSeconds(due: number, rate: ClusterRate, tenantHasDueWork: boolean): number | undefined {
  if (due === 0) return 0
  if (rate.completedPerMinute <= 0) return undefined
  // The tenant itself counts among the tenants with due work; the cached value may not include it yet.
  const tenants = Math.max(1, rate.tenantsWithDueWork + (tenantHasDueWork && rate.tenantsWithDueWork === 0 ? 1 : 0))
  const perMinute = rate.completedPerMinute / tenants
  return Math.ceil((due / perMinute) * 60)
}

export async function readTenantQueueState(db: Queryable, tenant: string): Promise<TenantQueueState> {
  const row = (await runInTenantScope(tenant, () => db.query<TenantRow>(
    `SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
            count(*) FILTER (WHERE status = 'queued' AND run_after <= now())::int AS due,
            count(*) FILTER (WHERE status = 'queued' AND run_after > now())::int AS delayed,
            count(*) FILTER (WHERE status = 'running')::int AS running,
            floor(extract(epoch FROM now() - min(GREATEST(created_at, run_after))
              FILTER (WHERE status = 'queued' AND run_after <= now())))::int AS oldest,
            (SELECT paused_at::text FROM job_queue_pauses WHERE tenant = $1) AS paused_at
       FROM jobs WHERE tenant = $1 AND status IN ('queued', 'running')`,
    [tenant],
  ))).rows[0]
  const queued = row?.queued ?? 0
  const due = row?.due ?? 0
  const paused = row?.paused_at !== null && row?.paused_at !== undefined
  const eta = paused ? undefined : estimateSeconds(due, await clusterRate(db), due > 0)
  return {
    queued,
    due,
    delayed: row?.delayed ?? 0,
    running: row?.running ?? 0,
    paused,
    ...(row !== undefined && row.paused_at !== null ? { paused_at: new Date(row.paused_at).toISOString() } : {}),
    ...(row?.oldest === null || row?.oldest === undefined ? {} : { oldest_queued_seconds: row.oldest }),
    ...(eta === undefined ? {} : { eta_seconds: eta }),
  }
}
