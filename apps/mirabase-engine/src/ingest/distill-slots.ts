import type { Transaction } from "@mirabase/database"

/**
 * Rate-based slot booking in which the Spaces of one tenant take turns.
 *
 * On the developer API, a distill job that finds the tenant's hourly count used up at model-call time books a slot: one
 * chain per tenant, one slot every 3600 / rate seconds, one job per slot (`slotSeconds` in `side-stage-finish.ts`).
 * Booking always at the end of the chain would make one small note in another Space wait behind a whole import backlog.
 *
 * Rules (the booker holds the tenant's pacing lock, so one at a time):
 * - The Space has no slot in the chain: it takes the earliest slot whose Space has another slot booked behind it. A
 *   Space with a single slot never gives it up, so Spaces that each write one entry stay in arrival order.
 * - The Space already has slots: looking past its own last slot, after every other Space has had one turn, it takes the
 *   first slot that is a second slot of the same Space. The Spaces therefore alternate slot by slot.
 * - The job whose slot is taken rebooks at the end of the chain; its Space falls back by one slot in total. It keeps
 *   its `parked` flag: a windowed distillation continuing at its slot is not parked (its write reports `pending`), a
 *   job waiting for the hourly count already is.
 * - Only `SLOT_WINDOW` slots ahead are examined. With nothing to take, the job books at the end of the chain.
 *
 * Each booking reads a bounded number of rows and updates two (its own and the one that gave up the slot). A slot still
 * holds one job, so nothing contends when it comes due and each job is claimed once for its slot.
 *
 * The search for a slot to take relaxes "not earlier than the next free slot" by one second: that time is rounded up to
 * a whole second (`ceil` in `distillPace`) and the first slot in the chain was booked earlier by the same rounding, so
 * the two can differ by under a second. The time taken is still the later of it and now plus the wait.
 *
 * A job holds a slot when `jobs.slot_at = jobs.run_after` (migration 0126). When anything else changes `run_after`
 * (backoff, an operator delay, repointing to a new version) the equality breaks: the job no longer counts as a slot and
 * its time cannot be taken. Distill jobs still inside the merge window or in backoff are not slots.
 */

/** Number of slots a booking looks ahead. */
export const SLOT_WINDOW = 512

/**
 * Finds a slot given up by another Space for `jobId`, the distill job being settled (still `running`). On success the
 * job that gave up the slot is rebooked at the end of the chain and the slot time is returned (`timestamptz` text,
 * microseconds preserved). Returns undefined when there is nothing to take; the caller then books at the end of the
 * chain.
 *
 * The caller must already hold the tenant's distill pacing lock (`acquireStagePacingLock`). The row giving up its slot
 * is locked with `FOR UPDATE SKIP LOCKED`: if another transaction is changing it (cancel, purge, operator action) it is
 * skipped, so no row lock is awaited while holding the pacing lock and the caller's own job.
 */
export async function takeDistillTurn(
  tx: Transaction,
  input: { readonly jobId: string; readonly tenant: string; readonly earliestSeconds: number; readonly slotSeconds: number },
): Promise<string | undefined> {
  const own = (await tx.query<{ readonly fair_flow: string; readonly own_tail: string | null }>(
    `SELECT job.fair_flow,
            (SELECT booked.run_after::text FROM jobs AS booked
              WHERE booked.tenant = job.tenant AND booked.fair_flow = job.fair_flow
                AND booked.stage = 'distill' AND booked.status = 'queued' AND booked.slot_at = booked.run_after
                AND booked.run_after > now()
              ORDER BY booked.run_after DESC LIMIT 1) AS own_tail
       FROM jobs AS job WHERE job.id = $1 AND job.tenant = $2`,
    [input.jobId, input.tenant],
  )).rows[0]
  if (own === undefined) return undefined
  const yielded = own.own_tail === null
    ? await firstSlotOfBusySpace(tx, input, own.fair_flow)
    : await nextTurnAfter(tx, input, own.fair_flow, own.own_tail)
  if (yielded === undefined) return undefined
  // Move the job giving up its slot only if it is still queued and still holds that slot; skip it when another
  // transaction holds it.
  const locked = await tx.query(
    `SELECT 1 FROM jobs
      WHERE id = $1 AND tenant = $2 AND stage = 'distill' AND status = 'queued'
        AND slot_at = run_after AND run_after = $3::timestamptz
      FOR UPDATE SKIP LOCKED`,
    [yielded.id, input.tenant, yielded.run_after],
  )
  if (locked.rows.length === 0) return undefined
  await tx.query(
    `UPDATE jobs AS moved
        SET run_after = tail.at, slot_at = tail.at, updated_at = now()
       FROM (SELECT GREATEST(
                      $3::timestamptz,
                      COALESCE((SELECT latest.run_after FROM jobs AS latest
                                 WHERE latest.tenant = $2 AND latest.stage = 'distill' AND latest.status = 'queued'
                                   AND latest.run_after > now()
                                 ORDER BY latest.run_after DESC LIMIT 1), '-infinity'::timestamptz)
                    ) + make_interval(secs => $4::double precision) AS at) AS tail
      WHERE moved.id = $1`,
    [yielded.id, input.tenant, yielded.run_after, input.slotSeconds],
  )
  return yielded.run_after
}

type Slot = { readonly id: string; readonly run_after: string }

/** Returns the first slot after `earliestSeconds` whose Space has another slot booked behind it. */
async function firstSlotOfBusySpace(
  tx: Transaction,
  input: { readonly tenant: string; readonly earliestSeconds: number },
  flow: string,
): Promise<Slot | undefined> {
  return (await tx.query<Slot>(
    `SELECT ahead.id, ahead.run_after::text
       FROM (SELECT slot.id, slot.run_after, slot.fair_flow FROM jobs AS slot
              WHERE slot.tenant = $1 AND slot.stage = 'distill' AND slot.status = 'queued' AND slot.slot_at = slot.run_after
                AND slot.run_after >= now() + make_interval(secs => GREATEST(0, $2::double precision - 1))
              ORDER BY slot.run_after LIMIT ${String(SLOT_WINDOW)}) AS ahead
      WHERE ahead.fair_flow <> $3
        AND EXISTS (SELECT 1 FROM jobs AS later
                     WHERE later.tenant = $1 AND later.fair_flow = ahead.fair_flow
                       AND later.stage = 'distill' AND later.status = 'queued' AND later.slot_at = later.run_after
                       AND later.run_after > ahead.run_after)
      ORDER BY ahead.run_after LIMIT 1`,
    [input.tenant, input.earliestSeconds, flow],
  )).rows[0]
}

/** Returns the first slot after this Space's own last slot (`ownTail`) that is a second slot of one Space. */
async function nextTurnAfter(
  tx: Transaction,
  input: { readonly tenant: string; readonly earliestSeconds: number },
  flow: string,
  ownTail: string,
): Promise<Slot | undefined> {
  return (await tx.query<Slot>(
    `SELECT turns.id, turns.run_after::text
       FROM (SELECT ahead.id, ahead.run_after, ahead.fair_flow,
                    row_number() OVER (PARTITION BY ahead.fair_flow ORDER BY ahead.run_after, ahead.id) AS turn
               FROM (SELECT slot.id, slot.run_after, slot.fair_flow FROM jobs AS slot
                      WHERE slot.tenant = $1 AND slot.stage = 'distill' AND slot.status = 'queued' AND slot.slot_at = slot.run_after
                        AND slot.run_after > $4::timestamptz
                        AND slot.run_after >= now() + make_interval(secs => GREATEST(0, $2::double precision - 1))
                      ORDER BY slot.run_after LIMIT ${String(SLOT_WINDOW)}) AS ahead) AS turns
      WHERE turns.turn = 2 AND turns.fair_flow <> $3
      ORDER BY turns.run_after LIMIT 1`,
    [input.tenant, input.earliestSeconds, flow, ownTail],
  )).rows[0]
}

/**
 * Makes all booked slots of the tenant due now. After a plan change alters the hourly rate, booked slots would
 * otherwise keep their old spacing. Each released job is claimed once and either runs or rebooks at the new rate.
 * Returns the number of jobs released.
 */
export async function releaseBookedDistillSlots(tx: Pick<Transaction, "query">, tenant: string): Promise<number> {
  const released = await tx.query(
    `UPDATE jobs SET run_after = now(), slot_at = NULL, updated_at = now()
      WHERE tenant = $1 AND stage = 'distill' AND status = 'queued' AND slot_at = run_after AND run_after > now()
      RETURNING id`,
    [tenant],
  )
  return released.rows.length
}
