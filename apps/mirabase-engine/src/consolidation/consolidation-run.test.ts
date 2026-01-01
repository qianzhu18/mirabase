import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import {
  ABANDONED_RUN_MESSAGE,
  ConsolidationRun,
  readConsolidationProgress,
  requestConsolidationCancel,
} from "./consolidation-run.js"
import { bindDbToScope } from "@mirabase/database"
import type { Db } from "@mirabase/database"
import { createEngine, type Engine } from "../engine.js"
import { openSharedSchema, type SharedSchema } from "../testing/concurrency.js"

// Run ledger of consolidation (migration 0034). This suite covers what only a real PostgreSQL can answer: concurrent
// starts under the partial unique index, lease expiry and takeover, fencing, and RLS isolation.
//
// Each engine comes from its own `createEngine` (its own connection) on a shared schema, like two replicas of one
// tenant in production (see `testing/concurrency.ts`).

const TENANT_A = "tenant_run_alpha"
const TENANT_B = "tenant_run_beta"

let schema: SharedSchema
let l0Dirs: string[]
let alphaOne: Engine
let alphaTwo: Engine
let beta: Engine
/** Cross-tenant handle for fixtures that read the whole table or insert rows for another tenant. */
let admin: Db

async function startEngine(tenant: string): Promise<Engine> {
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-crun-"))
  l0Dirs.push(l0Dir)
  const engine = await createEngine(
    { dataDir: schema.dataDir, l0Dir, env: {} },
    { embedder: createHashEmbedder(), tenant },
  )
  schema.track(engine.db)
  return engine
}

beforeEach(async () => {
  l0Dirs = []
  schema = await openSharedSchema()
  alphaOne = await startEngine(TENANT_A)
  alphaTwo = await startEngine(TENANT_A)
  beta = await startEngine(TENANT_B)
  admin = bindDbToScope(await schema.open(), { kind: "all", reason: "test-fixture" })
})

afterEach(async () => {
  await schema.dispose()
  for (const dir of l0Dirs) rmSync(dir, { recursive: true, force: true })
})

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what}`)
  return value
}

/** Moves a run's lease into the past to simulate a crashed replica. */
async function expireLease(runId: string): Promise<void> {
  await admin.query(
    "UPDATE consolidation_runs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1",
    [runId],
  )
}

test("one tenant runs one consolidation at a time: the database rejects the second start", async () => {
  const first = required(await ConsolidationRun.start(alphaOne), "first run")
  try {
    // Another replica, with its own connection and Engine, tries to start a run.
    const second = await ConsolidationRun.start(alphaTwo)

    // The partial unique index `consolidation_runs_active_uq` rejects it; one row exists.
    expect(second).toBeUndefined()
    const rows = await admin.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM consolidation_runs WHERE tenant = $1 AND status = 'running'",
      [TENANT_A],
    )
    expect(required(rows.rows[0], "running count").count).toBe(1)
  } finally {
    await first.finish("cancelled")
  }
})

test("two replicas starting at once: exactly one run starts and the other gets undefined, not a 23505", async () => {
  // Real concurrency: two Engines, two connections. The decision must be made by the partial unique index with `ON
  // CONFLICT … DO NOTHING`, and the loser must get a normal negative answer; a 23505 thrown to the route would surface
  // as a 500.
  const [left, right] = await Promise.all([
    ConsolidationRun.start(alphaOne),
    ConsolidationRun.start(alphaTwo),
  ])
  const winner = left ?? right
  try {
    expect([left, right].filter((run) => run !== undefined)).toHaveLength(1)
    const rows = await admin.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM consolidation_runs WHERE tenant = $1",
      [TENANT_A],
    )
    expect(required(rows.rows[0], "row count").count).toBe(1)
  } finally {
    await required(winner, "winning run").finish("cancelled")
  }
})

test("another tenant is not affected: two tenants each run their own", async () => {
  const alphaRun = required(await ConsolidationRun.start(alphaOne), "alpha run")
  const betaRun = required(await ConsolidationRun.start(beta), "beta run")
  try {
    expect(alphaRun.id).not.toBe(betaRun.id)
    // Neither sees the other: a run is scoped to its tenant.
    expect((await readConsolidationProgress(alphaOne)).running).toBe(true)
    expect((await readConsolidationProgress(beta)).running).toBe(true)
    // beta cannot cancel alpha's run: under RLS the UPDATE matches no row.
    await requestConsolidationCancel(beta)
    const alphaCancelled = await admin.query<{ readonly cancel_requested: boolean }>(
      "SELECT cancel_requested_at IS NOT NULL AS cancel_requested FROM consolidation_runs WHERE id = $1",
      [alphaRun.id],
    )
    expect(required(alphaCancelled.rows[0], "alpha row").cancel_requested).toBe(false)
  } finally {
    await alphaRun.finish("cancelled")
    await betaRun.finish("cancelled")
  }
})

test("crashed replica: an expired lease reads as not running, and the next trigger marks it failed and starts a new run", async () => {
  const abandoned = required(await ConsolidationRun.start(alphaOne), "abandoned run")
  await expireLease(abandoned.id)

  // The status stops reporting the run as running and says why.
  const stalled = await readConsolidationProgress(alphaTwo)
  expect(stalled.running).toBe(false)
  expect(stalled.lastError).toBe(ABANDONED_RUN_MESSAGE)
  // The read path does not write: a GET on a retrieval replica must not change database state.
  const stillRunning = await admin.query<{ readonly status: string }>(
    "SELECT status FROM consolidation_runs WHERE id = $1",
    [abandoned.id],
  )
  expect(required(stillRunning.rows[0], "abandoned row").status).toBe("running")

  // The next trigger is where the run heals. Without it the row stays `running` and every later POST /run returns
  // `already_running`.
  const revived = required(await ConsolidationRun.start(alphaTwo), "revived run")
  try {
    const reaped = await admin.query<{ readonly status: string; readonly last_error: string | null }>(
      "SELECT status, last_error FROM consolidation_runs WHERE id = $1",
      [abandoned.id],
    )
    expect(required(reaped.rows[0], "reaped row")).toEqual({
      status: "failed",
      last_error: ABANDONED_RUN_MESSAGE,
    })
    expect((await readConsolidationProgress(alphaOne)).running).toBe(true)
  } finally {
    await revived.finish("cancelled")
  }
})

test("fencing: after the lease is taken over the old handle cannot write and knows it must stop", async () => {
  const stale = required(await ConsolidationRun.start(alphaOne), "stale run")
  await expireLease(stale.id)
  const fresh = required(await ConsolidationRun.start(alphaTwo), "fresh run")
  try {
    stale.patch({ stage: "understanding", factCount: 999 })
    await stale.flush()

    // The fence holds: the new run's numbers are not overwritten by the old handle.
    const rows = await admin.query<{ readonly id: string; readonly fact_count: number; readonly stage: string }>(
      "SELECT id, fact_count, stage FROM consolidation_runs ORDER BY created_at, id",
    )
    const freshRow = required(rows.rows.find((row) => row.id === fresh.id), "fresh row")
    expect(freshRow.fact_count).toBe(0)
    expect(freshRow.stage).toBe("idle")

    // The old handle also learns it: `cancelled` becomes true and the run stops at the next checkpoint instead of
    // spending model calls on an untracked run.
    expect(stale.cancelled).toBe(true)

    // The final write is fenced too: it must not put the new run into a final state.
    await stale.finish("succeeded")
    const after = await admin.query<{ readonly status: string }>(
      "SELECT status FROM consolidation_runs WHERE id = $1",
      [fresh.id],
    )
    expect(required(after.rows[0], "fresh status").status).toBe("running")
  } finally {
    await fresh.finish("cancelled")
  }
})

test("fencing checks the lease token, not only the status: an old handle cannot write after the row is reclaimed in place", async () => {
  // In the previous case the taken-over row is already `failed`, so `status = 'running'` alone stops the write and the
  // `lease_token` condition is not exercised.
  //
  // This case reclaims the row in place: the same id is `running` again with a new token. Production does not do this
  // yet, but without the token condition two executors would then write progress to the same row without any error.
  const stale = required(await ConsolidationRun.start(alphaOne), "stale run")
  const otherToken = "11111111-2222-3333-4444-555555555555"
  await admin.query(
    `UPDATE consolidation_runs
        SET lease_token = $2,
            worker_id = $2,
            lease_expires_at = now() + interval '1 minute',
            heartbeat_at = now()
      WHERE id = $1`,
    [stale.id, otherToken],
  )

  stale.patch({ stage: "understanding", factCount: 999 })
  await stale.flush()

  const row = await admin.query<{ readonly fact_count: number; readonly stage: string }>(
    "SELECT fact_count, stage FROM consolidation_runs WHERE id = $1",
    [stale.id],
  )
  expect(required(row.rows[0], "run row")).toEqual({ fact_count: 0, stage: "idle" })
  expect(stale.cancelled).toBe(true)

  // The fixture cleans up itself: the holder of the new token is fictitious, so no handle can write the final state.
  await admin.query(
    `UPDATE consolidation_runs
        SET status = 'cancelled', lease_token = NULL, lease_expires_at = NULL, finished_at = now()
      WHERE id = $1`,
    [stale.id],
  )
})

test("cancel: not reported as success when nothing runs, recorded on the row and read by the executor when running, and idempotent", async () => {
  // Nothing is running: no success is reported.
  expect(await requestConsolidationCancel(alphaOne)).toEqual({ kind: "not_running" })

  const run = required(await ConsolidationRun.start(alphaOne), "run")
  try {
    // The cancel comes from another replica.
    const requested = await requestConsolidationCancel(alphaTwo)
    expect(requested).toEqual({ kind: "requested", runId: run.id })

    // The executor reads it on its next heartbeat; here a flush is triggered by hand.
    expect(run.cancelled).toBe(false)
    await run.flush()
    expect(run.cancelled).toBe(true)

    // A repeated cancel still succeeds: the run is running and the cancel is pending.
    expect(await requestConsolidationCancel(alphaTwo)).toEqual({ kind: "requested", runId: run.id })
  } finally {
    await run.finish("cancelled")
  }

  // After the run finishes the answer is negative again.
  expect(await requestConsolidationCancel(alphaOne)).toEqual({ kind: "not_running" })
})

test("a finished row releases the lease: the status reports the final counts of the latest run, not zeros", async () => {
  const run = required(await ConsolidationRun.start(alphaOne), "run")
  run.patch({ stage: "understanding", totalItems: 7, processedItems: 7, factCount: 3, organizedCount: 5 })
  await run.finish("succeeded")

  // Another replica reads the same final result.
  const progress = await readConsolidationProgress(alphaTwo)
  expect(progress).toEqual({
    running: false,
    stage: "understanding",
    totalItems: 7,
    processedItems: 7,
    organizedCount: 5,
    totalDays: 0,
    processedDays: 0,
    factCount: 3,
  })

  // The lease is released: the token is null, so a finished row no longer occupies `consolidation_runs_lease_token_uq`.
  const row = await admin.query<{ readonly lease_token: string | null; readonly finished: boolean }>(
    "SELECT lease_token, finished_at IS NOT NULL AS finished FROM consolidation_runs WHERE id = $1",
    [run.id],
  )
  expect(required(row.rows[0], "finished row")).toEqual({ lease_token: null, finished: true })
})
