import type { Db } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"
import { enqueueJob } from "../ingest.js"
import { recordProjectionUpsert } from "../search-projection/outbox.js"
import {
  backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema,
} from "../testing/concurrency.js"
import { blockLeasedJob, claimNextJob, createWorkerId, reclaimExpiredJobs } from "./fencing.js"
import type { JobLease } from "./types.js"
import { renderPrometheus, resetMetrics } from "../observability/metrics.js"

let schema: SharedSchema
let seeder: Db
let worker: Db
let holder: Db
let poller: Db
beforeEach(async () => {
  schema = await openSharedSchema()
  seeder = await schema.open()
  worker = await schema.open()
  holder = await schema.openUnscoped()
  poller = await schema.open()
})
afterEach(async () => { await schema?.dispose() })

async function editingLease(entryId: string, stage: "parse" | "cleanup" | "purge" | "projection" = "parse"): Promise<JobLease> {
  await seeder.query("INSERT INTO entries (id, tenant, input_hash, write_intent) VALUES ($1, 'edit-race', $2, 'append')",
    [entryId, "a".repeat(64)])
  await seeder.query(`INSERT INTO versions (id, entry_id, status, parent_version_ids)
    VALUES ($1, $3, 'published', '{}'), ($2, $3, 'processing', ARRAY[$1]::text[])`,
  [`${entryId}-current`, `${entryId}-edit`, entryId])
  await seeder.query("UPDATE entries SET current_version_id = $2, latest_version_id = $3 WHERE id = $1",
    [entryId, `${entryId}-current`, `${entryId}-edit`])
  // A published current version needs chunks to fall back to. A fixture with only the version pointer looks like an
  // entry not yet rebuilt after cleanup.
  await seeder.query("INSERT INTO documents (id, version_id, content) VALUES ($1, $2, '已发布正文')",
    [`${entryId}-document`, `${entryId}-current`])
  await seeder.query(`INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text)
    VALUES ($1, $2, $3, $4, 0, '已发布正文')`,
  [`${entryId}-chunk`, entryId, `${entryId}-current`, `${entryId}-document`])
  const versionId = stage === "projection"
    ? (await seeder.transaction((tx) => recordProjectionUpsert(tx, {
      tenant: "edit-race", entryId, sourceVersionId: `${entryId}-current`,
    }))).workId : `${entryId}-edit`
  await enqueueJob(seeder, { tenant: "edit-race", entryId, versionId, stage })
  const lease = await claimNextJob(worker, createWorkerId())
  if (lease === undefined) throw new Error("missing fixture lease")
  expect(lease.entryId).toBe(entryId)
  return lease
}

test.each(["parse", "cleanup", "purge", "projection"] as const)("the reclaimer skips a busy resource (%s) without waiting on a reversed lock order", async (busyStage) => {
  resetMetrics()
  const first = await editingLease("entry-a")
  const busy = await editingLease("entry-b", busyStage)
  const busyAttempts = busyStage === "parse" ? 1 : 2
  await seeder.query(`UPDATE jobs SET attempts = CASE WHEN id = $1 THEN 1 ELSE $2 END,
    lease_expires_at = now() - CASE WHEN id = $1 THEN interval '2 seconds' ELSE interval '1 second' END`, [first.id, busyAttempts])
  const pid = await backendPidOf(worker)
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query(busyStage === "projection"
    ? "SELECT entry_id FROM search_projection_outbox WHERE entry_id = $1 FOR UPDATE"
    : "SELECT id FROM entries WHERE id = $1 FOR UPDATE", [busy.entryId])
  const reclaiming = trackSettled(reclaimExpiredJobs(worker))
  try {
    await waitUntil("回收完成或错误地等待忙条目锁", async () =>
      reclaiming.settled() || (await lockWaitingPids(poller, [pid])).includes(pid))
    expect(reclaiming.settled()).toBe(true)
    expect(await reclaiming.promise).toEqual({ abandoned: 1, failed: 1, requeued: 0, cancelled: 0 })
    expect(renderPrometheus()).toContain(`mirabase_job_lease_reclaim_skipped_total{resource="${busyStage === "projection" ? "projection" : "entry"}"} 1`)
    expect((await seeder.query("SELECT status, attempts FROM jobs WHERE id = $1", [busy.id])).rows)
      .toEqual([{ status: "running", attempts: busyAttempts }])
  } finally {
    await holder.exec("ROLLBACK")
    await Promise.allSettled([reclaiming.promise])
  }
  expect(await reclaimExpiredJobs(worker)).toEqual({ abandoned: 1, failed: 1, requeued: 0, cancelled: 0 })
  expect((await seeder.query("SELECT status FROM versions WHERE id = $1", [first.versionId])).rows)
    .toEqual([{ status: "discarded" }])
  expect((await seeder.query("SELECT status FROM jobs WHERE id = $1", [busy.id])).rows)
    .toEqual([{ status: "failed" }])
})

test("reclaim completes while a foreign key holds KEY SHARE on the entry", async () => {
  const lease = await editingLease("entry-key-share")
  await seeder.query("UPDATE jobs SET attempts = 1, lease_expires_at = now() - interval '1 second' WHERE id = $1", [lease.id])
  const pid = await backendPidOf(worker)
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR KEY SHARE", [lease.entryId])
  const reclaiming = trackSettled(reclaimExpiredJobs(worker))
  try {
    await waitUntil("回收完成或错误地等待 KEY SHARE", async () =>
      reclaiming.settled() || (await lockWaitingPids(poller, [pid])).includes(pid))
    expect(reclaiming.settled()).toBe(true)
    expect(await reclaiming.promise).toMatchObject({ failed: 1, abandoned: 1 })
    expect((await seeder.query("SELECT latest_version_id FROM entries WHERE id = $1", [lease.entryId])).rows)
      .toEqual([{ latest_version_id: `${lease.entryId}-current` }])
  } finally {
    await holder.exec("ROLLBACK")
    await Promise.allSettled([reclaiming.promise])
  }
})

test("reclaims the expired queue in batches of 100 and continues with the next batch", async () => {
  await seeder.query(`INSERT INTO entries (id, tenant, input_hash, write_intent)
    SELECT 'batch-' || n, 'edit-race', repeat('a', 64), 'append' FROM generate_series(1, 101) n`)
  await seeder.query(`INSERT INTO versions (id, entry_id, status)
    SELECT 'version-' || n, 'batch-' || n, 'processing' FROM generate_series(1, 101) n`)
  await seeder.query(`INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, attempts, lease_token, lease_expires_at)
    SELECT 'job-' || n, 'edit-race', 'batch-' || n, 'version-' || n, 'parse', 'running', 2,
      gen_random_uuid()::text, now() - interval '1 second' FROM generate_series(1, 101) n`)
  expect(await reclaimExpiredJobs(worker)).toEqual({ abandoned: 100, failed: 100, requeued: 0, cancelled: 0 })
  expect((await seeder.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'running'")).rows).toEqual([{ n: 1 }])
  expect(await reclaimExpiredJobs(worker)).toEqual({ abandoned: 1, failed: 1, requeued: 0, cancelled: 0 })
})

test.each(["parse", "cleanup", "purge", "projection"] as const)("the 101st job is reclaimed in the same round when the first 100 %s resource locks are busy", async (stage) => {
  resetMetrics()
  await seeder.query(`INSERT INTO entries (id, tenant, input_hash, write_intent)
    SELECT 'busy-batch-' || n, 'edit-race', repeat('a', 64), 'append' FROM generate_series(1, 101) n`)
  await seeder.query(`INSERT INTO versions (id, entry_id, status)
    SELECT 'busy-version-' || n, 'busy-batch-' || n, 'processing' FROM generate_series(1, 101) n`)
  if (stage === "projection") {
    await seeder.query(`INSERT INTO search_projection_outbox
      (entry_id, tenant, work_id, source_version_id, projection_version, action)
      SELECT 'busy-batch-' || n, 'edit-race', 'busy-work-' || n, 'busy-version-' || n, 1, 'upsert'
        FROM generate_series(1, 100) n`)
  }
  await seeder.query(`INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, attempts, lease_token, lease_expires_at)
    SELECT 'busy-job-' || n, 'edit-race', 'busy-batch-' || n,
      CASE WHEN $1 = 'projection' AND n <= 100 THEN 'busy-work-' || n ELSE 'busy-version-' || n END,
      CASE WHEN n <= 100 THEN $1 ELSE 'parse' END, 'running', 2, gen_random_uuid()::text,
      now() - CASE WHEN n <= 100 THEN interval '2 seconds' ELSE interval '1 second' END
      FROM generate_series(1, 101) n`, [stage])
  const pid = await backendPidOf(worker)
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query(stage === "projection"
    ? "SELECT entry_id FROM search_projection_outbox FOR UPDATE"
    : "SELECT id FROM entries WHERE id <> 'busy-batch-101' FOR UPDATE")
  const reclaiming = trackSettled(reclaimExpiredJobs(worker))
  try {
    await waitUntil("跳过满批忙资源后完成回收", async () =>
      reclaiming.settled() || (await lockWaitingPids(poller, [pid])).includes(pid))
    expect(reclaiming.settled()).toBe(true)
    expect(await reclaiming.promise).toEqual({ abandoned: 1, failed: 1, requeued: 0, cancelled: 0 })
    expect((await seeder.query("SELECT status, attempts FROM jobs WHERE id = 'busy-job-101'")).rows)
      .toEqual([{ status: "failed", attempts: 3 }])
    expect((await seeder.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'running' AND attempts = 2")).rows)
      .toEqual([{ n: 100 }])
    expect(renderPrometheus()).toContain(`mirabase_job_lease_reclaim_skipped_total{resource="${stage === "projection" ? "projection" : "entry"}"} 100\n`)
  } finally {
    await holder.exec("ROLLBACK")
    await Promise.allSettled([reclaiming.promise])
  }
  expect(await reclaimExpiredJobs(worker)).toEqual({ abandoned: 100, failed: 100, requeued: 0, cancelled: 0 })
})

test("a missing-capability finalization that expires while waiting for the entry lock changes neither the version nor latest", async () => {
  const lease = await editingLease("entry-lease")
  const pid = await backendPidOf(worker)
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [lease.entryId])
  await seeder.query("UPDATE jobs SET lease_expires_at = clock_timestamp() + interval '2 seconds' WHERE id = $1", [lease.id])
  const blocking = trackSettled(blockLeasedJob(worker, lease, "ocr"))
  try {
    await waitUntil("终结已在条目锁上等待", async () => (await lockWaitingPids(poller, [pid])).includes(pid))
    await waitUntil("租约在锁等待期间过期", async () => {
      const result = await poller.query<{ expired: boolean }>(
        "SELECT lease_expires_at <= clock_timestamp() AS expired FROM jobs WHERE id = $1", [lease.id])
      return result.rows[0]?.expired === true
    })
  } finally {
    await holder.exec("ROLLBACK")
  }
  expect(await blocking.promise).toBe(false)
  expect((await seeder.query("SELECT status FROM versions WHERE id = $1", [lease.versionId])).rows)
    .toEqual([{ status: "processing" }])
  expect((await seeder.query("SELECT latest_version_id FROM entries WHERE id = $1", [lease.entryId])).rows)
    .toEqual([{ latest_version_id: lease.versionId }])
})
