import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { enqueueJob } from "../ingest.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { claimNextJob, commitFencedJob, createWorkerId, reclaimExpiredJobs } from "./fencing.js"

// Runs the queue's fencing (`FOR UPDATE SKIP LOCKED` plus lease tokens) under real concurrency, on PostgreSQL with
// several connections. PGlite serializes transactions, so workers never interleave there.
//
// A third connection takes `LOCK TABLE jobs IN EXCLUSIVE MODE`, both workers block on their write statement, and they
// race when the lock is released. The assertions do not depend on which worker wins.

const TENANT = "tenant-jobs-race"

let schema: SharedSchema
let dbA: Db
let dbB: Db
/** Holds the table lock that pins the two connections. Not bound to a tenant scope (see `openUnscoped`). */
let locker: Db
/**
 * Connection for seeding and cleanup. It must be separate from `locker`: a scoped connection wraps top-level statements
 * in an implicit transaction to send `SET LOCAL`, and that `COMMIT` would also commit the transaction `locker` holds
 * open, releasing `LOCK TABLE` early.
 */
let seeder: Db
let poller: Db

async function seedEntry(entryId: string): Promise<void> {
  await seeder.query(
    `INSERT INTO entries (id, tenant, input_hash, write_intent) VALUES ($1, $2, $3, 'append')`,
    [entryId, TENANT, "a".repeat(64)],
  )
}

async function raceOnJobs<A, B>(work: () => readonly [Promise<A>, Promise<B>]): Promise<readonly [A, B]> {
  const pids = [await backendPidOf(dbA), await backendPidOf(dbB)]
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.exec("LOCK TABLE jobs IN EXCLUSIVE MODE")
  const [first, second] = work()
  const tracked = [trackSettled(first), trackSettled(second)] as const
  await waitUntil("两条连接都停在 jobs 的写锁上", async () =>
    (await lockWaitingPids(poller, pids)).length === pids.length)
  await locker.exec("COMMIT")
  return Promise.all([tracked[0].promise, tracked[1].promise])
}

beforeEach(async () => {
  schema = await openSharedSchema()
  dbA = await schema.open()
  dbB = await schema.open()
  locker = await schema.openUnscoped()
  seeder = await schema.open()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
})

test("two workers race for a single job and only one gets the lease", async () => {
  await seedEntry("ent_one")
  await enqueueJob(seeder, { tenant: TENANT, entryId: "ent_one", versionId: "ver_one", stage: "parse" })

  const workerA = createWorkerId()
  const workerB = createWorkerId()
  const [leaseA, leaseB] = await raceOnJobs(() => [
    claimNextJob(dbA, workerA),
    claimNextJob(dbB, workerB),
  ])

  const leases = [leaseA, leaseB].filter((lease) => lease !== undefined)
  expect(leases).toHaveLength(1)
  expect(leases[0]?.tenant).toBe(TENANT)
  const runs = await poller.query<{ readonly count: number }>("SELECT count(*)::int AS count FROM job_runs")
  expect(runs.rows[0]?.count).toBe(1)
})

test("two workers race for two jobs and each gets one without waiting on the same row", async () => {
  await seedEntry("ent_two")
  for (const versionId of ["ver_a", "ver_b"]) {
    await enqueueJob(seeder, { tenant: TENANT, entryId: "ent_two", versionId, stage: "parse" })
  }

  const [leaseA, leaseB] = await raceOnJobs(() => [
    claimNextJob(dbA, createWorkerId()),
    claimNextJob(dbB, createWorkerId()),
  ])

  expect(leaseA?.id).toBeDefined()
  expect(leaseB?.id).toBeDefined()
  expect(leaseA?.id).not.toBe(leaseB?.id)
})

test("concurrent enqueues of the same (version, stage) store one job", async () => {
  // This is why the all-or-nothing index transaction need not prove exclusivity: `jobs_active_stage_uq` allows one
  // queued or running index job per version, so no second holder rewrites the chunks.
  await seedEntry("ent_dup")
  await raceOnJobs(() => [
    enqueueJob(dbA, { tenant: TENANT, entryId: "ent_dup", versionId: "ver_dup", stage: "index" }),
    enqueueJob(dbB, { tenant: TENANT, entryId: "ent_dup", versionId: "ver_dup", stage: "index" }),
  ])

  const jobs = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM jobs WHERE version_id = 'ver_dup' AND stage = 'index'",
  )
  expect(jobs.rows[0]?.count).toBe(1)
})

test("the original holder cannot commit after its expired lease is taken over", async () => {
  await seedEntry("ent_fence")
  await enqueueJob(seeder, { tenant: TENANT, entryId: "ent_fence", versionId: "ver_fence", stage: "index" })

  const stale = await claimNextJob(dbA, createWorkerId())
  if (stale === undefined) throw new Error("fixture: first claim should succeed")
  await seeder.query("UPDATE jobs SET lease_expires_at = now() - interval '1 hour' WHERE id = $1", [stale.id])
  await reclaimExpiredJobs(seeder)
  const fresh = await claimNextJob(dbB, createWorkerId())
  if (fresh === undefined) throw new Error("fixture: reclaimed job should be claimable again")

  const [staleResult, freshResult] = await raceOnJobs(() => [
    commitFencedJob(dbA, stale, () => Promise.resolve("stale")).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
    commitFencedJob(dbB, fresh, () => Promise.resolve("fresh")).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  ])

  expect(staleResult.ok).toBe(false)
  expect(freshResult.ok).toBe(true)
  const status = await poller.query<{ readonly status: string }>("SELECT status FROM jobs WHERE id = $1", [
    stale.id,
  ])
  expect(status.rows[0]?.status).toBe("done")
})
