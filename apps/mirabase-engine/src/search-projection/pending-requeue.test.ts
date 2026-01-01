import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { bindDbToScope } from "@mirabase/database"
import type { Db } from "@mirabase/database"
import { afterEach, beforeEach, expect, test } from "vitest"

import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { createEntry } from "../entries/entry-create.js"
import { processUntilIdle } from "../ingest.js"
import { claimNextJob, createWorkerId, failLeasedJob, MAX_JOB_ATTEMPTS } from "../jobs/fencing.js"
import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { FakeSearchIndex } from "../testing/fake-search-index.js"
import {
  PROJECTION_PENDING_REQUEUE_SECONDS_ENV,
  requeueStuckProjectionWork,
  resolveProjectionPendingRequeueConfig,
} from "./pending-requeue.js"
import { scheduleRepairJob } from "./service.js"

// An intent that is pending with no job, or dead, means an entry missing from dense retrieval with no error anywhere.
// Full reconciliation repairs it, but only every six hours. The short-interval sweep gives such intents a new job after
// minutes, in every tenant, and leaves intents alone whose job is alive.

const TENANT_A = "tenant_alpha"
const TENANT_B = "tenant_beta"
const CONFIG = { pendingAfterSeconds: 300, deadAfterSeconds: 1_800 } as const

let engine: Engine
let admin: Db
let root: string
let searchIndex: FakeSearchIndex

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-projection-requeue-"))
  searchIndex = new FakeSearchIndex()
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: { MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none" } },
    { searchIndex, tenant: "tenant_process" },
  )
  admin = bindDbToScope(engine.db, { kind: "all", reason: "pending-requeue-test" })
  resetMetrics()
})

afterEach(async () => {
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
  resetMetrics()
})

async function publish(tenant: string, content: string): Promise<string> {
  const receipt = await createEntry(
    withEngineTenant(engine, tenant),
    { input: { kind: "content", content }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine)
  return receipt.entry_id
}

async function outbox(entryId: string): Promise<{ readonly status: string; readonly work_id: string }> {
  const row = (await admin.query<{ readonly status: string; readonly work_id: string }>(
    "SELECT status, work_id FROM search_projection_outbox WHERE entry_id = $1", [entryId],
  )).rows[0]
  if (row === undefined) throw new TypeError("fixture expected an outbox row")
  return row
}

async function liveProjectionJobs(entryId: string): Promise<number> {
  return (await admin.query(
    "SELECT id FROM jobs WHERE entry_id = $1 AND stage = 'projection' AND status IN ('queued', 'running')", [entryId],
  )).rows.length
}

/** The state the sweep exists for: the intent says pending and no job will ever pick it up. */
async function strand(tenant: string, entryId: string, ageSeconds: number): Promise<void> {
  await scheduleRepairJob(withEngineTenant(engine, tenant), { entryId, observedProjectionVersion: 0 })
  await admin.query("DELETE FROM jobs WHERE entry_id = $1 AND stage = 'projection' AND status = 'queued'", [entryId])
  await age(entryId, ageSeconds)
}

async function age(entryId: string, seconds: number): Promise<void> {
  await admin.query(
    "UPDATE search_projection_outbox SET updated_at = now() - make_interval(secs => $2) WHERE entry_id = $1",
    [entryId, seconds],
  )
}

test("a pending intent without a job gets one after the threshold, in every tenant", async () => {
  const a = await publish(TENANT_A, "alpha tenant note about projection requeue")
  const b = await publish(TENANT_B, "beta tenant note about projection requeue")
  await strand(TENANT_A, a, 600)
  await strand(TENANT_B, b, 600)
  // The process tenant is neither of them: the scan must not depend on it.
  expect(await requeueStuckProjectionWork(engine, CONFIG)).toEqual({ pending: 2, dead: 0 })
  expect(await liveProjectionJobs(a)).toBe(1)
  expect(await liveProjectionJobs(b)).toBe(1)
  // The jobs carry their own tenant.
  const tenants = await admin.query<{ readonly entry_id: string; readonly tenant: string }>(
    "SELECT entry_id, tenant FROM jobs WHERE stage = 'projection' AND status = 'queued' ORDER BY tenant",
  )
  expect(tenants.rows).toEqual([{ entry_id: a, tenant: TENANT_A }, { entry_id: b, tenant: TENANT_B }])

  await processUntilIdle(engine)
  expect((await outbox(a)).status).toBe("applied")
  expect((await outbox(b)).status).toBe("applied")
  expect(await requeueStuckProjectionWork(engine, CONFIG)).toEqual({ pending: 0, dead: 0 })
  expect(renderPrometheus()).toContain('mirabase_projection_outbox_requeued_total{reason="pending"} 2')
})

test("an intent that is young, or whose job is alive, is left alone however old it is", async () => {
  const young = await publish(TENANT_A, "a young stranded intent")
  await strand(TENANT_A, young, 120)
  const working = await publish(TENANT_A, "an old intent whose job is still queued")
  await scheduleRepairJob(withEngineTenant(engine, TENANT_A), { entryId: working, observedProjectionVersion: 0 })
  await age(working, 86_400)
  expect(await requeueStuckProjectionWork(engine, CONFIG)).toEqual({ pending: 0, dead: 0 })
  expect(await liveProjectionJobs(young)).toBe(0)
  expect(await liveProjectionJobs(working)).toBe(1)
})

test("a second sweep right after the first does not enqueue again", async () => {
  const entryId = await publish(TENANT_A, "an intent swept twice")
  await strand(TENANT_A, entryId, 600)
  // Two replicas whose timers fire together.
  const receipts = await Promise.all([requeueStuckProjectionWork(engine, CONFIG), requeueStuckProjectionWork(engine, CONFIG)])
  expect(receipts.reduce((sum, receipt) => sum + receipt.pending, 0)).toBeGreaterThanOrEqual(1)
  expect(await liveProjectionJobs(entryId)).toBe(1)
  expect(await requeueStuckProjectionWork(engine, CONFIG)).toEqual({ pending: 0, dead: 0 })
})

test("a dead intent is revived, but only after the longer wait", async () => {
  const entryId = await publish(TENANT_A, "an intent whose job used up its attempts")
  await scheduleRepairJob(withEngineTenant(engine, TENANT_A), { entryId, observedProjectionVersion: 0 })
  for (let attempt = 0; attempt < MAX_JOB_ATTEMPTS; attempt += 1) {
    const lease = await claimNextJob(admin, createWorkerId())
    if (lease === undefined) throw new TypeError("fixture expected a claimable projection job")
    await failLeasedJob(admin, lease, new Error("index refused the request"))
    await admin.query("UPDATE jobs SET run_after = now() WHERE id = $1", [lease.id])
  }
  expect((await outbox(entryId)).status).toBe("dead")

  await age(entryId, 600)
  expect(await requeueStuckProjectionWork(engine, CONFIG)).toEqual({ pending: 0, dead: 0 })
  await age(entryId, 3_600)
  expect(await requeueStuckProjectionWork(engine, CONFIG)).toEqual({ pending: 0, dead: 1 })
  expect((await outbox(entryId)).status).toBe("pending")
  await processUntilIdle(engine)
  expect((await outbox(entryId)).status).toBe("applied")
})

test("the batch is bounded and the remainder is picked up by the next sweep", async () => {
  const ids = [
    await publish(TENANT_A, "bounded batch one"),
    await publish(TENANT_A, "bounded batch two"),
    await publish(TENANT_B, "bounded batch three"),
  ]
  await strand(TENANT_A, ids[0] ?? "", 900)
  await strand(TENANT_A, ids[1] ?? "", 800)
  await strand(TENANT_B, ids[2] ?? "", 700)
  expect(await requeueStuckProjectionWork(engine, CONFIG, { limit: 2 })).toEqual({ pending: 2, dead: 0 })
  // Oldest first.
  expect(await liveProjectionJobs(ids[2] ?? "")).toBe(0)
  expect(await requeueStuckProjectionWork(engine, CONFIG, { limit: 2 })).toEqual({ pending: 1, dead: 0 })
})

test("the threshold is configurable, 0 disables the sweep and anything else invalid stops the start", () => {
  expect(resolveProjectionPendingRequeueConfig({})).toEqual({ pendingAfterSeconds: 300, deadAfterSeconds: 1_800 })
  expect(resolveProjectionPendingRequeueConfig({ [PROJECTION_PENDING_REQUEUE_SECONDS_ENV]: "120" }))
    .toEqual({ pendingAfterSeconds: 120, deadAfterSeconds: 720 })
  expect(resolveProjectionPendingRequeueConfig({ [PROJECTION_PENDING_REQUEUE_SECONDS_ENV]: "0" })).toBeUndefined()
  for (const invalid of ["30", "1.5", "soon", "-1", "100000"]) {
    expect(() => resolveProjectionPendingRequeueConfig({ [PROJECTION_PENDING_REQUEUE_SECONDS_ENV]: invalid }))
      .toThrow(/MIRABASE_PROJECTION_PENDING_REQUEUE_SECONDS/u)
  }
})
