export type ClaimLanesInput<T> = {
  /** Number of lanes. Values below 1 count as 1. */
  readonly concurrency: number
  /** Maximum number of claims in this round. Default: claim until nothing is left. */
  readonly budget?: number
  readonly signal?: AbortSignal
  readonly claim: () => Promise<T | undefined>
  readonly run: (item: T) => Promise<void>
  /** How long an idle lane waits before claiming again while another lane is busy. Default: 2 seconds. */
  readonly idlePollMs?: number
}

const IDLE_POLL_MS = 2_000

/**
 * Runs several lanes that each loop over claim, work, claim. A slow job occupies only its own lane.
 *
 * A round ends when every lane is idle and nothing is claimable. While one lane is busy, idle lanes stay and claim
 * again after a pause; otherwise work arriving during a long job would wait for it to end.
 *
 * A budget slot is taken before claiming, so lanes that see one slot left cannot exceed `budget`. After a lane throws,
 * the others finish their current job and stop, then the error is rethrown: the caller treats the settled promise as
 * the end of the round, so no lane may still be running.
 *
 * Returns the number of claims.
 */
export async function runClaimLanes<T>(input: ClaimLanesInput<T>): Promise<number> {
  const budget = input.budget ?? Number.POSITIVE_INFINITY
  const idlePollMs = input.idlePollMs ?? IDLE_POLL_MS
  let reserved = 0
  let claimed = 0
  let active = 0
  let failed = false
  const waiters = new Set<() => void>()
  const wake = (): void => {
    for (const waiter of [...waiters]) waiter()
  }
  const idle = (): Promise<void> =>
    new Promise((resolve) => {
      if (input.signal?.aborted === true) {
        resolve()
        return
      }
      const done = (): void => {
        clearTimeout(timer)
        waiters.delete(done)
        input.signal?.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, idlePollMs)
      waiters.add(done)
      input.signal?.addEventListener("abort", done, { once: true })
    })
  const lane = async (): Promise<void> => {
    while (!failed && input.signal?.aborted !== true && reserved < budget) {
      reserved += 1
      active += 1
      let item: T | undefined
      try {
        item = await input.claim()
        if (item !== undefined) {
          claimed += 1
          await input.run(item)
        }
      } catch (error) {
        failed = true
        throw error
      } finally {
        active -= 1
        if (item === undefined) reserved -= 1
      }
      if (item !== undefined) continue
      if (active === 0) return
      await idle()
      // Woken after every other lane has stopped: the round is over.
      if (active === 0) return
    }
  }
  // Wake idle lanes only when a lane exits. Waking after every finished job would make three or more lanes wake each
  // other for empty claims and the round would never end.
  const exiting = async (): Promise<void> => {
    try {
      await lane()
    } finally {
      wake()
    }
  }
  const lanes = await Promise.allSettled(Array.from({ length: Math.max(1, Math.floor(input.concurrency)) }, exiting))
  const rejected = lanes.find((settled): settled is PromiseRejectedResult => settled.status === "rejected")
  if (rejected !== undefined) throw rejected.reason
  return claimed
}
