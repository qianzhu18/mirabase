import { EngineError } from "../engine-error.js"

/** At most 4 concurrent waiters per key; a long poll lasts at most 30 seconds. */
export const MAX_WAITERS_PER_OWNER = 4
export const MAX_WAIT_SECONDS = 30
/**
 * Notifications can be lost (disconnects, differing keys between replicas, no listener connection); waiters recheck at
 * this interval.
 */
export const WAITER_RECHECK_MS = 5_000

/**
 * A waiter. Call `enter` before reading the database: a notification that arrives between the read and the wait is
 * remembered and makes the next `next` return at once. A wait holds no transaction or connection, only a timer.
 */
export type ChangeWaiter = {
  /** Resolves on a notification, a timeout or an abort. The caller reads again; no reason is given. */
  readonly next: (timeoutMs: number, signal?: AbortSignal) => Promise<void>
  readonly leave: () => void
}

export type ChangeWaiterHub = {
  /** Throws 429 `too_many_waiters` above the per-owner limit. */
  readonly enter: (input: { readonly owner: string; readonly topic: string }) => ChangeWaiter
  readonly publish: (topic: string) => void
  /** Called after the listener connection resubscribes: notifications sent during the disconnect are lost. */
  readonly wakeAll: () => void
}

type Slot = { signalled: boolean; wake: (() => void) | undefined }

export function createChangeWaiterHub(limit: number = MAX_WAITERS_PER_OWNER): ChangeWaiterHub {
  const byTopic = new Map<string, Set<Slot>>()
  const counts = new Map<string, number>()

  const signal = (slot: Slot): void => {
    slot.signalled = true
    slot.wake?.()
  }

  return {
    enter({ owner, topic }) {
      const held = counts.get(owner) ?? 0
      if (held >= limit) throw new EngineError("too_many_waiters", 429, `at most ${String(limit)} waiting requests per key`)
      counts.set(owner, held + 1)
      const slot: Slot = { signalled: false, wake: undefined }
      const slots = byTopic.get(topic) ?? new Set<Slot>()
      byTopic.set(topic, slots)
      slots.add(slot)
      let left = false
      return {
        next: (timeoutMs, abort) => new Promise<void>((resolve) => {
          if (slot.signalled || abort?.aborted === true) {
            slot.signalled = false
            resolve()
            return
          }
          const finish = (): void => {
            clearTimeout(timer)
            abort?.removeEventListener("abort", finish)
            slot.wake = undefined
            slot.signalled = false
            resolve()
          }
          const timer = setTimeout(finish, timeoutMs)
          timer.unref?.()
          abort?.addEventListener("abort", finish, { once: true })
          slot.wake = finish
        }),
        leave() {
          if (left) return
          left = true
          slot.wake?.()
          slots.delete(slot)
          if (slots.size === 0) byTopic.delete(topic)
          const remaining = (counts.get(owner) ?? 1) - 1
          if (remaining === 0) counts.delete(owner)
          else counts.set(owner, remaining)
        },
      }
    },
    publish(topic) {
      for (const slot of byTopic.get(topic) ?? []) signal(slot)
    },
    wakeAll() {
      for (const slots of byTopic.values()) for (const slot of slots) signal(slot)
    },
  }
}
