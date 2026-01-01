/**
 * How the process exits (`server-runtime.ts` wires this to SIGINT, SIGTERM, uncaught exceptions and unhandled
 * rejections).
 *
 * - Signal: workers drain first. Running jobs get up to the drain window (`MIRABASE_WORKER_DRAIN_SECONDS`); unfinished
 *   ones are returned to the queue without consuming an attempt. Then the bounded close runs and the exit code is 0. A
 *   second signal stops waiting and returns running jobs at once.
 * - Crash (uncaught exception, unhandled rejection): the process state is unknown, so no drain window. Running jobs are
 *   returned at once, the same bounded close runs and the exit code is 1. A crash during a drain behaves the same.
 * - Crash deadline: returning jobs takes one database call per job, and a slow database or exhausted pool, often the
 *   cause of the crash, makes each call wait for a timeout. From the crash the process waits at most `crashDeadlineMs`
 *   and then exits with 1 wherever it is. Jobs not returned are reclaimed when their lease expires (one attempt
 *   consumed, nothing lost); open connections drop with the process and the database rolls back.
 */
export type ShutdownCause = "signal" | "crash"

/**
 * Maximum time after a crash for returning running jobs plus closing. The close itself has a 3 s budget
 * (`SHUTDOWN_BUDGET_MS` in `server-runtime.ts`).
 */
export const CRASH_EXIT_DEADLINE_MS = 5_000

export type ProcessShutdownSteps = {
  /**
   * Drains the workers; when `signal` aborts it stops waiting and returns running jobs. Omitted for a process without
   * workers.
   */
  readonly drain?: ((signal: AbortSignal) => Promise<unknown>) | undefined
  /** The bounded close: stops listeners and workers, flushes the last ledger batch and closes the pool. */
  readonly close: () => Promise<void>
  readonly exit: (code: number) => void
  readonly crashDeadlineMs?: number | undefined
}

export function createProcessShutdown(steps: ProcessShutdownSteps): (cause: ShutdownCause) => void {
  let shuttingDown = false
  let crashed = false
  let exited = false
  let crashDeadline: ReturnType<typeof setTimeout> | undefined
  const drainNow = new AbortController()
  // Exits only once: a drain or close that settles after the deadline does not exit again.
  const exit = (code: number): void => {
    if (exited) return
    exited = true
    clearTimeout(crashDeadline)
    steps.exit(code)
  }
  return (cause) => {
    if (cause === "crash") {
      crashed = true
      drainNow.abort()
      // Not unref'd: when everything else is stuck, this timer is what ends the process.
      crashDeadline ??= setTimeout(() => exit(1), steps.crashDeadlineMs ?? CRASH_EXIT_DEADLINE_MS)
    }
    if (shuttingDown) {
      drainNow.abort()
      return
    }
    shuttingDown = true
    void (async () => {
      if (steps.drain !== undefined) await steps.drain(drainNow.signal)
      await steps.close()
    })().then(
      () => exit(crashed ? 1 : 0),
      () => exit(1),
    )
  }
}
