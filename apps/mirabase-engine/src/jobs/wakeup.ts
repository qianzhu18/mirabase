/**
 * The in-process half of the "new work" signal.
 *
 * Idle workers sleep with backoff (see worker-pool). An enqueue wakes every sleeping loop, so a new job is not delayed
 * by a full backoff period.
 *
 * Enqueueing often runs in a transaction, so the in-process wake-up can precede the commit and the woken worker may see
 * nothing. That is harmless: waking resets the backoff to the floor (`pollMs`) and the next poll sees the job.
 *
 * The signal works only inside this process. `MIRABASE_ROLE` can split receiving and processing into two processes (see
 * `runtime-role.ts`); the cross-process half is PostgreSQL `LISTEN`/`NOTIFY` (`wakeup-channel.ts`). Always enqueue
 * through `signalJobReady` below and do not call `wakeIdleWorkers` directly: that sends half the signal, and the
 * missing half does not show in a single-process deployment.
 */

import type { Queryable } from "@mirabase/database"

import { notifyJobReady } from "./wakeup-channel.js"

type Waiter = (woken: boolean) => void

const waiters = new Set<Waiter>()

/**
 * Signals after an enqueue, on both paths:
 *
 * - across processes through the database channel, with the handle of the enqueue (same transaction, so delivery
 *   happens at commit);
 * - in process, so a single-process deployment (`MIRABASE_ROLE` unset means `all`) keeps its latency without
 *   `MIRABASE_JOB_NOTIFY_DATABASE_URL`.
 *
 * Both live in one function so that no enqueue site can omit either: an omission raises no error and only shows as
 * slowness.
 */
export async function signalJobReady(db: Queryable): Promise<void> {
  await notifyJobReady(db)
  wakeIdleWorkers()
}

/**
 * Handles that have already signalled in their transaction.
 *
 * The driver creates a new handle for every transaction (`clientQueryable(client)` in `db-pg.ts`), so object identity
 * is transaction identity. The WeakSet does not leak: nothing references the handle once the transaction ends.
 */
const signalledTransactions = new WeakSet<object>()

/**
 * A transaction handle has no `transaction` member (`Transaction = Queryable`); a `Db` has one. The distinction matters
 * because an autocommit handle must not be deduplicated: each insert through it is its own transaction.
 *
 * A `Db` that wraps a transaction (from `engineInTransaction`) counts as a `Db` and signals every time. An extra signal
 * is nearly free; a missing one causes delay.
 */
function isTransactionHandle(db: Queryable): boolean {
  return !("transaction" in db)
}

/**
 * Signals an enqueue once per transaction.
 *
 * One transaction may insert several jobs (a publish inserts projection, relate and classify). PostgreSQL already
 * merges identical notifications of one transaction, so repeated calls only cost round trips. The in-process half needs
 * one call as well.
 */
export async function signalJobReadyOnce(db: Queryable): Promise<void> {
  if (!isTransactionHandle(db)) {
    await signalJobReady(db)
    return
  }
  if (signalledTransactions.has(db)) return
  // Mark first, then send, and do not retry a failed send: the channel is a best-effort accelerator, and retries would
  // turn a database blip into a storm.
  signalledTransactions.add(db)
  await signalJobReady(db)
}

/**
 * Wakes every worker of this process that is in backoff.
 *
 * Callers are `signalJobReady` (enqueue), the notification listener, and shutdown (`worker-pool.stop()`), which must
 * not use the database channel because it wakes its own exiting process.
 */
export function wakeIdleWorkers(): void {
  if (waiters.size === 0) return
  // Clear before calling back: a callback that calls `sleepUntilWork` again must not be removed by this round's clear.
  const pending = [...waiters]
  waiters.clear()
  for (const wake of pending) wake(true)
}

/**
 * Sleeps until the timeout or a wake-up, whichever comes first.
 *
 * @returns true when woken, false on timeout. The caller resets its backoff to the floor or keeps backing off
 * accordingly.
 */
export function sleepUntilWork(ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (woken: boolean): void => {
      if (settled) return
      settled = true
      waiters.delete(waiter)
      clearTimeout(timer)
      resolve(woken)
    }
    const waiter: Waiter = finish
    // Deliberately not unref'd: the timer keeps the process alive.
    const timer = setTimeout(() => finish(false), ms)
    waiters.add(waiter)
  })
}

export function idleWaiterCount(): number {
  return waiters.size
}
