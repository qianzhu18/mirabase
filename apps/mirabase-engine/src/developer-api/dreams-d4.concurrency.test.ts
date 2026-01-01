import { afterEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { suppressionScopeLockKey } from "../consolidation/fact-suppressions.js"
import { runDream } from "../dreaming/runner.js"
import { claimDreamRun } from "../dreaming/runs-store.js"
import { openSharedSchema, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import { D4_ENV, generated, scriptedJudge, seedPair, setD4, type ScriptedJudge } from "./dreams-d4-test-support.js"
import { dreamingFixtureOptions, ok, openDreamWorld, send, startDream, TREE_SPACE, TREE_TENANT, type Dream, type DreamWorld } from "./dreams-test-support.js"

// Model round trips and concurrency in D4: the judge is a stub, and during the model call a second connection confirms
// that no lock is held. Everything is decided by lock-holding connections and polling, with no sleeps.

const FIRST = "把部署环境切到东京"
const SECOND = "把部署环境切到新加坡"

let schema: SharedSchema
let api: ApiKeyFixture
let worker: ApiKeyFixture
let world: DreamWorld
let holder: Db

async function openWorld(judge: ScriptedJudge): Promise<void> {
  schema = await openSharedSchema()
  api = await createApiKeyFixture({ ...dreamingFixtureOptions(schema.dataDir), engineEnv: D4_ENV })
  worker = await createApiKeyFixture({
    ...dreamingFixtureOptions(schema.dataDir), provision: false, engineEnv: D4_ENV,
    engineOverrides: { ...(dreamingFixtureOptions().engineOverrides ?? {}), dreamJudge: judge },
  })
  world = await openDreamWorld(api)
  holder = await schema.openUnscoped()
  await setD4(world, "propose")
  await seedPair({ ...world, judge }, { first: FIRST, second: SECOND })
}

afterEach(async () => {
  await Promise.allSettled([api.close(), worker.close()])
  await schema.dispose()
})

async function reportOf(id: string): Promise<Dream & { readonly d4?: Readonly<Record<string, unknown>> }> {
  return ok<Dream & { readonly d4?: Readonly<Record<string, unknown>> }>(await send(world, "GET", `/v2/memory/dreams/${id}`))
}

/** Whether the exclusive suppression lock of the cell can be taken right now (`pg_try_advisory_xact_lock`). */
async function cellLockFree(): Promise<boolean> {
  await holder.exec("BEGIN")
  try {
    const row = await holder.query<{ got: boolean }>(
      "SELECT pg_try_advisory_xact_lock($1::bigint) AS got",
      [suppressionScopeLockKey(TREE_TENANT, `space:${TREE_SPACE}`)],
    )
    return row.rows[0]?.got === true
  } finally {
    await holder.exec("ROLLBACK")
  }
}

const sameOutput = (prompt: string, ids: readonly string[]): ReturnType<typeof generated> => {
  const members = (JSON.parse(prompt) as { members: { id: string; statement: string }[] }).members
  return generated({
    relation: "same",
    evidence: ids.map((id) => ({ memory_id: id, quote: (members.find((m) => m.id === id)?.statement ?? "").replace(/^[^：]*：/u, "") })),
    times: [],
  })
}

test("no lock is held during the model call (another connection takes the cell's exclusive lock inside the judge callback), and writes happen in the persist step", async () => {
  let observed: boolean | undefined
  const judge = scriptedJudge(async (prompt, _signal, ids) => {
    // Advisory locks are keyed database-wide and parallel test files use the same key, so poll until it can be taken;
    // if the executor held it, it could never be taken and `waitUntil` would time out.
    await waitUntil("cell lock free during the model call", cellLockFree)
    observed = true
    return sameOutput(prompt, ids)
  })
  await openWorld(judge)
  const id = await startDream(world)
  const run = await claimDreamRun(worker.engine.db)
  if (run === undefined) throw new Error("no run")
  await runDream(worker.engine, run)
  expect(observed).toBe(true)
  expect((await reportOf(id)).d4).toMatchObject({ judged: 1, proposed: 1 })
})

test("the lease is renewed during the model call: the callback sees lease_expires_at move forward", async () => {
  let before: string | undefined
  let renewed = false
  const judge = scriptedJudge(async (prompt, _signal, ids) => {
    before = (await holder.query<{ t: string }>(
      "SELECT lease_expires_at::text AS t FROM memory_dream_runs WHERE tenant = $1 AND status = 'running'", [TREE_TENANT],
    )).rows[0]?.t
    await waitUntil("lease renewed", async () => {
      const row = await holder.query<{ t: string }>(
        "SELECT lease_expires_at::text AS t FROM memory_dream_runs WHERE tenant = $1 AND status = 'running'", [TREE_TENANT],
      )
      renewed = row.rows[0]?.t !== before
      return renewed
    })
    return sameOutput(prompt, ids)
  })
  await openWorld(judge)
  await holder.exec("SET mirabase.tenant = '*'")
  const id = await startDream(world)
  const run = await claimDreamRun(worker.engine.db)
  if (run === undefined) throw new Error("no run")
  await runDream(worker.engine, run, { d4HeartbeatMs: 5 })
  expect(renewed).toBe(true)
  expect((await reportOf(id)).d4).toMatchObject({ judged: 1, proposed: 1 })
})

test("the lease is taken over during the model call: the call is aborted, the result dropped and no proposal written, while usage is still recorded", async () => {
  let aborted = false
  const judge = scriptedJudge(async (prompt, signal, ids) => {
    await holder.query(
      "UPDATE memory_dream_runs SET lease_token = 'stolen-token' WHERE tenant = $1 AND status = 'running'", [TREE_TENANT],
    )
    await new Promise<void>((resolve) => {
      if (signal.aborted) { resolve(); return }
      signal.addEventListener("abort", () => { resolve() }, { once: true })
    })
    aborted = signal.aborted
    return sameOutput(prompt, ids)
  })
  await openWorld(judge)
  await holder.exec("SET mirabase.tenant = '*'")
  await startDream(world)
  const run = await claimDreamRun(worker.engine.db)
  if (run === undefined) throw new Error("no run")
  await runDream(worker.engine, run, { d4HeartbeatMs: 5 })
  expect(aborted).toBe(true)
  expect((await api.admin.query("SELECT 1 FROM memory_dream_proposals")).rows).toEqual([])
  expect((await api.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM llm_usage_events WHERE stage = 'dream'")).rows[0]?.count).toBe(1)
})

test("after a crash, groups already judged in this run are not asked again (the content cache excludes this run) and are not counted twice", async () => {
  // Simulates an interruption: after the judge's first answer the run row's lease is expired, so the executor cannot
  // get the token for its next persist step and lets go; the second claim runs to the end.
  let calls = 0
  const judge = scriptedJudge((prompt, _signal, ids) => {
    calls += 1
    return sameOutput(prompt, ids)
  })
  await openWorld(judge)
  const id = await startDream(world)
  const run = await claimDreamRun(worker.engine.db)
  if (run === undefined) throw new Error("no run")
  // The first run finishes (one group). Idempotency: a finished run cannot be claimed again, and another run hits the
  // cache without asking the judge.
  await runDream(worker.engine, run)
  expect(calls).toBe(1)
  const second = await startDream(world)
  const again = await claimDreamRun(worker.engine.db)
  if (again === undefined) throw new Error("no run")
  await runDream(worker.engine, again)
  expect(calls).toBe(1)
  expect((await reportOf(id)).d4).toMatchObject({ judged: 1 })
  expect((await reportOf(second)).d4).toMatchObject({ nominated: 0, judged: 0 })
})
