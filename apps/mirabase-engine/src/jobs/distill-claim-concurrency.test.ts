import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { claimNextJob, createWorkerId } from "./fencing.js"

// The global distill concurrency limit must hold when two claims run at the same instant under READ COMMITTED. The
// interleaving is built as in `claim-concurrency.test.ts`.

const TENANT = "tenant-distill-race"

let schema: SharedSchema
let dbA: Db
let dbB: Db
let locker: Db
let seeder: Db
let poller: Db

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

async function seedDistillJob(suffix: string): Promise<void> {
  await seeder.query(
    `INSERT INTO entries (id, tenant, input_hash, write_intent) VALUES ($1, $2, $3, 'append')`,
    [`ent_${suffix}`, TENANT, suffix.padEnd(64, "a")],
  )
  await seeder.query(
    "INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, $2, $3, $4, 'distill')",
    [`job_${suffix}`, TENANT, `ent_${suffix}`, `ver_${suffix}`],
  )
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

test("with a limit of 1, two workers claiming two distill jobs start only one", async () => {
  await seedDistillJob("one")
  await seedDistillJob("two")

  const [leaseA, leaseB] = await raceOnJobs(() => [
    claimNextJob(dbA, createWorkerId(), { distillConcurrency: 1 }),
    claimNextJob(dbB, createWorkerId(), { distillConcurrency: 1 }),
  ])

  expect([leaseA, leaseB].filter((lease) => lease !== undefined)).toHaveLength(1)
  const running = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM jobs WHERE stage = 'distill' AND status = 'running'",
  )
  expect(running.rows[0]?.count).toBe(1)
  const queued = await poller.query<{ readonly status: string; readonly claim_sequence: number; readonly attempts: number }>(
    "SELECT status, claim_sequence, attempts FROM jobs WHERE stage = 'distill' AND status = 'queued'",
  )
  expect(queued.rows).toEqual([{ status: "queued", claim_sequence: 0, attempts: 0 }])
})

test("a claim that finds the distill slots full takes another stage", async () => {
  await seedDistillJob("three")
  await seedDistillJob("four")
  await seeder.query(
    "INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ('job_relate', $1, 'ent_three', 'ver_relate', 'relate')",
    [TENANT],
  )
  // The relate job sorts after both distill jobs: equal `fair_rank` falls back to `created_at`.
  await seeder.query("UPDATE jobs SET created_at = now() + interval '1 hour' WHERE id = 'job_relate'")

  const [leaseA, leaseB] = await raceOnJobs(() => [
    claimNextJob(dbA, createWorkerId(), { distillConcurrency: 1 }),
    claimNextJob(dbB, createWorkerId(), { distillConcurrency: 1 }),
  ])

  expect([leaseA?.stage, leaseB?.stage].sort()).toEqual(["distill", "relate"])
})
