import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { sweepDanglingDreamState } from "../dreaming/runs-store.js"
import { scheduleDueDreams } from "../dreaming/scheduler.js"
import { EngineError } from "../engine-error.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  breakQuote, dream, dreamingFixtureOptions, factIdOf, memoriesOf, ok, openDreamWorld, redistillSameVersion, runDreams, send,
  startDream, undo, writeAndDistill, type Dream, type DreamWorld,
} from "./dreams-test-support.js"

// Dreaming regression cases: the single criterion for confirmed, redistillation of the same version, and checkpoints
// across runs. Real routes, key, database and worker; the model is scripted.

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
const MEMORY_FILE = "/.mirabase/memory/MEMORY.md"
const RECENT_FILE = "/.mirabase/memory/RECENT.md"

async function readFile(path: string): Promise<{ readonly body: string; readonly etag: string | null }> {
  const response = await world.files.get(path)
  expect(response.status, await response.clone().text()).toBe(200)
  return { body: await response.text(), etag: response.headers.get("etag") }
}

async function markRows(): Promise<readonly string[]> {
  return (await fixture.admin.query<{ fact_id: string }>("SELECT fact_id FROM memory_fact_marks ORDER BY fact_id")).rows.map((row) => row.fact_id)
}

async function report(id: string): Promise<Dream> {
  return ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`))
}

describe("the confirmed criterion matches MEMORY.md", () => {
  test("a fact confirmed in conversation (review_state NULL) is not marked even with a lost quote: counted as skipped_confirmed, MEMORY.md bytes unchanged and no dormant", async () => {
    const talk = await writeAndDistill(world, "/notes/talk.md", ALPHA, BETA)
    const fact = await factIdOf(world, talk, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    await fixture.admin.query(
      `UPDATE captures SET provenance = COALESCE(provenance, '{}'::jsonb) || '{"conversationReview": "confirmed"}'::jsonb
        WHERE version_id = (SELECT version_id FROM entry_distillations WHERE entry_id = $1)`,
      [talk],
    )
    expect((await fixture.admin.query<{ review_state: string | null }>("SELECT review_state FROM facts WHERE id = $1", [fact])).rows)
      .toEqual([{ review_state: null }])
    const before = await readFile(MEMORY_FILE)
    expect(before.body).toContain(`- 做过：${ALPHA} [m`)

    const result = await dream(world)
    expect(result.counts).toMatchObject({ checked: 2, skipped_confirmed: 2, dormant_marked: 0 })
    expect(await markRows()).toEqual([])
    expect(await readFile(MEMORY_FILE)).toEqual(before)
    expect((await memoriesOf(world)).get(fact)?.dormant).toBeUndefined()
    expect((await readFile(RECENT_FILE)).body).toContain(`做过：${ALPHA}`)
  })

  test("a mark already written whose source version later counts as confirmed in conversation: the mark has no effect and undo counts conflict_skipped", async () => {
    const talk = await writeAndDistill(world, "/notes/talk.md", ALPHA, BETA)
    const fact = await factIdOf(world, talk, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    const first = await dream(world)
    expect(first.counts["dormant_marked"]).toBe(1)
    expect((await memoriesOf(world)).get(fact)?.dormant).toBeDefined()
    await fixture.admin.query(
      `UPDATE captures SET provenance = COALESCE(provenance, '{}'::jsonb) || '{"conversationReview": "confirmed"}'::jsonb
        WHERE version_id = (SELECT version_id FROM entry_distillations WHERE entry_id = $1)`,
      [talk],
    )
    expect((await memoriesOf(world)).get(fact)?.dormant).toBeUndefined()
    expect((await readFile(MEMORY_FILE)).body).toContain(`- 做过：${ALPHA} [m`)
    expect((await ok<Dream>(await undo(world, first.id))).counts).toMatchObject({ undone: 0, conflict_skipped: 1 })
  })
})

describe("redistillation of the same version rewrote the fact", () => {
  test("redistilled after step 1 computes and before step 2 persists: counted as stale_skipped and not marked", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const fact = await factIdOf(world, one, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    const versionBefore = (await fixture.admin.query<{ version_id: string }>(
      "SELECT version_id FROM entry_distillations WHERE entry_id = $1", [one])).rows[0]?.version_id
    const id = await startDream(world)
    await runDreams(world, { afterCompute: async () => { await redistillSameVersion(world, fact) } })
    const versionAfter = (await fixture.admin.query<{ version_id: string }>(
      "SELECT version_id FROM entry_distillations WHERE entry_id = $1", [one])).rows[0]?.version_id
    expect(versionAfter).toBe(versionBefore)
    expect((await report(id)).counts).toMatchObject({ dormant_marked: 0, stale_skipped: 1 })
    expect(await markRows()).toEqual([])
  })

  test("redistilled on the same version after marking, with the quote now fine: the mark has no effect, the next run judges again without counting already_dormant, and retention sweeps the old mark", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const fact = await factIdOf(world, one, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    expect((await dream(world)).counts["dormant_marked"]).toBe(1)
    expect((await memoriesOf(world)).get(fact)?.dormant).toBeDefined()
    expect((await readFile(RECENT_FILE)).body).not.toContain(`做过：${ALPHA}`)

    await redistillSameVersion(world, fact)
    expect((await memoriesOf(world)).get(fact)?.dormant).toBeUndefined()
    expect((await readFile(RECENT_FILE)).body).toContain(`做过：${ALPHA}`)
    const again = await dream(world)
    expect(again.counts).toMatchObject({ checked: 2, dormant_marked: 0 })
    expect(again.counts["already_dormant"] ?? 0).toBe(0)
    expect(await sweepDanglingDreamState(fixture.engine.db)).toBeGreaterThanOrEqual(1)
    expect(await markRows()).toEqual([])
  })

  test("a veto blocks only the same content: after undo, a rewrite to another statement with a still missing quote is marked again; undoing the old run after the rewrite counts conflict_skipped", async () => {
    const one = await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    const fact = await factIdOf(world, one, `做过：${ALPHA}`)
    await breakQuote(world, fact)
    const first = await dream(world)
    await ok(await undo(world, first.id))
    expect((await dream(world)).counts).toMatchObject({ dormant_marked: 0, vetoed: 1 })

    // The same version redistilled into another statement whose quote is still absent from the text: new content is a
    // new judgment, and the old veto does not block it.
    await redistillSameVersion(world, fact, { statement: `做过：${GAMMA}`, quote: "正文里从来没有这一句" })
    const second = await dream(world)
    expect(second.counts).toMatchObject({ dormant_marked: 1 })
    expect((await memoriesOf(world)).get(fact)?.dormant?.dream_id).toBe(second.id)

    // Rewritten once more: the second run's mark no longer matches the current content, so undoing it counts
    // conflict_skipped and writes no veto.
    await redistillSameVersion(world, fact, { statement: `做过：${DELTA}`, quote: "也没有这一句" })
    const vetoes = (await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes")).rows.length
    expect((await ok<Dream>(await undo(world, second.id))).counts).toMatchObject({ undone: 0, conflict_skipped: 1 })
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes")).rows).toHaveLength(vetoes)
  })
})

describe("continuing after the check limit", () => {
  test("the checkpoint stays on the final state: manual and scheduled runs both continue from it and restart after reaching the end; the watermark is the one from the start of the round", async () => {
    const entries = [
      await writeAndDistill(world, "/notes/one.md", ALPHA, BETA),
      await writeAndDistill(world, "/notes/two.md", GAMMA, DELTA),
      await writeAndDistill(world, "/notes/three.md", "第三份的第一句", "第三份的第二句"),
    ]
    const facts = (await fixture.admin.query<{ id: string }>(
      "SELECT id FROM facts WHERE split_part(id, ':', 2) = ANY($1::text[]) AND status <> 'deleted' ORDER BY id", [entries],
    )).rows.map((row) => row.id)
    expect(facts).toHaveLength(6)
    const tail = facts.at(-1) ?? ""
    await breakQuote(world, tail)

    // The first run checks only 4 facts, and the last one is not among them.
    const first = await startDream(world)
    await runDreams(world, undefined, 4)
    const firstReport = await report(first)
    expect(firstReport.counts).toMatchObject({ checked: 4, remaining: 2, dormant_marked: 0 })
    const stored = await fixture.admin.query<{ cursor: string | null; watermark: string | null }>(
      "SELECT cursor, fact_watermark::text AS watermark FROM memory_dream_runs WHERE id = $1", [first])
    expect(stored.rows[0]?.cursor).toBe(facts[3])

    // No new facts, yet the schedule still queues a run: this cell has unchecked facts.
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(1)
    await runDreams(world, undefined, 4)
    const second = (await fixture.admin.query<{ id: string; cursor: string | null; watermark: string | null }>(
      `SELECT id, cursor, fact_watermark::text AS watermark FROM memory_dream_runs
        WHERE trigger = 'schedule' ORDER BY created_at DESC LIMIT 1`)).rows[0]
    if (second === undefined) throw new Error("no scheduled run")
    expect((await report(second.id)).counts).toMatchObject({ checked: 2, remaining: 0, dormant_marked: 1 })
    expect((await memoriesOf(world)).get(tail)?.dormant?.dream_id).toBe(second.id)
    // Reached the end: the checkpoint is cleared, and the watermark is still the one recorded by the run that started
    // the round.
    expect(second.cursor).toBeNull()
    expect(second.watermark).toBe(stored.rows[0]?.watermark)
    expect(await scheduleDueDreams(fixture.engine.db)).toBe(0)

    // The next run starts from the beginning.
    const third = await startDream(world)
    await runDreams(world, undefined, 4)
    expect((await report(third)).counts).toMatchObject({ checked: 4, remaining: 2, already_dormant: 0 })
  })

  test("when the continuing run fails, the run after it still continues from the last successful checkpoint", async () => {
    await writeAndDistill(world, "/notes/one.md", ALPHA, BETA)
    await writeAndDistill(world, "/notes/two.md", GAMMA, DELTA)
    const first = await startDream(world)
    await runDreams(world, undefined, 3)
    expect((await report(first)).counts).toMatchObject({ checked: 3, remaining: 1 })
    const failing = await startDream(world)
    await runDreams(world, { afterCompute: () => { throw new EngineError("internal_error", 500, "injected") } }, 3)
    expect((await report(failing)).status).toBe("failed")
    const resumed = await startDream(world)
    await runDreams(world, undefined, 3)
    expect((await report(resumed)).counts).toMatchObject({ checked: 1, remaining: 0 })
  })
})
