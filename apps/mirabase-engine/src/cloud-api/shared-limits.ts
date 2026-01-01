import { createHash, randomBytes } from "node:crypto"

import type { Db } from "@mirabase/database"
import { log } from "../observability/logger.js"
import { createWaitQueues, waitingIn, wakeHead, type WaitQueues } from "./wait-in-line.js"

/**
 * Rate limits of the developer API stored in the database and shared by all API replicas (migration 0130).
 *
 * In-process token buckets and concurrency slots (search, answer, per-Space write) multiply with the replica count (see
 * the header of `developer-limits.ts`). With `MIRABASE_DEVELOPER_SHARED_LIMITS=on` this module takes over:
 *
 * - Token buckets: one `mirabase_take_rate_tokens` call per request judges the key bucket and the tenant bucket
 *   together and deducts one from each only if all have enough. Rules, capacity, refill rate and `RateLimit-*` values
 *   match the in-process version; the clock is the database clock.
 * - Concurrency slots: `mirabase_take_slots` takes (transaction-level advisory lock on the slot key, counting unexpired
 *   leases) and a `DELETE` releases. Leases held by this process are renewed every 30 seconds (a quarter of
 *   `LEASE_SECONDS`); after a crash a lease stops counting within `LEASE_SECONDS`. Queueing stays bounded and first
 *   come, first served within a process (`WaitQueues`); slots released by other replicas are found by polling the
 *   database every `POLL_MS`, so across replicas a waiter is served eventually but not in strict order.
 * - A database error never blocks requests: the decision falls back in-process (each replica on its own), logged at
 *   most once a minute. Rate limiting is load protection and must not reject normal requests when its own storage
 *   fails; billing quotas are enforced elsewhere.
 *
 * Keys are hashed in process (SHA-256, hex): the tables hold no tenant name, key id or session id, so they need no
 * row-level security.
 */
export const LEASE_SECONDS = 120
const RENEW_MS = (LEASE_SECONDS * 1000) / 4
const SWEEP_MS = 60_000
/** How often a queued request asks the database whether another replica released a slot. */
export const POLL_MS = 50

export type SharedRateTake = {
  readonly allowed: boolean
  /** Tokens in each bucket after refill and before deduction, in the order passed in. */
  readonly tokens: readonly number[]
}

export type SharedLimitStore = {
  takeRate(buckets: readonly { readonly key: readonly string[]; readonly capacity: number }[]): Promise<SharedRateTake>
  /** 0 means taken (one row per slot); otherwise the 1-based index of the first full slot, and nothing is recorded. */
  takeSlots(slots: readonly { readonly key: readonly string[]; readonly limit: number }[], leaseId: string): Promise<number>
  releaseSlots(leaseId: string): Promise<void>
  readonly holder: string
  stop(): Promise<void>
}

export function hashLimitKey(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex")
}

export function newLeaseId(): string {
  return `lease_${randomBytes(12).toString("hex")}`
}

/**
 * `db` is the connection pool of the engine; tenant scope is not required because the two tables have no row-level
 * security. `holder` defaults to a random id of this process. Timers are unref'd and do not block exit; `stop()`
 * deletes every lease held by this process.
 */
/**
 * Delays in milliseconds between retries of a failed release DELETE. After the last retry the periodic cleanup takes
 * over; the lease is not renewed and expires within `LEASE_SECONDS`.
 */
const RELEASE_RETRY_MS = [100, 500, 2_000] as const

export function createSharedLimitStore(
  db: Db,
  options: { readonly holder?: string; readonly releaseRetryMs?: readonly number[] } = {},
): SharedLimitStore {
  const holder = options.holder ?? `proc_${randomBytes(8).toString("hex")}`
  const retryMs = options.releaseRetryMs ?? RELEASE_RETRY_MS
  // Leases this process actually holds. Only these are renewed: renewing everything under the holder would keep alive a
  // row left by a failed release (or by a take that committed but returned an error), and a slot with limit 1 (answer,
  // per-Space write) would return 429 until restart.
  const live = new Set<string>()
  // Leases whose release failed; the periodic cleanup retries them. They are not in `live`, are not renewed and stop
  // counting within `LEASE_SECONDS`.
  const orphans = new Set<string>()
  const remove = async (leaseId: string): Promise<boolean> => {
    try {
      await db.query("DELETE FROM developer_slot_leases WHERE lease_id = $1", [leaseId])
      orphans.delete(leaseId)
      return true
    } catch (error) {
      log.warn("shared_limits.release_failed", { lease_id: leaseId }, error)
      orphans.add(leaseId)
      return false
    }
  }
  const removeWithRetry = async (leaseId: string): Promise<void> => {
    if (await remove(leaseId)) return
    for (const delay of retryMs) {
      await new Promise((resolve) => { setTimeout(resolve, delay).unref?.() })
      if (await remove(leaseId)) return
    }
  }
  const renew = setInterval(() => {
    if (live.size === 0) return
    void db.query(
      "UPDATE developer_slot_leases SET expires_at = clock_timestamp() + make_interval(secs => $2) WHERE holder = $1 AND lease_id = ANY($3::text[])",
      [holder, LEASE_SECONDS, [...live]],
    ).catch((error: unknown) => log.warn("shared_limits.renew_failed", undefined, error))
  }, RENEW_MS)
  renew.unref?.()
  const sweep = setInterval(() => {
    for (const leaseId of [...orphans]) void remove(leaseId)
    // A bucket idle for a minute is full again, equivalent to no row; expired leases no longer count. Concurrent
    // deletion by several replicas is harmless.
    void db.exec(`DELETE FROM developer_rate_buckets WHERE updated_at < clock_timestamp() - interval '2 minutes';
      DELETE FROM developer_slot_leases WHERE expires_at < clock_timestamp()`)
      .catch((error: unknown) => log.warn("shared_limits.sweep_failed", undefined, error))
  }, SWEEP_MS)
  sweep.unref?.()
  return {
    holder,
    async takeRate(buckets) {
      const result = await db.query<{ readonly out_position: number; readonly out_tokens: number; readonly out_allowed: boolean }>(
        "SELECT out_position, out_tokens, out_allowed FROM mirabase_take_rate_tokens($1::text[], $2::float8[])",
        [buckets.map((bucket) => hashLimitKey(bucket.key)), buckets.map((bucket) => bucket.capacity)],
      )
      const rows = [...result.rows].sort((a, b) => a.out_position - b.out_position)
      if (rows.length !== buckets.length) throw new Error("mirabase_take_rate_tokens returned an unexpected row count")
      return { allowed: rows[0]?.out_allowed === true, tokens: rows.map((row) => Number(row.out_tokens)) }
    },
    async takeSlots(slots, leaseId) {
      live.add(leaseId)
      let full: unknown
      try {
        const result = await db.query<{ readonly full: number }>(
          "SELECT mirabase_take_slots($1::text[], $2::int[], $3, $4, $5) AS full",
          [slots.map((slot) => hashLimitKey(slot.key)), slots.map((slot) => slot.limit), leaseId, holder, LEASE_SECONDS],
        )
        full = result.rows[0]?.full
      } catch (error) {
        // It is unknown whether the take committed (a connection dropped before the reply also lands here): assume it
        // may hold the slot, leave deletion to the release retry, and let the caller fall back in-process at once. Do
        // not await the DELETE here: with an exhausted pool it would wait for another connection timeout.
        live.delete(leaseId)
        orphans.add(leaseId)
        void removeWithRetry(leaseId)
        throw error
      }
      if (full !== 0) live.delete(leaseId)
      if (typeof full !== "number") throw new Error("mirabase_take_slots returned no row")
      return full
    },
    async releaseSlots(leaseId) {
      live.delete(leaseId)
      await removeWithRetry(leaseId)
    },
    async stop() {
      clearInterval(renew)
      clearInterval(sweep)
      live.clear()
      orphans.clear()
      await db.query("DELETE FROM developer_slot_leases WHERE holder = $1", [holder])
    },
  }
}

// Process-wide switch, installed once at startup (`server-runtime.ts`). Not installed means off: all callers use the
// in-process path.

let configured: SharedLimitStore | undefined

export function configureSharedLimits(store: SharedLimitStore | undefined): void {
  configured = store
}

export function sharedLimits(): SharedLimitStore | undefined {
  return configured
}

export function resolveSharedLimitsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env["MIRABASE_DEVELOPER_SHARED_LIMITS"]?.trim() ?? ""
  if (raw === "" || raw === "off") return false
  if (raw === "on") return true
  throw new Error(`MIRABASE_DEVELOPER_SHARED_LIMITS=${raw} is invalid; expected on or off`)
}

let lastFallbackLogMs = Number.NEGATIVE_INFINITY

/** Logs a line when a database error causes an in-process fallback, at most once a minute. */
export function noteSharedLimitFallback(what: string, error: unknown): void {
  const now = Date.now()
  if (now - lastFallbackLogMs < 60_000) return
  lastFallbackLogMs = now
  log.warn("shared_limits.fallback_to_process", { what }, error)
}

// Queueing follows the rules of `wait-in-line.ts` (bounded, first come first served, leave on disconnect), except that
// slot availability is asked of the database.

export type SharedLease = {
  holdUntil(settled: Promise<void>): void
  release(): void
}

export type SharedSlotOutcome =
  | { readonly kind: "taken"; readonly lease: SharedLease }
  /** Slot `index` is full and the caller does not queue for it (the tenant total for search). */
  | { readonly kind: "full"; readonly index: number }

/**
 * Takes a group of slots, queueing briefly when full. `waitFor(index)` says whether the full slot is worth waiting for
 * (the tenant total for search is not, as in process). Throws `busy()` when the queue is full or the deadline passes,
 * and `aborted()` when the caller disconnects. Database errors propagate so the caller can fall back in-process.
 */
export async function waitForSharedSlots(options: {
  readonly store: SharedLimitStore
  readonly queues: WaitQueues
  readonly queueKey: string
  readonly slots: readonly { readonly key: readonly string[]; readonly limit: number }[]
  readonly waitFor: (index: number) => boolean
  readonly maxWaitMs: number
  readonly maxWaiters: number
  readonly busy: () => Error
  readonly aborted: () => Error
  readonly signal?: AbortSignal
}): Promise<SharedSlotOutcome> {
  const { store, queues, queueKey } = options
  const take = async (): Promise<SharedSlotOutcome | undefined> => {
    const leaseId = newLeaseId()
    const full = await store.takeSlots(options.slots, leaseId)
    if (full === 0) return { kind: "taken", lease: sharedLease(store, queues, queueKey, leaseId) }
    if (!options.waitFor(full)) return { kind: "full", index: full }
    return undefined
  }
  if (waitingIn(queues, queueKey) === 0) {
    const first = await take()
    if (first !== undefined) return first
  }
  if (options.maxWaitMs <= 0 || waitingIn(queues, queueKey) >= options.maxWaiters) throw options.busy()
  const deadline = Date.now() + options.maxWaitMs
  let wake = (): void => undefined
  const waiter = { wake: () => wake() }
  queues.set(queueKey, [...(queues.get(queueKey) ?? []), waiter])
  const leave = (): void => {
    const remaining = (queues.get(queueKey) ?? []).filter((item) => item !== waiter)
    if (remaining.length === 0) queues.delete(queueKey)
    else queues.set(queueKey, remaining)
  }
  try {
    for (;;) {
      if (options.signal?.aborted === true) throw options.aborted()
      if (queues.get(queueKey)?.[0] === waiter) {
        const outcome = await take()
        if (outcome !== undefined) {
          leave()
          // This request got its slots and there may be room for others: wake the next waiter to ask the database.
          wakeHead(queues, queueKey)
          return outcome
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw options.busy()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(remaining, POLL_MS))
        function done(): void {
          clearTimeout(timer)
          options.signal?.removeEventListener("abort", done)
          resolve()
        }
        wake = done
        options.signal?.addEventListener("abort", done, { once: true })
      })
    }
  } finally {
    const wasHead = queues.get(queueKey)?.[0] === waiter
    leave()
    if (wasHead) wakeHead(queues, queueKey)
  }
}

function sharedLease(store: SharedLimitStore, queues: WaitQueues, queueKey: string, leaseId: string): SharedLease {
  let released = false
  let deferredUntil: Promise<void> | undefined
  const free = (): void => {
    void store.releaseSlots(leaseId)
      .catch((error: unknown) => log.warn("shared_limits.release_failed", undefined, error))
      .finally(() => wakeHead(queues, queueKey))
  }
  return {
    holdUntil(settled) {
      if (released || deferredUntil !== undefined) return
      deferredUntil = settled
    },
    release() {
      if (released) return
      released = true
      if (deferredUntil === undefined) {
        free()
        return
      }
      void deferredUntil.then(free, free)
    },
  }
}

export function createSharedWaitQueues(): WaitQueues {
  return createWaitQueues()
}
