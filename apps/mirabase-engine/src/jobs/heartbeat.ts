import type { Db } from "../db/db.js"
import { log } from "../observability/logger.js"
import { HEARTBEAT_INTERVAL_MS, heartbeatLease, LEASE_DURATION_SECONDS, type HeartbeatResult } from "./fencing.js"
import type { JobLease } from "./types.js"

export type LeaseHeartbeat = {
  stop(): Promise<HeartbeatResult | undefined>
}

// One thrown heartbeat does not mean the lease is lost; lock contention or a connection blip is enough. Stopping for
// good would let the lease expire and the job be reclaimed: fencing keeps that correct, but all outbound work (fetch,
// OCR, embedding) runs again.
//
// Retry as long as the lease is not certainly expired. The heartbeat gives up only when more than a lease period has
// passed since the last successful renewal. Retries start at one second and double, capped at the normal heartbeat
// interval.
const HEARTBEAT_RETRY_DELAY_MS = 1_000

export type LeaseHeartbeatOptions = {
  /** Lease duration. Defaults to the value written at claim time (`LEASE_DURATION_SECONDS`). */
  readonly leaseMs?: number
  /**
   * Called when the heartbeat stops: a cancel request, a lost lease, or a lease that certainly expired without renewal.
   * The worker uses it to abort the running stage, which may otherwise run for hours.
   */
  readonly onStopped?: (reason: HeartbeatResult["kind"] | "gave_up") => void
}

export function startLeaseHeartbeat(
  db: Db,
  lease: JobLease,
  intervalMs = HEARTBEAT_INTERVAL_MS,
  options: LeaseHeartbeatOptions = {},
): LeaseHeartbeat {
  let active = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let terminal: HeartbeatResult | undefined
  let failure: unknown
  let wake = Promise.withResolvers<void>()
  const leaseMs = options.leaseMs ?? LEASE_DURATION_SECONDS * 1000
  // A retry is never slower than the normal heartbeat interval, which tests may set below one second.
  const retryDelayMs = (failures: number): number =>
    Math.min(HEARTBEAT_RETRY_DELAY_MS * 2 ** Math.max(0, failures - 1), intervalMs)

  const loop = async (): Promise<void> => {
    let failures = 0
    let extendedAt = Date.now()
    while (active) {
      timer = setTimeout(wake.resolve, failures === 0 ? intervalMs : retryDelayMs(failures))
      await wake.promise
      if (!active) break
      try {
        const result = await heartbeatLease(db, lease)
        if (result.kind !== "extended") {
          terminal = result
          active = false
          options.onStopped?.(result.kind)
          break
        }
        // A successful renewal clears earlier failures: they had no consequence and must not be reported by stop().
        failures = 0
        failure = undefined
        extendedAt = Date.now()
      } catch (error) {
        failure = error
        failures += 1
        if (Date.now() - extendedAt >= leaseMs) {
          active = false
          options.onStopped?.("gave_up")
          break
        }
      }
      wake = Promise.withResolvers<void>()
    }
  }
  const done = loop().catch((error: unknown) => {
    failure = error
    active = false
  })

  return {
    async stop() {
      active = false
      if (timer !== undefined) clearTimeout(timer)
      wake.resolve()
      await done
      // Do not throw from stop(). It runs after the job has committed or reached a terminal state, so the worker loop
      // would log an unrelated error, and fencing already covers the expired lease. The cause is still logged.
      if (failure !== undefined) {
        log.error("job.heartbeat_gave_up", { job_id: lease.id, stage: lease.stage }, failure)
      }
      return terminal
    },
  }
}
