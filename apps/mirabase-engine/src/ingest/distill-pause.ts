import type { Db, Queryable } from "@mirabase/database"

import { signalJobReadyOnce } from "../jobs/wakeup.js"
import { releaseBookedDistillSlots } from "./distill-slots.js"
import { acquireStagePacingLock } from "./side-stage-finish.js"

/**
 * Per-tenant pause of auto-distillation (migration 0070), set through `PUT /internal/v1/tenants/{tenant_id}/distill`.
 *
 * While paused, `stage-distill.ts` does not call the model. Publishing still enqueues distillation at `paused_until`,
 * and jobs already queued are rescheduled to that time when their turn comes. The pause ends by itself once
 * `paused_until` passes.
 *
 * Whether a tenant is paused is always judged with the database `now()`, never the process clock, so the clock that
 * stores the time also judges it and workers cannot disagree through clock drift. Timestamps are emitted by PostgreSQL
 * (microseconds, UTC), in the same format as `created_at` in the usage ledger.
 */
export type TenantDistillPause = {
  readonly tenantId: string
  /** UTC with microsecond precision; null when never set or cleared. A time already in the past is returned as is. */
  readonly pausedUntil: string | null
  readonly paused: boolean
}

type PauseRow = { readonly paused_until: string | null; readonly paused: boolean }

const PAUSED_UNTIL_TEXT = `to_char(paused_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export async function readTenantDistillPause(db: Queryable, tenantId: string): Promise<TenantDistillPause> {
  const result = await db.query<PauseRow>(
    `SELECT ${PAUSED_UNTIL_TEXT} AS paused_until, COALESCE(paused_until > now(), FALSE) AS paused
       FROM tenant_distill_settings WHERE tenant = $1`,
    [tenantId],
  )
  const row = result.rows[0]
  return { tenantId, pausedUntil: row?.paused_until ?? null, paused: row?.paused ?? false }
}

/**
 * Overwrites the pause: rescheduling and clearing (null) are the same operation, and writing the same value again has
 * no side effect.
 *
 * When a pause is lifted early or shortened, distill jobs queued at or after the old expiry move forward by the same
 * duration, so the per-tenant spacing is preserved; if the new expiry is already past they are released now. Extending
 * a pause leaves them alone: they are rescheduled to the new expiry when their turn comes. One SQL statement reads the
 * old value, writes the new one and moves the jobs.
 *
 * Takes the tenant's distill pacing lock first. Everything that enqueues distillation (publish, Space move, side stage
 * rescheduling) reads the pause and writes its job under the same lock; otherwise a publish that read the old pause and
 * has not committed would keep its job at the old expiry. The lock is released with the transaction, and the statement
 * that reads the old value starts only after the lock is held.
 */
export async function writeTenantDistillPause(
  db: Db,
  tenantId: string,
  pausedUntil: string | null,
): Promise<TenantDistillPause> {
  return db.transaction(async (tx) => {
    await acquireStagePacingLock(tx, tenantId, "distill")
    return writeTenantDistillPauseLocked(tx, tenantId, pausedUntil)
  })
}

async function writeTenantDistillPauseLocked(
  db: Queryable,
  tenantId: string,
  pausedUntil: string | null,
): Promise<TenantDistillPause> {
  const result = await db.query<PauseRow & { readonly released: number }>(
    `WITH previous AS (
       SELECT paused_until AS previous_until FROM tenant_distill_settings WHERE tenant = $1
     ), written AS (
       INSERT INTO tenant_distill_settings (tenant, paused_until) VALUES ($1, $2::timestamptz)
       ON CONFLICT (tenant) DO UPDATE SET paused_until = EXCLUDED.paused_until, updated_at = now()
       RETURNING paused_until
     ), released AS (
       UPDATE jobs j
          SET run_after = GREATEST(
                now(),
                j.run_after - (p.previous_until - GREATEST(now(), COALESCE(w.paused_until, now())))
              ),
              updated_at = now()
         FROM previous p, written w
        -- Cue jobs wait for the same pause (stage-cue.ts) and are released with it.
        WHERE j.tenant = $1 AND j.stage IN ('distill', 'cue') AND j.status = 'queued'
          AND p.previous_until > now()
          AND (w.paused_until IS NULL OR w.paused_until < p.previous_until)
          -- Queued with run_after = now() + remaining seconds (float8), which can be one microsecond before the due time.
          AND j.run_after >= p.previous_until - interval '1 second'
       RETURNING j.id
     )
     SELECT ${PAUSED_UNTIL_TEXT} AS paused_until, COALESCE(paused_until > now(), FALSE) AS paused,
            (SELECT count(*)::int FROM released) AS released
       FROM written`,
    [tenantId, pausedUntil],
  )
  const row = result.rows[0]
  if ((row?.released ?? 0) > 0) await signalJobReadyOnce(db)
  return { tenantId, pausedUntil: row?.paused_until ?? null, paused: row?.paused ?? false }
}

/**
 * Lifts the pause written when the free plan's model quota ran out (`pauseWhenOutOfModelTokens` in `stage-distill.ts`,
 * until 00:00 UTC on the first day of next month, or until the next 00:00 UTC for the daily spend ceiling); called on a
 * plan upgrade. Only a pause expiring exactly at one of those two instants is lifted; other pauses are left alone. Takes the same pacing lock as `writeTenantDistillPause`, and
 * distill jobs queued at the start of next month are released with it. Returns whether a pause was lifted.
 */
export async function releaseModelBudgetDistillPause(db: Db, tenantId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await acquireStagePacingLock(tx, tenantId, "distill")
    const row = (await tx.query<{ readonly budget: boolean }>(
      `SELECT paused_until IN (date_trunc('month', now(), 'UTC') + interval '1 month', date_trunc('day', now(), 'UTC') + interval '1 day') AS budget
         FROM tenant_distill_settings WHERE tenant = $1 AND paused_until > now()`,
      [tenantId],
    )).rows[0]
    if (row?.budget !== true) return false
    await writeTenantDistillPauseLocked(tx, tenantId, null)
    return true
  })
}

/**
 * Makes all rate-booked distill slots of the tenant due now so each is judged again at the current rate; called on a
 * plan change. Takes the same pacing lock as booking. Returns the number of jobs released.
 */
export async function releaseDistillSlots(db: Db, tenantId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await acquireStagePacingLock(tx, tenantId, "distill")
    const released = await releaseBookedDistillSlots(tx, tenantId)
    if (released > 0) await signalJobReadyOnce(tx)
    return released
  })
}

/** Gate used by `stage-distill.ts`, checked once before enqueueing and once before calling the model. */
export async function tenantDistillPaused(db: Queryable, tenantId: string): Promise<boolean> {
  const result = await db.query<{ readonly paused: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM tenant_distill_settings WHERE tenant = $1 AND paused_until > now()
     ) AS paused`,
    [tenantId],
  )
  return result.rows[0]?.paused === true
}

/**
 * Returns the seconds of pause remaining (database clock, fractional), or undefined when not paused. Enqueueing uses it
 * to push distillation to the pause expiry: `now()` is constant within a transaction, so the resulting `run_after`
 * lands exactly on `paused_until`, and only later outside a transaction. A caller that computes an enqueue time from it
 * must already hold the tenant's distill pacing lock (`acquireStagePacingLock`); see `writeTenantDistillPause`.
 */
export async function tenantDistillPauseRemainingSeconds(db: Queryable, tenantId: string): Promise<number | undefined> {
  const result = await db.query<{ readonly remaining: number }>(
    `SELECT extract(epoch FROM paused_until - now())::float8 AS remaining
       FROM tenant_distill_settings WHERE tenant = $1 AND paused_until > now()`,
    [tenantId],
  )
  return result.rows[0]?.remaining
}
