import { afterEach, beforeEach, expect, test, vi } from "vitest"

import type { Db } from "../db/db.js"
import { openDb } from "../db/db.js"
import { captureLogs } from "../observability/logger.js"
import { claimNextJob, createWorkerId } from "./fencing.js"
import { startLeaseHeartbeat } from "./heartbeat.js"
import type { JobLease } from "./types.js"

// A heartbeat keeps the lease of a worker that is still working. One thrown error does not mean the lease is lost:
// stopping for good would let the lease expire and the job run again, and the error would surface from stop() after the
// job has committed.

const FAST_INTERVAL_MS = 5

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
  vi.restoreAllMocks()
})

async function claimSeeded(id: string): Promise<JobLease> {
  await db.query("INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, $2, $3, $4, 'parse')", [
    id,
    "tenant_local",
    `entry_${id}`,
    `version_${id}`,
  ])
  const lease = await claimNextJob(db, createWorkerId())
  if (lease === undefined) throw new TypeError("expected a claimed lease")
  return lease
}

/** Makes the first `failures` heartbeat transactions throw. */
function flakyDb(target: Db, failures: number): Db {
  let remaining = failures
  return new Proxy(target, {
    get(proxyTarget, property, receiver) {
      const value: unknown = Reflect.get(proxyTarget, property, receiver)
      if (typeof value !== "function") return value
      const method = value as (...args: unknown[]) => unknown
      if (property !== "transaction") return method.bind(proxyTarget)
      return (...args: unknown[]): unknown => {
        if (remaining > 0) {
          remaining -= 1
          return Promise.reject(new Error("database is locked"))
        }
        return method.apply(proxyTarget, args)
      }
    },
  })
}

async function leaseDeadline(jobId: string): Promise<number> {
  const result = await db.query<{ readonly deadline: string }>(
    "SELECT lease_expires_at::text AS deadline FROM jobs WHERE id = $1",
    [jobId],
  )
  return Date.parse(result.rows[0]?.deadline ?? "")
}

test("keeps renewing the lease after one transient failure", async () => {
  const lease = await claimSeeded("job_heartbeat_flaky")
  const before = await leaseDeadline(lease.id)
  const heartbeat = startLeaseHeartbeat(flakyDb(db, 1), lease, FAST_INTERVAL_MS)

  await new Promise((resolve) => setTimeout(resolve, FAST_INTERVAL_MS * 12))
  const terminal = await heartbeat.stop()

  expect(await leaseDeadline(lease.id)).toBeGreaterThan(before)
  expect(terminal).toBeUndefined()
})

test("repeated failures do not throw into a job that has finished", async () => {
  const lease = await claimSeeded("job_heartbeat_dead")
  const logged = captureLogs()
  const heartbeat = startLeaseHeartbeat(flakyDb(db, Number.MAX_SAFE_INTEGER), lease, FAST_INTERVAL_MS)

  await new Promise((resolve) => setTimeout(resolve, FAST_INTERVAL_MS * 12))
  const terminal = await heartbeat.stop()
  const complaints = logged.lines().length
  logged.restore()

  // stop() does not throw: it runs after the job has committed, and fencing covers a lost lease. The cause is still
  // logged once.
  expect(terminal).toBeUndefined()
  expect(complaints).toBe(1)
})

test("a lost lease is terminal and stops the heartbeat at once", async () => {
  const lease = await claimSeeded("job_heartbeat_lost")
  await db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [lease.id])
  const heartbeat = startLeaseHeartbeat(db, lease, FAST_INTERVAL_MS)

  await new Promise((resolve) => setTimeout(resolve, FAST_INTERVAL_MS * 6))

  expect(await heartbeat.stop()).toEqual({ kind: "lost" })
})

test("a recovered database renews the lease after repeated failures while the lease is still valid", async () => {
  const lease = await claimSeeded("job_heartbeat_blip")
  const before = await leaseDeadline(lease.id)
  const stopped: string[] = []
  const heartbeat = startLeaseHeartbeat(flakyDb(db, 5), lease, FAST_INTERVAL_MS, {
    leaseMs: 60_000,
    onStopped: (reason) => stopped.push(reason),
  })

  await new Promise((resolve) => setTimeout(resolve, 150))
  const terminal = await heartbeat.stop()

  expect(await leaseDeadline(lease.id)).toBeGreaterThan(before)
  expect(terminal).toBeUndefined()
  expect(stopped).toEqual([])
})

test("gives up only after a full lease period without a successful renewal and notifies the worker", async () => {
  const lease = await claimSeeded("job_heartbeat_expired")
  const stopped: string[] = []
  const heartbeat = startLeaseHeartbeat(flakyDb(db, Number.MAX_SAFE_INTEGER), lease, FAST_INTERVAL_MS, {
    leaseMs: 40,
    onStopped: (reason) => stopped.push(reason),
  })

  await new Promise((resolve) => setTimeout(resolve, 150))
  await heartbeat.stop()

  expect(stopped).toEqual(["gave_up"])
})

test("notifies the worker to abort the running stage on a cancel request", async () => {
  const lease = await claimSeeded("job_heartbeat_cancel")
  await db.query("UPDATE jobs SET cancel_requested_at = now() WHERE id = $1", [lease.id])
  const stopped: string[] = []
  const heartbeat = startLeaseHeartbeat(db, lease, FAST_INTERVAL_MS, { onStopped: (reason) => stopped.push(reason) })

  await new Promise((resolve) => setTimeout(resolve, FAST_INTERVAL_MS * 10))

  expect(await heartbeat.stop()).toEqual({ kind: "cancel_requested" })
  expect(stopped).toEqual(["cancel_requested"])
})
