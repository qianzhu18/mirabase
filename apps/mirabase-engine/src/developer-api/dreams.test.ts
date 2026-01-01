import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { dreamingWorkerOptions } from "../dreaming/index.js"
import { sweepDanglingDreamState, sweepFinishedDreamRuns } from "../dreaming/runs-store.js"
import { scheduleDueDreams } from "../dreaming/scheduler.js"
import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  breakQuote, dream, DREAMING_ENV, dreamingFixtureOptions, DREAMS, factIdOf, failureOf, memoriesOf, MEMBERS, ok,
  openDreamWorld, runDreams, send, SETTINGS, startDream, undo, writeAndDistill, TREE_SPACE, type Dream, type DreamWorld,
} from "./dreams-test-support.js"
import { TREE_ENV } from "./tree-test-support.js"

// Memory consolidation: the permission matrix for triggering, the D1 criteria and skip kinds, vetoes, undo and its
// window, reports filtered by read root, `GET /v2/jobs/{drm_}`, scheduling and retention. Real routes, key, database
// and worker; the model is scripted.

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})

afterEach(async () => {
  await fixture.close()
})

const ALPHA = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const BETA = "下周一要核对恢复手册的第三步"
const GAMMA = "机房空调的滤网每季度换一次"
const DELTA = "备份磁带要贴上季度标签"

async function audit(action: string): Promise<number> {
  return (await fixture.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM access_events WHERE action = $1", [action])).rows[0]?.count ?? 0
}

describe("permission matrix for triggering", () => {
  test("the owner triggers the project cell: 202, job_id equals dream_id and Location points to the job; audited once; an idempotent replay returns the same receipt", async () => {
    const headers = { "idempotency-key": "dream-1" }
    const first = await send(world, "POST", DREAMS, {}, world.admin.token, headers)
    expect(first.status, await first.clone().text()).toBe(202)
    const receipt = await first.json() as { job_id: string }
    expect(receipt.job_id).toMatch(/^drm_[0-9a-f]{16}$/u)
    expect(first.headers.get("location")).toBe(`/v2/jobs/${receipt.job_id}`)
    expect(await ok(await send(world, "POST", DREAMS, {}, world.admin.token, headers), 202)).toEqual(receipt)
    expect(await audit("memory.dream.start")).toBe(1)
    const report = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${receipt.job_id}`))
    expect(report).toMatchObject({ id: receipt.job_id, space_id: TREE_SPACE, scope: "project", status: "queued", trigger: "manual", undoable: false })
  })

  test("a run already queued for the cell: triggering again is 409 dream_run_in_flight, and it works again after the run finishes", async () => {
    await startDream(world)
    expect(await failureOf(await send(world, "POST", DREAMS, {}))).toMatchObject({ status: 409, code: "dream_run_in_flight" })
    await runDreams(world)
    await startDream(world)
  })

  test("Space setting off: 409 dreaming_disabled and no run inserted", async () => {
    await ok(await send(world, "PATCH", SETTINGS, { memory_dreaming: "off" }))
    expect(await failureOf(await send(world, "POST", DREAMS, {}))).toMatchObject({ status: 409, code: "dreaming_disabled" })
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_runs")).rows).toEqual([])
  })

  test("the project cell requires memory:confirm and knowledge:write; knowledge:read alone can neither view nor write", async () => {
    const noConfirm = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    expect((await failureOf(await send(world, "POST", DREAMS, {}, noConfirm.token))).status).toBe(403)
    const noWrite = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "memory:confirm"] })
    expect((await failureOf(await send(world, "POST", DREAMS, {}, noWrite.token))).status).toBe(403)
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_runs")).rows).toEqual([])
  })

  test("a viewer cannot trigger; an invisible Space and a key narrowed elsewhere are both 404", async () => {
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "viewer" }))
    expect((await failureOf(await send(world, "POST", DREAMS, {}, world.carol.token))).status).toBe(403)
    expect((await failureOf(await send(world, "POST", "/v2/spaces/col-default-carol/memory/dreams", {}))).status).toBe(404)
    await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('col-dream-other', 'tenant-acme', 'Other', 'principal-alice')")
    const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-dream-other"] })
    expect(await failureOf(await send(world, "POST", DREAMS, {}, narrowed.token))).toMatchObject({ status: 404, code: "not_found" })
  })

  test("a member with a write root or read root gets 403 outside_write_root on the project cell", async () => {
    await world.files.write("/team/a.md", "a")
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: "/team" }))
    expect(await failureOf(await send(world, "POST", DREAMS, {}, world.carol.token))).toMatchObject({ status: 403, code: "outside_write_root" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: null, read_root: "/team" }))
    expect(await failureOf(await send(world, "POST", DREAMS, {}, world.carol.token))).toMatchObject({ status: 403, code: "outside_write_root" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", read_root: null }))
    await startDream(world, world.carol.token)
  })

  test("a proposal mode agent gets 403 proposal_required on the project cell and can still run its own agent cell", async () => {
    await ok(await send(world, "PUT", `${MEMBERS}/principal-editor`, { role: "editor", write_mode: "proposal" }))
    expect(await failureOf(await send(world, "POST", DREAMS, { scope: "project" }, world.agent.token)))
      .toMatchObject({ status: 403, code: "proposal_required" })
    // An agent's key defaults to its own cell.
    const id = await startDream(world, world.agent.token)
    const report = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`, undefined, world.agent.token))
    expect(report).toMatchObject({ scope: "agent", agent_principal_id: "principal-editor" })
  })

  test("a human naming an agent cell is 422, as are an unknown scope and extra fields", async () => {
    expect(await failureOf(await send(world, "POST", DREAMS, { scope: "agent" }))).toMatchObject({ status: 422, field: "scope" })
    expect((await failureOf(await send(world, "POST", DREAMS, { scope: "space" }))).status).toBe(422)
    expect((await failureOf(await send(world, "POST", DREAMS, { scope: "project", extra: 1 }))).status).toBe(422)
  })

  test("an agent cell run is visible only to that agent and the Space owner; the owner can see it but not undo it (403)", async () => {
    const id = await startDream(world, world.agent.token)
    await runDreams(world)
    expect((await send(world, "GET", `/v2/memory/dreams/${id}`, undefined, world.admin.token)).status).toBe(200)
    expect(await failureOf(await send(world, "GET", `/v2/memory/dreams/${id}`, undefined, world.carol.token)))
      .toMatchObject({ status: 404, code: "not_found", field: "dream_id" })
    expect(await failureOf(await send(world, "GET", `/v2/jobs/${id}`, undefined, world.carol.token))).toMatchObject({ status: 404 })
    const listed = await ok<{ data: Dream[] }>(await send(world, "GET", DREAMS, undefined, world.carol.token))
    expect(listed.data).toEqual([])
    expect((await failureOf(await undo(world, id, world.carol.token))).status).toBe(404)
    expect(await failureOf(await undo(world, id, world.admin.token))).toMatchObject({ status: 403, code: "forbidden" })
    expect((await undo(world, id, world.agent.token)).status).toBe(200)
  })
})

describe("D1 quote re-check", () => {
  test("marks only unconfirmed facts whose quotes are all lost; confirmed, not-ready and quote-less facts are each counted and not marked", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const two = await writeAndDistill(world, "/notes/two.md", GAMMA, DELTA)
    const missing = await factIdOf(world, one, `做过：${ALPHA}`)
    const kept = await factIdOf(world, one, `要做：${BETA}`)
    const confirmed = await factIdOf(world, two, `做过：${GAMMA}`)
    const noQuote = await factIdOf(world, two, `要做：${DELTA}`)
    await breakQuote(world, missing)
    await breakQuote(world, confirmed)
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [confirmed])
    await fixture.admin.query("UPDATE facts SET sources = '[]'::jsonb WHERE id = $1", [noQuote])

    const report = await dream(world)
    expect(report).toMatchObject({ status: "succeeded", undoable: true, model_tokens: 0 })
    expect(report.counts).toMatchObject({
      checked: 4, dormant_marked: 1, skipped_confirmed: 1, skipped_no_quote: 1, remaining: 0,
    })
    expect(report.counts["skipped_not_ready"] ?? 0).toBe(0)
    const view = report.view ?? {}
    expect(view).toMatchObject({ live_before: 4, live_after: 3 })
    expect(view["tokens_after"]).toBeLessThan(view["tokens_before"] ?? 0)

    const memories = await memoriesOf(world)
    expect(memories.get(missing)?.dormant).toEqual({ reason: "quote_missing", dream_id: report.id, marked_at: expect.any(String) as unknown })
    for (const id of [kept, confirmed, noQuote]) expect(memories.get(id)?.dormant, id).toBeUndefined()
    expect((await ok<{ dormant?: unknown }>(await send(world, "GET", `/v2/memories/${encodeURIComponent(missing)}`))).dormant)
      .toEqual({ reason: "quote_missing", dream_id: report.id, marked_at: expect.any(String) as unknown })

    const actions = await ok<{ data: { memory_id: string; entry_id: string; action: string; reason: string; state: string; seq: number }[] }>(
      await send(world, "GET", `/v2/memory/dreams/${report.id}/actions`))
    expect(actions.data).toMatchObject([{ seq: 1, memory_id: missing, entry_id: one, action: "dormant", reason: "quote_missing", state: "applied" }])

    // Another run: facts already marked are not marked again and count as already_dormant.
    const again = await dream(world)
    expect(again.counts).toMatchObject({ dormant_marked: 0, already_dormant: 1 })
  })

  test("a source version that is not the ledger's version is not ready and is skipped", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const fact = await factIdOf(world, one, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    await fixture.admin.query("UPDATE entry_distillations SET version_id = 'ver_not_current' WHERE entry_id = $1", [one])
    const report = await dream(world)
    expect(report.counts).toMatchObject({ checked: 2, skipped_not_ready: 2, dormant_marked: 0 })
  })

  test("a mark lapses automatically after human confirmation and after redistillation", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const first = await factIdOf(world, one, `做过：${ALPHA}`)
    const second = await factIdOf(world, one, `要做：${BETA}`)
    await breakQuote(world, first)
    await breakQuote(world, second)
    await dream(world)
    const before = await memoriesOf(world)
    expect(before.get(first)?.dormant).toBeDefined()
    expect(before.get(second)?.dormant).toBeDefined()
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [first])
    expect((await memoriesOf(world)).get(first)?.dormant).toBeUndefined()
    // A new version of the same file is written and redistilled: the ledger moves to the new version and the old mark
    // no longer applies. The second sentence changed, so its fact changed too.
    await world.files.write("/notes/one.md", `${ALPHA}。\n${GAMMA}。`)
    await processUntilIdle(fixture.engine)
    const after = await memoriesOf(world)
    expect([...after.values()].filter((memory) => memory.dormant !== undefined)).toEqual([])
  })

  test("Space setting turned off mid-run: graceful stop, this chunk is not persisted, the run succeeds, the report says d4.skipped space_off and there is no error", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    await breakQuote(world, await factIdOf(world, one, `做过：${ALPHA}`))
    const id = await startDream(world)
    await runDreams(world, {
      afterCompute: async () => { await ok(await send(world, "PATCH", SETTINGS, { memory_dreaming: "off" })) },
    })
    const report = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`))
    expect(report).toMatchObject({ status: "succeeded", d4: { status: "skipped", skipped: "space_off" } })
    expect(report.error).toBeUndefined()
    expect([...(await memoriesOf(world)).values()].filter((memory) => memory.dormant !== undefined)).toEqual([])
  })
})

describe("undo and vetoes", () => {
  test("undo removes the mark, writes a veto and audits once; undoing again returns 200 with the original report; later runs do not mark it again, and a new version is judged again", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const fact = await factIdOf(world, one, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    const report = await dream(world)
    const undone = await ok<Dream>(await undo(world, report.id))
    expect(undone).toMatchObject({ id: report.id, undoable: false, counts: { dormant_marked: 1, undone: 1, conflict_skipped: 0 } })
    expect(undone.undone_at).toBeDefined()
    expect((await memoriesOf(world)).get(fact)?.dormant).toBeUndefined()
    expect(await ok<Dream>(await undo(world, report.id))).toEqual(undone)
    expect(await audit("memory.dream.undo")).toBe(1)
    const vetoes = await fixture.admin.query<{ subject: string; cell: string }>("SELECT subject, cell FROM memory_dream_vetoes")
    expect(vetoes.rows.map((row) => row.cell)).toEqual(["project"])
    expect(vetoes.rows[0]?.subject.startsWith(`${fact}@ver_`)).toBe(true)

    const rerun = await dream(world)
    expect(rerun.counts).toMatchObject({ dormant_marked: 0, vetoed: 1 })

    // A new version is new content: the first sentence is unchanged and keeps its fact id, but the veto recorded for
    // the old version does not block it.
    await world.files.write("/notes/one.md", `${ALPHA}。\n${GAMMA}。`)
    await processUntilIdle(fixture.engine)
    expect(await factIdOf(world, one, `做过：${ALPHA}`)).toBe(fact)
    await breakQuote(world, fact)
    const later = await dream(world)
    expect(later.counts).toMatchObject({ dormant_marked: 1 })
    expect((await memoriesOf(world)).get(fact)?.dormant?.dream_id).toBe(later.id)
  })

  test("the four undo skips (forgotten, redistilled, confirmed, taken over by another run) all count conflict_skipped and change nothing", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const two = await writeAndDistill(world, "/notes/two.md", GAMMA, DELTA)
    const forgotten = await factIdOf(world, one, `做过：${ALPHA}`)
    const redistilled = await factIdOf(world, one, `要做：${BETA}`)
    const confirmed = await factIdOf(world, two, `做过：${GAMMA}`)
    const takenOver = await factIdOf(world, two, `要做：${DELTA}`)
    for (const id of [forgotten, redistilled, confirmed, takenOver]) await breakQuote(world, id)
    const report = await dream(world)
    expect(report.counts["dormant_marked"]).toBe(4)

    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(forgotten)}`))
    await fixture.admin.query("UPDATE entry_distillations SET version_id = 'ver_redistilled' WHERE entry_id = $1", [one])
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [confirmed])
    await fixture.admin.query("UPDATE memory_fact_marks SET dream_run_id = 'drm_someoneelse0000' WHERE fact_id = $1", [takenOver])

    const undone = await ok<Dream>(await undo(world, report.id))
    // One fact was forgotten but its source entry is still visible, so the action still counts as visible.
    expect(undone.counts).toMatchObject({ undone: 0, conflict_skipped: 4 })
    const marks = await fixture.admin.query<{ fact_id: string }>("SELECT fact_id FROM memory_fact_marks ORDER BY fact_id")
    // Forget does not touch marks: the row dangles, the read path join does not match it, and retention sweeps it.
    expect(marks.rows.map((row) => row.fact_id).toSorted()).toEqual([forgotten, confirmed, redistilled, takenOver].toSorted())
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes")).rows).toEqual([])
    expect((await memoriesOf(world)).has(forgotten)).toBe(false)
  })

  test("window: 409 conflict after 30 days, also closed after 3 later successful runs; an unfinished run is 409 dream_run_in_flight", async () => {
    const first = await dream(world)
    const queued = await startDream(world)
    expect(await failureOf(await undo(world, queued))).toMatchObject({ status: 409, code: "dream_run_in_flight" })
    await runDreams(world)
    await fixture.admin.query("UPDATE memory_dream_runs SET finished_at = finished_at - interval '31 days' WHERE id = $1", [first.id])
    const aged = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${first.id}`))
    expect(aged.undoable).toBe(false)
    expect(aged.undo_expires_at).toBeUndefined()
    expect(await failureOf(await undo(world, first.id))).toMatchObject({ status: 409, code: "conflict", field: "dream_id" })

    const second = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${queued}`))
    expect(second.undoable).toBe(true)
    expect(second.undo_expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u)
    await dream(world)
    await dream(world)
    expect((await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${queued}`))).undoable).toBe(true)
    await dream(world)
    expect((await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${queued}`))).undoable).toBe(false)
    expect(await failureOf(await undo(world, queued))).toMatchObject({ status: 409, code: "conflict" })
  })
})

describe("reports filtered by read root", () => {
  test("a member with a read root sees only actions inside it, without cell-wide counts or view; the owner sees everything", async () => {
    const inside = await writeAndDistill(world, "/team/in.md", ALPHA, BETA)
    const outside = await writeAndDistill(world, "/other/out.md", GAMMA, DELTA)
    await breakQuote(world, await factIdOf(world, inside, `做过：${ALPHA}`))
    await breakQuote(world, await factIdOf(world, outside, `做过：${GAMMA}`))
    const report = await dream(world)
    expect(report.counts).toMatchObject({ dormant_marked: 2, checked: 4 })
    expect(report.view).toBeDefined()

    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", read_root: "/team" }))
    const scoped = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${report.id}`, undefined, world.carol.token))
    // The two dormancy counts are also computed from visible actions; this run has none.
    const visibleOnly = { dormant_marked: 1, dormancy_candidates: 0, dormant_unused: 0 }
    expect(scoped.counts).toEqual(visibleOnly)
    expect(scoped.view).toBeUndefined()
    const listed = await ok<{ data: Dream[] }>(await send(world, "GET", DREAMS, undefined, world.carol.token))
    expect(listed.data.map((item) => item.counts)).toEqual([visibleOnly])
    const actions = await ok<{ data: { entry_id: string }[] }>(
      await send(world, "GET", `/v2/memory/dreams/${report.id}/actions`, undefined, world.carol.token))
    expect(actions.data.map((action) => action.entry_id)).toEqual([inside])
    const job = await ok<{ stage: string; progress?: unknown }>(await send(world, "GET", `/v2/jobs/${report.id}`, undefined, world.carol.token))
    expect(job.stage).toBe("memory.dream")
    expect(job.progress).toBeUndefined()
  })
})

describe("reads and lists", () => {
  test("GET /v2/jobs/{drm_}: status, stage and progress; still 404 on a deployment with dreaming off", async () => {
    await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const id = await startDream(world)
    const queued = await ok<Record<string, unknown>>(await send(world, "GET", `/v2/jobs/${id}`))
    expect(queued).toMatchObject({ id, kind: "dream", status: "queued", stage: "memory.dream", space_id: TREE_SPACE, progress: { done: 0 } })
    expect(queued["result"]).toBeUndefined()
    await runDreams(world)
    expect(await ok(await send(world, "GET", `/v2/jobs/${id}`))).toMatchObject({ status: "succeeded", progress: { done: 2 } })
    const off = fixture.appWithEnv(TREE_ENV)
    const response = await Promise.resolve(off.request(`/v2/jobs/${id}`, { headers: keyHeaders(world.admin.token) }))
    expect(response.status).toBe(404)
  })

  test("the list is newest first, filters by scope and status and pages; reads are audited; unknown parameters are 422", async () => {
    const first = await dream(world)
    const second = await dream(world)
    const third = await dream(world, world.agent.token)
    const page = await ok<{ data: Dream[]; next_cursor?: string }>(await send(world, "GET", `${DREAMS}?limit=2`))
    expect(page.data.map((item) => item.id)).toEqual([third.id, second.id])
    const rest = await ok<{ data: Dream[]; next_cursor?: string }>(
      await send(world, "GET", `${DREAMS}?limit=2&cursor=${encodeURIComponent(page.next_cursor ?? "")}`))
    expect(rest.data.map((item) => item.id)).toEqual([first.id])
    expect(rest.next_cursor).toBeUndefined()
    const projects = await ok<{ data: Dream[] }>(await send(world, "GET", `${DREAMS}?scope=project&status=succeeded`))
    expect(projects.data.map((item) => item.id)).toEqual([second.id, first.id])
    expect((await failureOf(await send(world, "GET", `${DREAMS}?bogus=1`))).status).toBe(422)
    expect((await failureOf(await send(world, "GET", `${DREAMS}?status=done`))).status).toBe(422)
    expect((await failureOf(await send(world, "GET", `${DREAMS}?cursor=nope`))).status).toBe(422)
    expect(await audit("memory.dream.read")).toBe(3)
    expect(await failureOf(await send(world, "GET", "/v2/memory/dreams/drm_0000000000000000"))).toMatchObject({ status: 404, field: "dream_id" })
  })
})

describe("scheduling and retention", () => {
  test("a cell never run is due; after a run, no new facts means not scheduled; under 50 new facts and under 24 hours is not scheduled; over 24 hours is; setting off is not", async () => {
    await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(1)
    const runs = await fixture.admin.query<{ trigger: string; principal_id: string | null; cell: string }>("SELECT trigger, principal_id, cell FROM memory_dream_runs")
    expect(runs.rows).toEqual([{ trigger: "schedule", principal_id: null, cell: "project" }])
    // Already queued: the partial unique index conflicts and nothing is added.
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(0)
    await runDreams(world)
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(0)
    await writeAndDistill(world, "/notes/two.md", GAMMA, DELTA)
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(0)
    await fixture.admin.query("UPDATE memory_dream_runs SET created_at = created_at - interval '25 hours'")
    await ok(await send(world, "PATCH", SETTINGS, { memory_dreaming: "off" }))
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(0)
    await ok(await send(world, "PATCH", SETTINGS, { memory_dreaming: "propose" }))
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(1)
    await runDreams(world)
    // A scheduled run has no initiator and writes no governance event.
    expect(await audit("memory.dream.start")).toBe(0)
  })

  test("retention: runs are deleted 90 days after a final state and actions cascade; dangling marks and vetoes are swept", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const fact = await factIdOf(world, one, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    const report = await dream(world)
    await ok(await undo(world, report.id))
    await breakQuote(world, await factIdOf(world, one, `要做：${BETA}`))
    await dream(world)
    expect(await sweepFinishedDreamRuns(fixture.engine.db)).toBe(0)
    await fixture.admin.query("UPDATE memory_dream_runs SET finished_at = finished_at - interval '91 days' WHERE id = $1", [report.id])
    expect(await sweepFinishedDreamRuns(fixture.engine.db)).toBe(1)
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_actions WHERE run_id = $1", [report.id])).rows).toEqual([])
    expect(await sweepDanglingDreamState(fixture.engine.db)).toBe(0)
    // Forget physically deletes the fact, leaving the veto and the mark dangling.
    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(fact)}?mode=erase`))
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes")).rows).toHaveLength(1)
    expect(await sweepDanglingDreamState(fixture.engine.db)).toBeGreaterThanOrEqual(1)
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes")).rows).toEqual([])
  })

  test("the worker hook is attached only when both switches are on", () => {
    expect(Object.keys(dreamingWorkerOptions(fixture.engine)).toSorted()).toEqual(["memoryDreamsIntervalMs", "runMemoryDreams", "subscribeMemoryDreams"])
    expect(dreamingWorkerOptions({ ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_MEMORY_DREAMING: "off" } })).toEqual({})
    expect(dreamingWorkerOptions({ ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_DEVELOPER_API: "off" } })).toEqual({})
    expect(DREAMING_ENV.MIRABASE_MEMORY_DREAMING).toBe("on")
  })
})
