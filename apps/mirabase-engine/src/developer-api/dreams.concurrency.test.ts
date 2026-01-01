import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { suppressionScopeLockKey } from "../consolidation/fact-suppressions.js"
import { runDream } from "../dreaming/runner.js"
import { claimDreamRun } from "../dreaming/runs-store.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  breakQuote, dreamingFixtureOptions, factIdOf, memoriesOf, ok, openDreamWorld, runDreams, send, startDream, undo,
  writeAndDistill, TREE_SPACE, TREE_TENANT, type Dream, type DreamWorld,
} from "./dreams-test-support.js"

// Dreaming interleaved with other writes. Two engines on the same data: `api` handles requests and `worker` executes
// runs. Interleavings are fixed by a third, lock-holding connection, and polling `pg_stat_activity` confirms the other
// side is really waiting on the lock. No sleeps.

const ALPHA = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const BETA = "下周一要核对恢复手册的第三步"

let schema: SharedSchema
let api: ApiKeyFixture
let worker: ApiKeyFixture
let world: DreamWorld
let holder: Db
let poller: Db
let apiPid: number
let workerPid: number
let entryId: string
let factId: string

beforeEach(async () => {
  schema = await openSharedSchema()
  api = await createApiKeyFixture(dreamingFixtureOptions(schema.dataDir))
  worker = await createApiKeyFixture({ ...dreamingFixtureOptions(schema.dataDir), provision: false })
  world = await openDreamWorld(api)
  holder = await schema.openUnscoped()
  poller = await schema.open()
  apiPid = await backendPidOf(api.engine.db)
  workerPid = await backendPidOf(worker.engine.db)
  entryId = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
  factId = await factIdOf(world, entryId, `做过：${ALPHA}`)
  await breakQuote(world, factId)
})

afterEach(async () => {
  await Promise.allSettled([api.close(), worker.close()])
  await schema.dispose()
})

function runOnWorker(): Promise<number> {
  return runDreams({ fixture: worker })
}

/**
 * The holder connection takes the cell's exclusive suppression lock, the same one forget and the dreaming persist step
 * take.
 */
async function holdCellLock(): Promise<void> {
  await holder.exec("BEGIN")
  await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [suppressionScopeLockKey(TREE_TENANT, `space:${TREE_SPACE}`)])
}

async function waiting(pid: number): Promise<boolean> {
  return (await lockWaitingPids(poller, [pid])).length === 1
}

async function report(id: string): Promise<Dream> {
  return ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`))
}

test("two executors claiming one run at once: only one gets it; while one holds the run row the other's claim skips without waiting", async () => {
  const id = await startDream(world)
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM memory_dream_runs WHERE id = $1 FOR UPDATE", [id])
  expect(await claimDreamRun(worker.engine.db)).toBeUndefined()
  await holder.exec("COMMIT")
  const claims = await Promise.all([claimDreamRun(api.engine.db), claimDreamRun(worker.engine.db)])
  expect(claims.filter((claim) => claim !== undefined).map((claim) => claim?.id)).toEqual([id])
})

test("an expired lease is taken over: the original executor cannot persist and writes nothing, and the new one finishes", async () => {
  const id = await startDream(world)
  const stale = await claimDreamRun(api.engine.db)
  if (stale === undefined) throw new Error("run was not claimed")
  await api.admin.query("UPDATE memory_dream_runs SET next_run_at = now() - interval '1 second', lease_expires_at = now() - interval '1 second' WHERE id = $1", [id])
  const fresh = await claimDreamRun(worker.engine.db)
  if (fresh === undefined) throw new Error("expired lease was not reclaimed")
  expect(fresh.lease_token).not.toBe(stale.lease_token)
  await runDream(api.engine, stale)
  expect((await api.admin.query("SELECT 1 FROM memory_fact_marks")).rows).toEqual([])
  expect((await report(id)).status).toBe("running")
  await runDream(worker.engine, fresh)
  expect(await report(id)).toMatchObject({ status: "succeeded", counts: { dormant_marked: 1 } })
  expect((await api.admin.query<{ attempts: number }>("SELECT attempts FROM memory_dream_runs WHERE id = $1", [id])).rows[0]?.attempts).toBe(0)
})

test("the persist step cannot get the suppression lock within 2 seconds: space_busy, requeued with backoff and not counted as a failure", async () => {
  const id = await startDream(world)
  await holdCellLock()
  await runOnWorker()
  await holder.exec("ROLLBACK")
  const row = (await api.admin.query<{ status: string; attempts: number; later: boolean }>(
    "SELECT status, attempts, next_run_at > now() + interval '20 seconds' AS later FROM memory_dream_runs WHERE id = $1", [id],
  )).rows[0]
  expect(row).toEqual({ status: "queued", attempts: 0, later: true })
})

test("dreaming persists first and forget arrives second: forget waits for the commit and then deletes; the fact is gone, the mark has no effect and undo counts conflict_skipped", async () => {
  const id = await startDream(world)
  await holdCellLock()
  const dreaming = trackSettled(runOnWorker())
  await waitUntil("做梦停在压制锁上", () => waiting(workerPid))
  const forgetting = trackSettled(send(world, "DELETE", `/v2/memories/${encodeURIComponent(factId)}?mode=erase`))
  await waitUntil("遗忘停在压制锁上", () => waiting(apiPid))
  expect(dreaming.settled() || forgetting.settled()).toBe(false)
  await holder.exec("COMMIT")
  await dreaming.promise
  const forgot = await forgetting.promise
  expect(forgot.status, await forgot.clone().text()).toBe(200)

  expect(await report(id)).toMatchObject({ status: "succeeded", counts: { dormant_marked: 1 } })
  expect((await memoriesOf(world)).has(factId)).toBe(false)
  const undone = await ok<Dream>(await undo(world, id))
  expect(undone.counts).toMatchObject({ undone: 0, conflict_skipped: 1 })
  expect((await memoriesOf(world)).has(factId)).toBe(false)
})

test("forget takes the lock first and dreaming persists second: the fact is gone at persist, counted as stale_skipped with no action written", async () => {
  const id = await startDream(world)
  await holdCellLock()
  const forgetting = trackSettled(send(world, "DELETE", `/v2/memories/${encodeURIComponent(factId)}?mode=erase`))
  await waitUntil("遗忘停在压制锁上", () => waiting(apiPid))
  const dreaming = trackSettled(runOnWorker())
  await waitUntil("做梦停在压制锁上", () => waiting(workerPid))
  await holder.exec("COMMIT")
  expect((await forgetting.promise).status).toBe(200)
  await dreaming.promise

  expect(await report(id)).toMatchObject({ status: "succeeded", counts: { dormant_marked: 0, stale_skipped: 1 } })
  expect((await api.admin.query("SELECT 1 FROM memory_dream_actions")).rows).toEqual([])
  expect((await api.admin.query("SELECT 1 FROM memory_fact_marks")).rows).toEqual([])
  expect((await memoriesOf(world)).has(factId)).toBe(false)
  expect((await ok<Dream>(await undo(world, id))).counts).toMatchObject({ undone: 0, conflict_skipped: 0 })
})

test.each([["运行先落库", "dream-first"], ["撤销先拿到锁", "undo-first"]] as const)(
  "undoing one run interleaved with the next run's persist (%s): the fact does not end up dormant and the veto exists",
  async (_label, order) => {
    const first = await startDream(world)
    await runOnWorker()
    expect((await memoriesOf(world)).get(factId)?.dormant?.dream_id).toBe(first)
    const second = await startDream(world)
    await holdCellLock()
    const runFirst = order === "dream-first"
    const dreaming = runFirst ? trackSettled(runOnWorker()) : undefined
    if (runFirst) await waitUntil("运行停在压制锁上", () => waiting(workerPid))
    const undoing = trackSettled(undo(world, first))
    await waitUntil("撤销停在压制锁上", () => waiting(apiPid))
    const late = runFirst ? undefined : trackSettled(runOnWorker())
    if (!runFirst) await waitUntil("运行停在压制锁上", () => waiting(workerPid))
    await holder.exec("COMMIT")
    await (dreaming ?? late)?.promise
    expect((await undoing.promise).status).toBe(200)

    expect((await memoriesOf(world)).get(factId)?.dormant).toBeUndefined()
    expect((await api.admin.query("SELECT 1 FROM memory_dream_vetoes")).rows).toHaveLength(1)
    const counts = (await report(second)).counts
    expect(counts).toMatchObject(runFirst ? { already_dormant: 1, dormant_marked: 0 } : { vetoed: 1, dormant_marked: 0 })
  },
)
