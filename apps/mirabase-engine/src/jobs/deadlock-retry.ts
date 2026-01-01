/**
 * PostgreSQL `deadlock_detected`: the transaction was chosen as the victim and wrote nothing, so it can be rerun whole.
 */
const DEADLOCK_DETECTED = "40P01"
const DEFAULT_ATTEMPTS = 4

function isDeadlock(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === DEADLOCK_DETECTED
}

/**
 * Reruns a transaction that hit a deadlock, after a jittered pause, at most `attempts` times.
 *
 * Wrap only transactions that leave nothing behind after rollback, such as `commitFencedJob`, which rechecks the lease
 * inside the transaction. Lock ordering comes first where it is possible (see `stage-relate.ts`); this covers the
 * orders that cannot be fixed and keeps the job from spending an attempt.
 */
export async function retryOnDeadlock<T>(work: () => Promise<T>, attempts = DEFAULT_ATTEMPTS): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work()
    } catch (error) {
      if (!isDeadlock(error) || attempt >= attempts) throw error
      const pause = 20 * attempt + Math.floor(Math.random() * 80 * attempt)
      await new Promise((resolve) => setTimeout(resolve, pause))
    }
  }
}
