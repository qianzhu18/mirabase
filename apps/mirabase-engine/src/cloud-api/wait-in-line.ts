/**
 * Queues briefly when all slots are taken and rejects only if none frees up.
 *
 * Rejecting at once costs more than it seems: the smallest `Retry-After` on a 429 is 1 second, while a slot usually
 * frees within tens of milliseconds (one write or one search). A queued request holds nothing (no connection, no lock);
 * it only starts later.
 *
 * - Bounded: waits at most `maxWaitMs`, with at most `maxWaiters` queued per key; beyond that it still rejects at once.
 *   Queueing covers the case where the previous request is about to finish and does not turn the concurrency limit into
 *   an unbounded queue. `maxWaitMs` of 0 disables queueing.
 * - First come, first served: a release wakes only the head of the queue, and a newcomer queues behind existing
 *   waiters.
 * - A caller that disconnects while queued leaves the queue and takes no slot.
 * - Load protection for a single process, with the same scope as the slots it guards; not a distributed queue.
 *
 * Whoever releases a slot must call `wakeHead`.
 */
type Waiter = { readonly wake: () => void }

export type WaitQueues = Map<string, Waiter[]>

export function createWaitQueues(): WaitQueues {
  return new Map()
}

export function waitingIn(queues: WaitQueues, key: string): number {
  return queues.get(key)?.length ?? 0
}

export function wakeHead(queues: WaitQueues, key: string): void {
  queues.get(key)?.[0]?.wake()
}

function leave(queues: WaitQueues, key: string, waiter: Waiter): void {
  const queue = queues.get(key)
  if (queue === undefined) return
  const remaining = queue.filter((item) => item !== waiter)
  if (remaining.length === 0) queues.delete(key)
  else queues.set(key, remaining)
}

export async function waitInLine<T>(options: {
  readonly queues: WaitQueues
  readonly key: string
  /** Whether a slot is free now. */
  readonly free: () => boolean
  /** Takes a slot; called only when `free()` is true. It may still reject for other reasons by throwing. */
  readonly take: () => T
  readonly maxWaitMs: number
  readonly maxWaiters: number
  /** The error thrown when the queue is full or the wait times out. */
  readonly busy: () => Error
  readonly signal?: AbortSignal
  /** The error thrown when the caller disconnects; defaults to `busy`. */
  readonly aborted?: () => Error
}): Promise<T> {
  const { queues, key, free, take } = options
  if (free() && waitingIn(queues, key) === 0) return take()
  if (options.maxWaitMs <= 0 || waitingIn(queues, key) >= options.maxWaiters) throw options.busy()
  const deadline = Date.now() + options.maxWaitMs
  let wake = (): void => undefined
  const waiter: Waiter = { wake: () => wake() }
  queues.set(key, [...(queues.get(key) ?? []), waiter])
  try {
    for (;;) {
      if (options.signal?.aborted === true) throw (options.aborted ?? options.busy)()
      // At the head of the queue with a free slot: take it. The slot may have freed while queueing.
      if (queues.get(key)?.[0] === waiter && free()) {
        leave(queues, key, waiter)
        try {
          return take()
        } finally {
          // A release wakes only one waiter. If slots remain after this take, or the take failed, wake the next one so
          // it does not sleep until its timeout.
          if (free()) wakeHead(queues, key)
        }
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw options.busy()
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, remaining)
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
    // The head left without taking a slot (disconnect or timeout), so the wake meant for it is lost. If a slot is free
    // now, wake the next waiter on its behalf; otherwise that waiter would sleep until its own timeout.
    const wasHead = queues.get(key)?.[0] === waiter
    leave(queues, key, waiter)
    if (wasHead && free()) wakeHead(queues, key)
  }
}
