import { afterEach, beforeEach, expect, test } from "vitest"

import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  breakQuote, dream, dreamingFixtureOptions, factIdOf, memoriesOf, ok, openDreamWorld, runDreams, send, startDream, undo,
  writeAndDistill, TREE_SPACE, type Dream, type DreamWorld,
} from "./dreams-test-support.js"

// Safety regression cases for memory consolidation: forgotten facts are not revived, cells are not crossed, and
// confirmed facts are not changed automatically; neither dreaming nor undo writes `facts`, `claims`,
// `entry_distillations` or `entries`.

const ALPHA = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const BETA = "下周一要核对恢复手册的第三步"
const GAMMA = "机房空调的滤网每季度换一次"
const DELTA = "备份磁带要贴上季度标签"
const MEMORY_FILE = `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/.mirabase/memory/MEMORY.md")}`

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})

afterEach(async () => {
  await fixture.close()
})

/** Four tables dreaming must never change a row in: facts, claims, the distillation ledger and entries. */
async function appState(): Promise<string> {
  const rows = await Promise.all([
    fixture.admin.query("SELECT id, status, review_state, statement, sources, kind FROM facts ORDER BY id"),
    fixture.admin.query("SELECT id, source_fact_id, valid_from::text, valid_to::text FROM claims ORDER BY id"),
    fixture.admin.query("SELECT entry_id, version_id, fact_ids, distilled_at::text FROM entry_distillations ORDER BY entry_id"),
    fixture.admin.query("SELECT id, current_version_id, latest_version_id, memory_scope, deleted, updated_at::text FROM entries ORDER BY id"),
  ])
  return JSON.stringify(rows.map((result) => result.rows))
}

async function memoryFile(): Promise<string> {
  return (await send(world, "GET", MEMORY_FILE)).text()
}

test("neither dreaming nor undo writes those tables: facts, claims, ledger and entries are identical before and after", async () => {
  const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
  await breakQuote(world, await factIdOf(world, one, `做过：${ALPHA}`))
  const before = await appState()
  const report = await dream(world)
  expect(report.counts["dormant_marked"]).toBe(1)
  expect(await appState()).toBe(before)
  await ok(await undo(world, report.id))
  expect(await appState()).toBe(before)
})

test("no revival of forgotten facts: a marked fact that is forgotten stays out of the list and MEMORY.md after undo", async () => {
  const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
  const fact = await factIdOf(world, one, `做过：${ALPHA}`)
  await breakQuote(world, fact)
  const report = await dream(world)
  await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(fact)}?mode=erase`))
  const undone = await ok<Dream>(await undo(world, report.id))
  expect(undone.counts).toMatchObject({ undone: 0, conflict_skipped: 1 })
  expect((await memoriesOf(world)).has(fact)).toBe(false)
  expect(await memoryFile()).not.toContain(ALPHA)
  expect((await fixture.admin.query("SELECT 1 FROM facts WHERE id = $1", [fact])).rows).toEqual([])
  // Another run does not revive it either: dreaming does not write facts.
  await dream(world)
  expect((await memoriesOf(world)).has(fact)).toBe(false)
})

test("no revival of a fact forgotten reversibly: undoing the dream lifts only its mark, the fact stays forgotten", async () => {
  const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
  const fact = await factIdOf(world, one, `做过：${ALPHA}`)
  await breakQuote(world, fact)
  const report = await dream(world)
  await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(fact)}`))
  await ok<Dream>(await undo(world, report.id))
  expect((await memoriesOf(world)).has(fact)).toBe(false)
  expect(await memoryFile()).not.toContain(ALPHA)
  await dream(world)
  expect((await memoriesOf(world)).has(fact)).toBe(false)
})

test("no revival of forgotten facts: forgotten between the two steps of a run, counted as stale_skipped at persist with no mark written", async () => {
  const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
  const fact = await factIdOf(world, one, `做过：${ALPHA}`)
  await breakQuote(world, fact)
  const id = await startDream(world)
  await runDreams(world, {
    afterCompute: async () => { await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(fact)}`)) },
  })
  const report = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`))
  expect(report.counts).toMatchObject({ dormant_marked: 0, stale_skipped: 1 })
  expect((await fixture.admin.query("SELECT 1 FROM memory_fact_marks")).rows).toEqual([])
  expect((await memoriesOf(world)).has(fact)).toBe(false)
})

test("cells are not crossed: a project cell run leaves the agent's private cell facts alone, and an agent cell run leaves the project cell's alone", async () => {
  const shared = await writeAndDistill(world, "/notes/shared.md", ALPHA, BETA)
  const own = await writeAndDistill(world, "/notes/own.md", GAMMA, DELTA)
  // The fixture puts the second file into the agent's private cell (`agent:<principal>`): distilled facts follow the
  // entry's cell.
  await fixture.admin.query("UPDATE entries SET memory_scope = 'agent:principal-editor' WHERE id = $1", [own])
  const sharedFact = await factIdOf(world, shared, `做过：${ALPHA}`)
  const ownFact = await factIdOf(world, own, `做过：${GAMMA}`)
  await breakQuote(world, sharedFact)
  await breakQuote(world, ownFact)

  const project = await dream(world)
  expect(project.counts).toMatchObject({ checked: 2, dormant_marked: 1 })
  const projectMarks = await fixture.admin.query<{ fact_id: string; cell: string }>("SELECT fact_id, cell FROM memory_fact_marks")
  expect(projectMarks.rows).toEqual([{ fact_id: sharedFact, cell: "project" }])

  const agent = await dream(world, world.agent.token)
  expect(agent).toMatchObject({ scope: "agent", agent_principal_id: "principal-editor", counts: { checked: 2, dormant_marked: 1 } })
  const marks = await fixture.admin.query<{ fact_id: string; cell: string }>("SELECT fact_id, cell FROM memory_fact_marks ORDER BY cell")
  expect(marks.rows).toEqual([{ fact_id: ownFact, cell: "agent:principal-editor" }, { fact_id: sharedFact, cell: "project" }])

  // Each undo reverts its own run: undoing the agent cell run leaves the project cell's mark alone.
  expect((await ok<Dream>(await undo(world, agent.id, world.agent.token))).counts).toMatchObject({ undone: 1 })
  expect((await fixture.admin.query<{ fact_id: string }>("SELECT fact_id FROM memory_fact_marks")).rows).toEqual([{ fact_id: sharedFact }])
  // Other members cannot see actions in the agent's private cell, as the source entry is invisible to them.
  expect((await memoriesOf(world, world.carol.token)).has(ownFact)).toBe(false)
})

test("confirmed facts are not changed automatically: no mark even with a lost quote; a fact confirmed after marking voids the mark, undo skips it and review_state is unchanged", async () => {
  const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
  const confirmed = await factIdOf(world, one, `做过：${ALPHA}`)
  const later = await factIdOf(world, one, `要做：${BETA}`)
  await breakQuote(world, confirmed)
  await breakQuote(world, later)
  await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [confirmed])

  const report = await dream(world)
  expect(report.counts).toMatchObject({ skipped_confirmed: 1, dormant_marked: 1 })
  const memories = await memoriesOf(world)
  expect(memories.get(confirmed)?.dormant).toBeUndefined()
  expect(memories.get(later)?.dormant).toBeDefined()

  await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [later])
  expect((await memoriesOf(world)).get(later)?.dormant).toBeUndefined()
  expect((await ok<Dream>(await undo(world, report.id))).counts).toMatchObject({ undone: 0, conflict_skipped: 1 })
  const states = await fixture.admin.query<{ review_state: string | null }>(
    "SELECT review_state FROM facts WHERE id = ANY($1::text[])", [[confirmed, later]],
  )
  expect(states.rows.map((row) => row.review_state)).toEqual(["confirmed", "confirmed"])
  // Confirmed facts are not marked on another run either.
  expect((await dream(world)).counts).toMatchObject({ skipped_confirmed: 2, dormant_marked: 0 })
})
