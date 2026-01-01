import type { JobLease } from "./types.js"

/**
 * Jobs running in this process. `runClaimedJob` in `ingest/worker.ts` registers a job when claimed and removes it when
 * done. A worker pool draining on SIGTERM uses it to find jobs still running at the deadline, hand their leases back to
 * the queue (`releaseLeasedJob` in `transitions.ts`) and abort their signals. Jobs are looked up by worker id: one
 * process may hold several pools, and a drain touches only its own lanes.
 */
type InFlight = { readonly lease: JobLease; readonly abort: AbortController }

const running = new Map<string, InFlight>()

export function registerInFlight(lease: JobLease, abort: AbortController): () => void {
  running.set(lease.leaseToken, { lease, abort })
  return () => {
    running.delete(lease.leaseToken)
  }
}

export function inFlightFor(workerIds: ReadonlySet<string>): readonly InFlight[] {
  return [...running.values()].filter((entry) => workerIds.has(entry.lease.workerId))
}
