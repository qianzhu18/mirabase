/**
 * The cross-process half of the "new work" signal: PostgreSQL `LISTEN` / `NOTIFY`.
 *
 * Enqueueing may happen in a receiving process and claiming in a worker process (`MIRABASE_ROLE`). The in-process
 * signal (`wakeup.ts`) does not reach the other process, so without this channel the first claim of every new entry
 * waits a full idle backoff, with no error anywhere.
 *
 * The sender already writes to the database: `pg_notify` runs in the same transaction and connection as the job INSERT,
 * and PostgreSQL delivers a notification only at COMMIT and never after a rollback.
 *
 * Notifications are not durable, not queued and not resent. Everything sent while the listener is disconnected is lost,
 * and a full `NOTIFY` queue is an error. Polling is therefore the baseline, not a backup; a notification only shortens
 * the delay. Do not remove polling: a lost notification would then leave content unprocessed forever.
 *
 * For the same reason the queue must be checked once after every (re)subscription.
 */

import type { NotificationConnection } from "../db/db-pg.js"
import type { Queryable } from "@mirabase/database"
import { log } from "../observability/logger.js"

/**
 * Channel name. There is one channel for the whole database, not one per tenant or stage: the payload means "look at
 * the queue", and the claim (`claimNextJob`) is cross-tenant anyway. With per-tenant channels a worker would need to
 * know the tenants before subscribing, which is what the queue tells it.
 */
export const JOB_READY_CHANNEL = "mirabase_job_ready"

/**
 * The payload is empty on purpose. PostgreSQL then folds duplicate notifications within one transaction into one, and
 * no user data enters the notification queue, which every connection of the database can listen to.
 */
const NOTIFY_JOB_READY_SQL = `SELECT pg_notify('${JOB_READY_CHANNEL}', '')`

/**
 * Tells other processes that the queue has new work.
 *
 * It must use the same handle as the job row write. Enqueueing almost always runs in a transaction, and a notification
 * sent in that transaction is delivered at COMMIT, so it never arrives before the job is visible. Another connection
 * would lose that property.
 *
 * The cost: a failing `pg_notify` rolls back the enqueue. It fails only when the asynchronous notification queue is
 * full, which means a listener stopped consuming long ago and the database is already unhealthy; failing loudly is
 * better then.
 */
export async function notifyJobReady(db: Queryable): Promise<void> {
  await db.query(NOTIFY_JOB_READY_SQL)
}

export type PgChannelListener = {
  /** Idempotent. The listener connection is closed when it resolves. */
  readonly stop: () => Promise<void>
}

export type JobReadyListener = PgChannelListener

/**
 * Floor and cap of the reconnect backoff. A drop is usually the network or a server restart, so second-scale retries
 * are enough.
 */
const RECONNECT_FLOOR_MS = 500
const RECONNECT_CEILING_MS = 30_000

export type PgChannelListenerOptions = {
  readonly channel: string
  /** Called on every (re)connect. Injected, so this layer does not depend on `pg`. */
  readonly connect: () => Promise<NotificationConnection>
  readonly onMessage: (payload: string) => void
  /** Called after every (re)subscription: notifications sent while disconnected are lost. */
  readonly onSubscribed: () => void
  /** Prefix of the log event names: `<prefix>_subscribed`, `<prefix>_dropped`, `<prefix>_connect_failed`. */
  readonly logPrefix: string
  readonly reconnectFloorMs?: number
  readonly reconnectCeilingMs?: number
}

/**
 * Subscribes to a channel and reconnects when the connection drops.
 *
 * The loop never fails: it retries with backoff and does not throw. The channel only affects latency, so it must not
 * keep the process from starting or make it exit. A persistent failure shows in the log as `<prefix>_connect_failed`.
 */
export function startPgChannelListener(options: PgChannelListenerOptions): PgChannelListener {
  const { channel, logPrefix } = options
  const floorMs = options.reconnectFloorMs ?? RECONNECT_FLOOR_MS
  const ceilingMs = Math.max(floorMs, options.reconnectCeilingMs ?? RECONNECT_CEILING_MS)

  let running = true
  let active: NotificationConnection | undefined
  let cancelWait: (() => void) | undefined

  // A cancellable wait: stop must not sit out a reconnect backoff, because `worker.stop()` runs under the shutdown
  // budget (server.ts).
  const wait = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        cancelWait = undefined
        resolve()
      }, ms)
      timer.unref?.()
      cancelWait = () => {
        clearTimeout(timer)
        cancelWait = undefined
        resolve()
      }
    })

  const runOnce = async (): Promise<void> => {
    const connection = await options.connect()
    active = connection
    try {
      if (!running) return
      // The close handler must be attached before `listen`: the subscription itself can hit a dropped connection, and a
      // late handler would leave the loop on a promise that never resolves.
      const dropped = new Promise<void>((resolve) => {
        connection.onClosed(resolve)
      })
      await connection.listen(channel, options.onMessage)
      log.info(`${logPrefix}_subscribed`, { channel })
      // Notifications sent while disconnected are lost, so the first thing after subscribing is one check of the queue.
      // Without it that work would wait for the next enqueue, which may be hours away.
      options.onSubscribed()
      await dropped
      if (running) log.error(`${logPrefix}_dropped`, { channel })
    } finally {
      active = undefined
      await connection.close()
    }
  }

  const loop = (async (): Promise<void> => {
    let delay = floorMs
    while (running) {
      try {
        await runOnce()
        delay = floorMs
      } catch (error) {
        if (running) log.error(`${logPrefix}_connect_failed`, undefined, error)
      }
      if (!running) return
      await wait(delay)
      delay = Math.min(delay * 2, ceilingMs)
    }
  })()

  let stopped: Promise<void> | undefined
  return {
    stop() {
      stopped ??= (async () => {
        running = false
        cancelWait?.()
        // Closing the active connection settles `dropped`, which lets the loop reach `!running`.
        await active?.close()
        await loop
      })()
      return stopped
    },
  }
}

export type JobReadyListenerOptions = {
  readonly connect: () => Promise<NotificationConnection>
  /** Called on each notification and after every resubscription. In production this is `wakeIdleWorkers`. */
  readonly onJobReady: () => void
  readonly reconnectFloorMs?: number
  readonly reconnectCeilingMs?: number
}

export function startJobReadyListener(options: JobReadyListenerOptions): JobReadyListener {
  const { onJobReady, ...connection } = options
  return startPgChannelListener({
    ...connection,
    channel: JOB_READY_CHANNEL,
    logPrefix: "worker.job_notify",
    onMessage: () => onJobReady(),
    onSubscribed: onJobReady,
  })
}
