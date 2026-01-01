import { randomUUID } from "node:crypto"

import { tryAcquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { log } from "../observability/logger.js"
import {
  projectionOutboxPendingAge,
  projectionReconcileRuns,
} from "../observability/metric-defs.js"
import { reconcileSearchProjection } from "./service.js"

/**
 * Periodic projection reconciliation.
 *
 * This file decides when a sweep runs, which replica runs it, which tenants it covers and how much one sweep does. The
 * comparison and repair are in `reconcileSearchProjection`.
 */

export const PROJECTION_RECONCILE_INTERVAL_SECONDS_ENV = "MIRABASE_PROJECTION_RECONCILE_INTERVAL_SECONDS"

/**
 * Six hours by default. Reconciliation compares every point of a tenant (one `listPoints` per tenant), and the drift it
 * finds (a crash between the two collection writes, an index changed by an operator, jobs that used up their retries)
 * matters at a scale of hours.
 */
const DEFAULT_INTERVAL_SECONDS = 6 * 60 * 60
const MIN_INTERVAL_SECONDS = 60
const MAX_INTERVAL_SECONDS = 86_400

/**
 * Maximum number of tenants reconciled per sweep.
 *
 * A bound is required: a sweep over all tenants would never end at scale, and it holds cross-tenant connections and
 * external index quota. Tenants are ordered by oldest last reconciliation first (from
 * `search_projection_drift_snapshots`), which gives a fair rotation. It also makes two replicas that run back to back
 * pick different tenants.
 */
const TENANT_BATCH_SIZE = 50

/**
 * Maximum number of dead intents replayed per tenant per sweep.
 *
 * Dead intents are normally few, but a provider outage can create thousands, and each replay schedules a job. Without a
 * bound one sweep could fill the queue and starve normal ingestion. The remainder is picked up by the next sweep.
 */
const DEAD_REPAIR_BUDGET_PER_TENANT = 500

/**
 * Key of the cluster-wide lease. It is stored in `meta`, one of the tables without a tenant and without RLS (migration
 * 0031): the lease belongs to no tenant, so tenant deletion leaves no residue (`tenancy/tenant-deletion.ts` clears
 * `meta` by entry prefix only).
 */
const RECONCILE_LEASE_KEY = "search-projection:reconcile:lease"

/**
 * Upper bound of the lease lifetime.
 *
 * This is not the reconciliation interval. The lease is released when a sweep ends, so the TTL only decides how long
 * others wait after the holder crashes. Five minutes, renewed once per tenant, keeps crash recovery at five minutes
 * while a slow sweep can hold the lease as long as it needs. An interval shorter than five minutes takes precedence.
 */
const MAX_LEASE_TTL_MS = 5 * 60 * 1_000

export type ProjectionReconcileConfig = {
  readonly intervalMs: number
}

/** Outcome of a sweep. `skipped`: another replica holds the lease. `lost`: the lease was taken over midway. */
export type ProjectionReconcileOutcome = "succeeded" | "skipped" | "stopped" | "lost" | "failed"

export type ProjectionReconcileSweepReceipt = {
  readonly outcome: ProjectionReconcileOutcome
  readonly tenants: number
  readonly missing: number
  readonly stale: number
  readonly orphan: number
  readonly dead: number
  /** Number of repair jobs scheduled, counted per entry (see `reconcileSearchProjection`). */
  readonly scheduled: number
  readonly skipped: boolean
  /** A shutdown signal arrived midway; the remaining tenants are left for the next sweep. */
  readonly stopped: boolean
}

/**
 * Resolves the reconciliation interval.
 *
 * `0` disables reconciliation explicitly, as distinct from unset, which uses the six-hour default. Any other invalid
 * value fails startup and names the variable instead of silently falling back to the default.
 */
export function resolveProjectionReconcileConfig(
  environment: Readonly<Record<string, string | undefined>>,
): ProjectionReconcileConfig | undefined {
  const raw = environment[PROJECTION_RECONCILE_INTERVAL_SECONDS_ENV]?.trim()
  if (raw === undefined || raw === "") return { intervalMs: DEFAULT_INTERVAL_SECONDS * 1_000 }
  const seconds = Number(raw)
  if (seconds === 0) return undefined
  if (!Number.isInteger(seconds) || seconds < MIN_INTERVAL_SECONDS || seconds > MAX_INTERVAL_SECONDS) {
    throw new Error(
      `${PROJECTION_RECONCILE_INTERVAL_SECONDS_ENV}=${raw} is invalid;`
        + ` expected 0 (disabled) or an integer from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}`,
    )
  }
  return { intervalMs: seconds * 1_000 }
}

/**
 * Tries to take the lease for one sweep and returns the owner token on success.
 *
 * Three layers, all required:
 *
 * - A transaction-level advisory lock serializes read lease, check expiry, write back. It covers only that short
 *   transaction (`pg_advisory_xact_lock` is released at COMMIT), so it cannot stop another replica from starting a
 *   second later.
 * - The lease in `meta` is the gate across replicas for the duration of a sweep. Expiry is judged by the database
 *   `now()`, so replica clocks need not agree. A session-level advisory lock is not used because it needs a dedicated
 *   session, and behind a transaction-mode connection pool it silently stops working.
 * - The owner token. An expiry time alone is not enough: if slow sweep A expires and B takes over, an unconditional
 *   clear by A would remove B's lease, and C could start while B is running. Renewal and release must match the owner,
 *   and a renewal that finds another owner must stop at once.
 */
async function claimReconcileLease(db: Db, leaseTtlMs: number): Promise<string | undefined> {
  const owner = randomUUID()
  const claimed = await runAcrossAllTenants("search-projection-reconcile-lease", () =>
    db.transaction(async (tx) => {
      if (!(await tryAcquireAdvisoryXactLock(tx, [RECONCILE_LEASE_KEY]))) return false
      const held = await tx.query<{ readonly held: number }>(
        `SELECT 1 AS held FROM meta
          WHERE key = $1 AND (value::jsonb->>'expires_at')::timestamptz > now()`,
        [RECONCILE_LEASE_KEY],
      )
      if (held.rows[0] !== undefined) return false
      await tx.query(
        `INSERT INTO meta (key, value)
         VALUES ($1, jsonb_build_object(
           'owner', $2::text,
           'expires_at', (now() + ($3::double precision::text || ' milliseconds')::interval)::text
         )::text)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [RECONCILE_LEASE_KEY, owner, leaseTtlMs],
      )
      return true
    }))
  return claimed ? owner : undefined
}

/**
 * Renews the lease. `false` means the lease expired and was taken over; the caller must stop at once, or two replicas
 * would schedule the same repairs.
 */
async function renewReconcileLease(db: Db, owner: string, leaseTtlMs: number): Promise<boolean> {
  const renewed = await runAcrossAllTenants("search-projection-reconcile-lease", () =>
    db.query<{ readonly key: string }>(
      `UPDATE meta
          SET value = jsonb_build_object(
            'owner', $2::text,
            'expires_at', (now() + ($3::double precision::text || ' milliseconds')::interval)::text
          )::text
        WHERE key = $1 AND value::jsonb->>'owner' = $2
        RETURNING key`,
      [RECONCILE_LEASE_KEY, owner, leaseTtlMs],
    ))
  return renewed.rows[0] !== undefined
}

/**
 * Releases the lease, only if this owner still holds it (see `claimReconcileLease`).
 */
async function releaseReconcileLease(db: Db, owner: string): Promise<void> {
  await runAcrossAllTenants("search-projection-reconcile-lease", () =>
    db.query(
      `DELETE FROM meta WHERE key = $1 AND value::jsonb->>'owner' = $2`,
      [RECONCILE_LEASE_KEY, owner],
    ))
}

async function listReconcileTenants(db: Db, limit: number): Promise<readonly string[]> {
  const result = await runAcrossAllTenants("search-projection-reconcile-scan", () =>
    db.query<{ readonly tenant: string }>(
      `SELECT ledger.tenant
         FROM (SELECT DISTINCT tenant FROM search_projection_outbox) AS ledger
         LEFT JOIN LATERAL (
           SELECT observed_at
             FROM search_projection_drift_snapshots snapshot
            WHERE snapshot.tenant = ledger.tenant
            ORDER BY observed_at DESC
            LIMIT 1
         ) AS last ON TRUE
        ORDER BY last.observed_at ASC NULLS FIRST, ledger.tenant
        LIMIT $1`,
      [limit],
    ))
  return result.rows.map((row) => row.tenant)
}

/**
 * Age of the oldest pending intent across all tenants, exported as a gauge.
 *
 * It carries no tenant label, because tenants are unbounded; the stuck tenant is found in structured logs and
 * `search_projection_drift_snapshots`. Dead rows are excluded: they have their own counter.
 *
 * Exported for a separate timer. The backlog age is an alert signal, so its refresh must not depend on the
 * reconciliation interval or on holding the lease. It reads one aggregate row and needs no mutual exclusion.
 */
export const PROJECTION_PENDING_AGE_REFRESH_MS = 30_000

export async function refreshPendingAgeGauge(db: Db): Promise<void> {
  const result = await runAcrossAllTenants("search-projection-reconcile-scan", () =>
    db.query<{ readonly age_seconds: number | null }>(
      `SELECT EXTRACT(EPOCH FROM (now() - min(updated_at)))::double precision AS age_seconds
         FROM search_projection_outbox
        WHERE status = 'pending'`,
    ))
  projectionOutboxPendingAge.set({}, result.rows[0]?.age_seconds ?? 0)
}

type SweepTally = {
  tenants: number
  missing: number
  stale: number
  orphan: number
  dead: number
  scheduled: number
}

/**
 * Runs one periodic reconciliation sweep.
 *
 * Every sweep logs exactly one structured line with its `outcome`, whichever path it leaves by. Drift itself is
 * reported per tenant and collection by `reportProjectionDrift`; that warning is the alert signal.
 */
export async function runProjectionReconcileSweep(
  engine: Engine,
  input: { readonly intervalMs: number; readonly signal?: AbortSignal },
): Promise<ProjectionReconcileSweepReceipt> {
  // Read the signal each time: a second direct `signal?.aborted === true` check would be narrowed by TypeScript to
  // always false.
  const aborted = (): boolean => input.signal?.aborted === true
  const startedAt = performance.now()
  const tally: SweepTally = { tenants: 0, missing: 0, stale: 0, orphan: 0, dead: 0, scheduled: 0 }
  let candidates = 0

  const finish = (outcome: ProjectionReconcileOutcome): ProjectionReconcileSweepReceipt => {
    projectionReconcileRuns.inc({ outcome })
    const fields = {
      outcome,
      tenants: tally.tenants,
      candidates,
      missing: tally.missing,
      stale: tally.stale,
      orphan: tally.orphan,
      dead: tally.dead,
      scheduled: tally.scheduled,
      duration_ms: Math.round(performance.now() - startedAt),
    }
    // A lost lease is the only sign that two replicas nearly swept the same tenants, so it is logged as a warning.
    if (outcome === "lost") log.warn("projection.reconcile_run", fields)
    else log.info("projection.reconcile_run", fields)
    return {
      ...tally,
      outcome,
      skipped: outcome === "skipped",
      stopped: outcome === "stopped",
    }
  }

  if (aborted()) return finish("stopped")

  const leaseTtlMs = Math.min(input.intervalMs, MAX_LEASE_TTL_MS)
  const owner = await claimReconcileLease(engine.db, leaseTtlMs)
  if (owner === undefined) return finish("skipped")

  try {
    await refreshPendingAgeGauge(engine.db)
    const tenants = await listReconcileTenants(engine.db, TENANT_BATCH_SIZE)
    candidates = tenants.length
    for (const tenant of tenants) {
      if (aborted()) return finish("stopped")
      // Renew before each tenant: a sweep can far outlast the lease, and liveness is asserted only while it makes
      // progress. A failed renewal means the lease was taken over.
      if (!(await renewReconcileLease(engine.db, owner, leaseTtlMs))) return finish("lost")
      // Must use `withEngineTenant` and must not run inside `runAcrossAllTenants`: the cross-tenant scope is the outer
      // one and wins, so every tenant would see all tenants' rows.
      const report = await reconcileSearchProjection(withEngineTenant(engine, tenant), {
        deadRepairLimit: DEAD_REPAIR_BUDGET_PER_TENANT,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      tally.tenants += 1
      tally.missing += report.missing
      tally.stale += report.stale
      tally.orphan += report.orphan
      tally.dead += report.dead
      tally.scheduled += report.scheduled
    }
    return finish(aborted() ? "stopped" : "succeeded")
  } catch (error) {
    finish("failed")
    throw error
  } finally {
    // Always release, even after an error; otherwise the following sweeps wait for the lease to expire. Only this
    // owner's lease is released.
    await releaseReconcileLease(engine.db, owner)
  }
}
