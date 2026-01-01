import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { suppressionScopeLockKey } from "../consolidation/fact-suppressions.js"
import { runMemoryDreams } from "../dreaming/index.js"
import { processUntilIdle } from "../ingest.js"
import {
  backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema,
} from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { answering, D4_ENV, seedPair, setD4, type D4World } from "./dreams-d4-test-support.js"
import { dreamingFixtureOptions, ok, openDreamWorld, send, TREE_SPACE, TREE_TENANT, undo } from "./dreams-test-support.js"

// Interleavings of approve, undo, forget and distillation. Two engines on the same data give real concurrency;
// interleavings are confirmed with a lock-holding connection and `pg_stat_activity`, not waits. The judge is a stub.

const FIRST = "把部署环境切到东京"
const SECOND = "把部署环境切到新加坡"

let schema: SharedSchema
let api: ApiKeyFixture
let peer: ApiKeyFixture
let world: D4World
let holder: Db
let poller: Db
let apiPid: number
let peerPid: number

type Seeded = {
  readonly left: string
  readonly right: string
  readonly leftEntry: string
  readonly rightEntry: string
  readonly dreamId: string
  readonly proposalId: string
  readonly keep: string
  readonly close: string
  readonly closeEntry: string
}

beforeEach(async () => {
  schema = await openSharedSchema()
  const judge = answering("same")
  const options = dreamingFixtureOptions(schema.dataDir)
  const overrides = { ...(options.engineOverrides ?? {}), dreamJudge: judge }
  api = await createApiKeyFixture({ ...options, engineEnv: D4_ENV, engineOverrides: overrides })
  peer = await createApiKeyFixture({ ...options, provision: false, engineEnv: D4_ENV, engineOverrides: overrides })
  const base = await openDreamWorld(api)
  world = { ...base, judge, app: api.appWithEnv(D4_ENV) }
  holder = await schema.openUnscoped()
  poller = await schema.open()
  apiPid = await backendPidOf(api.engine.db)
  peerPid = await backendPidOf(peer.engine.db)
})

afterEach(async () => {
  await Promise.allSettled([api.close(), peer.close()])
  await schema.dispose()
})

async function seeded(): Promise<Seeded> {
  await setD4(world, "propose")
  const pair = await seedPair(world, { first: FIRST, second: SECOND })
  const id = (await ok<{ job_id: string }>(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/memory/dreams`, {}), 202)).job_id
  await runMemoryDreams(api.engine, { schedule: false })
  const proposal = (await ok<{ data: readonly { id: string; plan: { keep: string; close: string[] } }[] }>(
    await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/proposals?limit=10`),
  )).data[0]
  if (proposal === undefined) throw new Error("no proposal")
  const close = proposal.plan.close[0] ?? ""
  return {
    ...pair, dreamId: id, proposalId: proposal.id, keep: proposal.plan.keep, close,
    closeEntry: close === pair.left ? pair.leftEntry : pair.rightEntry,
  }
}

const encoded = (id: string): string => encodeURIComponent(id)

/** The same key through the other engine, so the request is truly concurrent with those on `api`. */
function peerSend(method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(peer.appWithEnv(D4_ENV).request(path, {
    method, headers: keyHeaders(world.admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

const approve = (id: string): Promise<Response> => send(world, "POST", `/v2/memory/proposals/${id}/approve`, {})

async function pinSpace(): Promise<void> {
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM collections WHERE id = $1 FOR UPDATE", [TREE_SPACE])
}

async function waitingPids(pid: number): Promise<void> {
  await waitUntil(`pid ${String(pid)} waits on a lock`, async () => (await lockWaitingPids(poller, [pid])).length === 1)
}

async function factRow(id: string): Promise<{ readonly status: string; readonly review_state: string | null } | undefined> {
  return (await poller.query<{ status: string; review_state: string | null }>("SELECT status, review_state FROM facts WHERE id = $1", [id])).rows[0]
}

async function liveWith(statement: string): Promise<boolean> {
  return (await poller.query("SELECT 1 FROM facts WHERE statement = $1 AND status = 'active'", [statement])).rows.length > 0
}

const statementOf = (factId: string, s: Seeded): string => `要做：${factId === s.left ? FIRST : SECOND}`

test("merge: approval first and forgetting keep second, so the merged source disappears with it", async () => {
  const s = await seeded()
  await pinSpace()
  const approving = trackSettled(approve(s.proposalId))
  await waitingPids(apiPid)
  const forgetting = trackSettled(peerSend("DELETE", `/v2/memories/${encoded(s.keep)}?mode=erase`))
  await waitingPids(peerPid)
  await holder.exec("COMMIT")
  expect((await approving.promise).status).toBe(200)
  expect((await forgetting.promise).status).toBe(200)
  expect(await factRow(s.keep)).toBeUndefined()
  expect(await factRow(s.close)).toBeUndefined()
  expect((await poller.query("SELECT 1 FROM memory_fact_links")).rows).toEqual([])
  expect((await poller.query("SELECT 1 FROM memory_dream_proposals WHERE id = $1", [s.proposalId])).rows).toEqual([])
  for (const statement of [statementOf(s.keep, s), statementOf(s.close, s)]) expect(await liveWith(statement)).toBe(false)
})

test("merge: forget first erases the proposal, so approval is 404 and writes nothing", async () => {
  const s = await seeded()
  await pinSpace()
  const forgetting = trackSettled(peerSend("DELETE", `/v2/memories/${encoded(s.keep)}?mode=erase`))
  await waitingPids(peerPid)
  const approving = trackSettled(approve(s.proposalId))
  await waitingPids(apiPid)
  await holder.exec("COMMIT")
  expect((await forgetting.promise).status).toBe(200)
  expect((await approving.promise).status).toBe(404)
  expect(await factRow(s.keep)).toBeUndefined()
  // The statement of close was neither merged nor forgotten: it stays active.
  expect(await factRow(s.close)).toEqual({ status: "active", review_state: null })
  expect((await poller.query("SELECT 1 FROM memory_fact_links")).rows).toEqual([])
})

test("undo first and forgetting close second: the restored fact is then physically deleted and is not revived", async () => {
  const s = await seeded()
  expect((await approve(s.proposalId)).status).toBe(200)
  await pinSpace()
  const undoing = trackSettled(undo(world, s.dreamId))
  await waitingPids(apiPid)
  const forgetting = trackSettled(peerSend("DELETE", `/v2/memories/${encoded(s.close)}?mode=erase`))
  await waitingPids(peerPid)
  await holder.exec("COMMIT")
  expect((await undoing.promise).status).toBe(200)
  expect((await forgetting.promise).status).toBe(200)
  expect(await factRow(s.close)).toBeUndefined()
  expect(await liveWith(statementOf(s.close, s))).toBe(false)
  const reasons = await poller.query<{ reason: string }>("SELECT DISTINCT reason FROM fact_suppressions")
  expect(reasons.rows).toEqual([{ reason: "forget" }])
})

test("forgetting close first and undo second: conflict_skipped and no revival", async () => {
  const s = await seeded()
  expect((await approve(s.proposalId)).status).toBe(200)
  await pinSpace()
  const forgetting = trackSettled(peerSend("DELETE", `/v2/memories/${encoded(s.close)}?mode=erase`))
  await waitingPids(peerPid)
  const undoing = trackSettled(undo(world, s.dreamId))
  await waitingPids(apiPid)
  await holder.exec("COMMIT")
  expect((await forgetting.promise).status).toBe(200)
  expect((await undoing.promise).status).toBe(200)
  expect(await factRow(s.close)).toBeUndefined()
  const states = await poller.query<{ state: string }>("SELECT state FROM memory_dream_actions WHERE action = 'merge'")
  expect(states.rows).toEqual([{ state: "conflict_skipped" }])
})

test("approval first and undo second: undo reverts what was just applied", async () => {
  const s = await seeded()
  await pinSpace()
  const approving = trackSettled(approve(s.proposalId))
  await waitingPids(apiPid)
  const undoing = trackSettled(peerSend("POST", `/v2/memory/dreams/${s.dreamId}/undo`, {}))
  await waitingPids(peerPid)
  await holder.exec("COMMIT")
  expect((await approving.promise).status).toBe(200)
  const undone = await undoing.promise
  expect(undone.status).toBe(200)
  expect(((await undone.json()) as { counts: { undone: number } }).counts.undone).toBe(1)
  expect(await factRow(s.close)).toEqual({ status: "active", review_state: null })
})

test("undo first and approval second: the proposal is already withdrawn, so approval is 409 and writes nothing", async () => {
  const s = await seeded()
  await pinSpace()
  const undoing = trackSettled(peerSend("POST", `/v2/memory/dreams/${s.dreamId}/undo`, {}))
  await waitingPids(peerPid)
  const approving = trackSettled(approve(s.proposalId))
  await waitingPids(apiPid)
  await holder.exec("COMMIT")
  expect((await undoing.promise).status).toBe(200)
  const response = await approving.promise
  expect(response.status).toBe(409)
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("proposal_closed")
  expect(await factRow(s.close)).toEqual({ status: "active", review_state: null })
  expect((await poller.query("SELECT 1 FROM memory_fact_links")).rows).toEqual([])
})

test("distillation holds the entry of close: approval does not wait and returns space_busy; the proposal stays open and nothing is written", async () => {
  const s = await seeded()
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM entries WHERE id = $1 FOR UPDATE", [s.closeEntry])
  const response = await approve(s.proposalId)
  await holder.exec("ROLLBACK")
  expect(response.status).toBe(409)
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("space_busy")
  const state = await poller.query<{ state: string }>("SELECT state FROM memory_dream_proposals WHERE id = $1", [s.proposalId])
  expect(state.rows).toEqual([{ state: "open" }])
  expect((await poller.query("SELECT 1 FROM fact_suppressions")).rows).toEqual([])
})

test("approval takes the entry first and distillation waits on it: at commit distillation reads the correct suppression and does not write the closed statement back", async () => {
  const s = await seeded()
  // Forces redistillation of close's entry: a changed ledger fingerprint asks the model again and writes again.
  await poller.query("UPDATE entry_distillations SET fingerprint = 'stale' WHERE entry_id = $1", [s.closeEntry])
  await poller.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage)
     SELECT 'job_dst_approve_race', tenant, id, current_version_id, 'distill' FROM entries WHERE id = $1`,
    [s.closeEntry],
  )
  // The holder connection has the cell's exclusive suppression lock: approval takes the entry lock and then stops on
  // the suppression lock, so distillation cannot reach the shared lock and waits on the entry lock.
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT pg_advisory_xact_lock($1::bigint)", [suppressionScopeLockKey(TREE_TENANT, `space:${TREE_SPACE}`)])
  const approving = trackSettled(approve(s.proposalId))
  await waitingPids(apiPid)
  const distilling = trackSettled(processUntilIdle(peer.engine))
  await waitingPids(peerPid)
  expect(approving.settled()).toBe(false)
  await holder.exec("COMMIT")
  expect((await approving.promise).status).toBe(200)
  await distilling.promise
  expect(await factRow(s.close)).toEqual({ status: "deleted", review_state: `superseded:dream:${s.dreamId}` })
  expect(await liveWith(statementOf(s.close, s))).toBe(false)
})
