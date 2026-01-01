import { afterEach, describe, expect, test, vi } from "vitest"

import { DREAM_SCHEDULE_NEW_FACTS, scheduleDueDreams } from "../dreaming/scheduler.js"
import { D4_OPEN_PROPOSAL_LIMIT } from "../dreaming/d4-gates.js"
import { runMemoryDreams } from "../dreaming/index.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"
import { answering, D4_ENV, dreamD4, generated, openD4World, scriptedJudge, seedPair, setD4, type D4World, type ScriptedJudge } from "./dreams-d4-test-support.js"
import {
  factIdOf, ok, send, SETTINGS, startDream, TREE_SPACE, TREE_TENANT, undo, writeAndDistill, type Dream,
} from "./dreams-test-support.js"

// Dreaming regression cases: the judge is a stub; routes, key, database and worker are real, and no real model request
// is sent.

const FIRST = "把部署环境切到东京"
const SECOND = "把部署环境切到新加坡"
const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`
const MEMORY_FILE = "/.mirabase/memory/MEMORY.md"

type Proposal = {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly plan?: { readonly keep: string; readonly close: readonly string[] }
}

type MemoryView = { readonly id: string; readonly valid_from?: string; readonly valid_to?: string }

type Report = Dream & { readonly d4?: Readonly<Record<string, unknown>> }

let fixture: ApiKeyFixture
let world: D4World

async function open(judge: ScriptedJudge, env: Readonly<Record<string, string>> = D4_ENV): Promise<void> {
  ({ fixture, world } = await openD4World(judge, env))
  await setD4(world, "propose")
}

afterEach(async () => { await fixture.close() })

const encoded = (id: string): string => encodeURIComponent(id)
const approve = (id: string): Promise<Response> => send(world, "POST", `/v2/memory/proposals/${id}/approve`, {})
const read = async (id: string): Promise<MemoryView> => ok<MemoryView>(await send(world, "GET", `/v2/memories/${encoded(id)}`))
const memoryText = async (): Promise<string> => (await world.files.get(MEMORY_FILE)).text()
const confirm = async (id: string): Promise<void> => {
  await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [id])
}

/** The latest claim of this fact, the one `/v2/memories` and `MEMORY.md` read. */
async function latestClaim(factId: string): Promise<{ readonly recorded_to: string | null; readonly valid_to: string | null } | undefined> {
  return (await fixture.admin.query<{ recorded_to: string | null; valid_to: string | null }>(
    "SELECT recorded_to::text, valid_to::text FROM claims WHERE source_fact_id = $1 ORDER BY recorded_from DESC LIMIT 1", [factId],
  )).rows[0]
}

describe("claims are valid again after undo", () => {
  /**
   * Write order decides the direction of a supersession and `pair.right` is written later, so the judge uses it as
   * `newer`. Members in the prompt are sorted by id, so an index cannot be used.
   */
  const newer = { value: "" }

  const answeringLater = (): ScriptedJudge => scriptedJudge((prompt, _signal, ids) => {
    const members = (JSON.parse(prompt) as { members: { id: string; statement: string }[] }).members
    const quoteOf = (id: string): string => (members.find((member) => member.id === id)?.statement ?? "").replace(/^[^：]*：/u, "")
    return generated({ relation: "supersede", newer: newer.value, evidence: ids.map((id) => ({ memory_id: id, quote: quoteOf(id) })), times: [] })
  })

  async function approvedClose(): Promise<{ readonly dreamId: string; readonly close: string }> {
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    newer.value = pair.right
    await confirm(pair.left)
    const report = await dreamD4(world)
    const proposal = (await ok<{ data: readonly Proposal[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
    if (proposal?.plan === undefined) throw new Error(`no proposal: ${JSON.stringify(report)}`)
    const close = proposal.plan.close[0] ?? ""
    if (close !== pair.left) throw new Error("the confirmed fact should be the one replaced")
    await ok(await approve(proposal.id))
    return { dreamId: report.id, close }
  }

  test("undoing an approved supersession: MEMORY.md and /v2/memories are valid again and the latest claim has no valid_to", async () => {
    await open(answeringLater())
    const { dreamId, close } = await approvedClose()
    expect(await memoryText()).not.toContain(FIRST)
    expect(await ok<Dream>(await undo(world, dreamId))).toMatchObject({ counts: { undone: 1, conflict_skipped: 0 } })
    expect(await memoryText()).toContain(FIRST)
    expect((await read(close)).valid_to).toBeUndefined()
    expect(await latestClaim(close)).toEqual({ recorded_to: null, valid_to: null })
  })

  test("undoing a correction: MEMORY.md and /v2/memories are valid again and the latest claim has no valid_to", async () => {
    await open(answering("same"))
    const entry = await writeAndDistill(world, "/notes/correct.md", "迁走了备份磁带", "核对恢复手册")
    const fact = await factIdOf(world, entry, "做过：迁走了备份磁带")
    await confirm(fact)
    expect(await memoryText()).toContain("迁走了备份磁带")
    const replacement = await ok<{ id: string }>(await send(world, "POST", `/v2/memories/${encoded(fact)}/correct`, { text: "另一种说法" }))
    expect(await memoryText()).not.toContain("迁走了备份磁带")
    await ok(await send(world, "POST", `/v2/memories/${replacement.id}/undo`, {}))
    expect(await memoryText()).toContain("迁走了备份磁带")
    expect((await read(fact)).valid_to).toBeUndefined()
    expect(await latestClaim(fact)).toEqual({ recorded_to: null, valid_to: null })
  })

  test("a valid_to set by a human PATCH survives undoing a correction and is not reset to NULL", async () => {
    await open(answering("same"))
    const entry = await writeAndDistill(world, "/notes/patched.md", "迁走了备份磁带", "核对恢复手册")
    const fact = await factIdOf(world, entry, "做过：迁走了备份磁带")
    await confirm(fact)
    const validTo = "2031-01-02T03:04:05.000Z"
    await ok(await send(world, "PATCH", `/v2/memories/${encoded(fact)}`, { valid_to: validTo }))
    const replacement = await ok<{ id: string }>(await send(world, "POST", `/v2/memories/${encoded(fact)}/correct`, { text: "另一种说法" }))
    await ok(await send(world, "POST", `/v2/memories/${replacement.id}/undo`, {}))
    expect(new Date((await read(fact)).valid_to ?? 0).toISOString()).toBe(validTo)
  })
})

describe("the open limit when shadows become proposals", () => {
  test("200 open proposals already in the cell: conversion stops with too_many_open_proposals and the model is not asked", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND })
    const shadow = await dreamD4(world) as Report
    expect(shadow.d4).toMatchObject({ status: "ran", shadow: 1 })
    await setD4(world, "propose")
    await fixture.admin.query(
      `INSERT INTO memory_dream_proposals (tenant, id, space_id, cell, dream_run_id, kind, member_ids, entry_ids, member_digest)
       SELECT $1, 'mpr_seed_' || n, $2, 'project', $3, 'conflict', ARRAY['distill:e:' || n], ARRAY['e'], md5(n::text) || md5(n::text)
         FROM generate_series(1, $4::int) AS n`,
      [TREE_TENANT, TREE_SPACE, shadow.id, D4_OPEN_PROPOSAL_LIMIT],
    )
    const asked = world.judge.prompts.length
    const flipped = await dreamD4(world) as Report
    expect(flipped.d4).toMatchObject({ skipped: "too_many_open_proposals", proposed: 0, remaining: 1 })
    expect(world.judge.prompts).toHaveLength(asked)
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_proposals WHERE dream_run_id = $1 AND state = 'open'", [flipped.id])).rows).toEqual([])
  })
})

describe("MEMORY.md order ignores served", () => {
  test("a retrieval hit does not reorder, renumber [mN] or change the ETag; only a content change does", async () => {
    await open(answering("same"))
    const a = await writeAndDistill(world, "/notes/a.md", "迁走了备份磁带", "核对恢复手册")
    const b = await writeAndDistill(world, "/notes/b.md", "换掉了机房的空调", "约维保来巡检")
    const older = await factIdOf(world, a, "做过：迁走了备份磁带")
    const newer = await factIdOf(world, b, "做过：换掉了机房的空调")
    await confirm(older)
    await confirm(newer)
    await fixture.admin.query("UPDATE facts SET created_at = now() - interval '2 days' WHERE id = $1", [older])
    const etagOf = async (): Promise<string | null> => (await world.files.get(MEMORY_FILE)).headers.get("etag")
    const before = await memoryText()
    const etag = await etagOf()
    expect(before.indexOf("换掉了机房的空调")).toBeLessThan(before.indexOf("迁走了备份磁带"))
    await fixture.admin.query(
      `INSERT INTO memory_served (tenant, fact_id, space_id, served_count, last_served_at) VALUES ($1, $2, $3, 1000, now())
       ON CONFLICT (tenant, fact_id) DO UPDATE SET served_count = 1000`,
      [TREE_TENANT, older, TREE_SPACE],
    )
    expect(await memoryText()).toBe(before)
    expect(await etagOf()).toBe(etag)
  })
})

describe("new facts for scheduling exclude deleted entries and agent_profile", () => {
  async function dueWith(change: string, params: readonly unknown[]): Promise<number> {
    await open(answering("same"))
    const live = await writeAndDistill(world, "/notes/live.md", "迁走了备份磁带", "核对恢复手册")
    const other = await writeAndDistill(world, "/notes/other.md", "换掉了机房的空调", "约维保来巡检")
    await fixture.admin.query(
      `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, status, started_at, finished_at, fact_watermark)
       VALUES ($1, 'drm_seed', $2, 'project', 'schedule', 'succeeded', now(), now(), now() - interval '1 hour')`,
      [TREE_TENANT, TREE_SPACE],
    )
    await fixture.admin.query("UPDATE entry_distillations SET distilled_at = now() - interval '2 hours' WHERE entry_id = $1", [live])
    await fixture.admin.query(
      "UPDATE entry_distillations SET distilled_at = now(), fact_ids = ARRAY(SELECT 'distill:x:' || n FROM generate_series(1, $2::int) AS n) WHERE entry_id = $1",
      [other, DREAM_SCHEDULE_NEW_FACTS + 10],
    )
    await fixture.admin.query(change, [other, ...params])
    return scheduleDueDreams(fixture.engine.db)
  }

  test("enough new facts from live entries: due (control)", async () => {
    expect(await dueWith("SELECT $1::text", [])).toBe(1)
  })

  test("a deleted entry: not due", async () => {
    expect(await dueWith("UPDATE entries SET deleted = TRUE WHERE id = $1", [])).toBe(0)
  })

  test("an agent_profile entry: not due", async () => {
    expect(await dueWith("UPDATE entries SET source_type = 'agent_profile' WHERE id = $1", [])).toBe(0)
  })
})

describe("compute steps renew the lease too", () => {
  async function renewedDuring(hooksFor: (renewed: () => Promise<void>) => NonNullable<Parameters<typeof runMemoryDreams>[1]>): Promise<void> {
    await open(answering("same"))
    await writeAndDistill(world, "/notes/one.md", "迁走了备份磁带", "核对恢复手册")
    const id = await startDream(world)
    const leaseOf = async (): Promise<string | null | undefined> => (await fixture.admin.query<{ lease_expires_at: string | null }>(
      "SELECT lease_expires_at::text FROM memory_dream_runs WHERE id = $1", [id],
    )).rows[0]?.lease_expires_at
    const seen: (string | null | undefined)[] = []
    const renewed = async (): Promise<void> => {
      const before = await leaseOf()
      seen.push(before)
      await vi.waitFor(async () => { expect(await leaseOf()).not.toBe(before) }, { timeout: 3_000, interval: 20 })
    }
    await runMemoryDreams(fixture.engine, { schedule: false, d4HeartbeatMs: 10, ...hooksFor(renewed) })
    expect(seen.length).toBeGreaterThan(0)
    const report = await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${id}`))
    expect(report.status).toBe("succeeded")
  }

  test("D1 compute step", async () => {
    await renewedDuring((renewed) => ({ hooks: { afterCompute: renewed } }))
  })

  test("dormancy compute step", async () => {
    await renewedDuring((renewed) => ({ hooks: { afterDormancyCompute: renewed } }))
  })
})

describe("Space turned off mid-run: graceful stop", () => {
  async function turnOff(): Promise<void> {
    await ok(await send(world, "PATCH", SETTINGS, { memory_dreaming: "off" }))
  }

  test("dormancy phase: this chunk writes no marks, the run is succeeded and d4.skipped=space_off", async () => {
    await open(answering("same"))
    const entry = await writeAndDistill(world, "/notes/one.md", "迁走了备份磁带", "核对恢复手册")
    const fact = await factIdOf(world, entry, "做过：迁走了备份磁带")
    await fixture.admin.query("UPDATE facts SET created_at = now() - interval '100 days' WHERE id = $1", [fact])
    await fixture.admin.query("UPDATE entry_distillations SET distilled_at = now() - interval '100 days' WHERE entry_id = $1", [entry])
    await ok(await send(world, "PATCH", SETTINGS, { dormancy: "apply" }))
    const id = await startDream(world)
    await runMemoryDreams(fixture.engine, { schedule: false, dormancyKeep: 0, hooks: { afterDormancyCompute: turnOff } })
    const report = await ok<Report>(await send(world, "GET", `/v2/memory/dreams/${id}`))
    expect(report).toMatchObject({ status: "succeeded", d4: { status: "skipped", skipped: "space_off" } })
    expect(report.error).toBeUndefined()
    expect((await fixture.admin.query("SELECT 1 FROM memory_fact_marks")).rows).toEqual([])
  })

  test("turned off after the D4 judgment and before persist: the group is dropped, no proposal is written, d4.skipped=space_off and the run is succeeded", async () => {
    await open(answering("same"))
    await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world, { hooks: { afterJudge: turnOff } }) as Report
    expect(report).toMatchObject({ status: "succeeded", d4: { skipped: "space_off", proposed: 0 } })
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_proposals")).rows).toEqual([])
  })

  test("stopped at the first D1 chunk: the final state keeps the D1 checkpoint and no watermark, and the next run after re-enabling continues the check", async () => {
    await open(answering("same"))
    await writeAndDistill(world, "/notes/one.md", "迁走了备份磁带", "核对恢复手册")
    const first = await startDream(world)
    await runMemoryDreams(fixture.engine, { schedule: false, hooks: { afterCompute: turnOff } })
    expect(await ok<Report>(await send(world, "GET", `/v2/memory/dreams/${first}`))).toMatchObject({ status: "succeeded" })
    expect((await fixture.admin.query<{ fact_watermark: string | null; checked: number | null }>(
      "SELECT fact_watermark::text AS fact_watermark, (counts ->> 'checked')::int AS checked FROM memory_dream_runs WHERE id = $1", [first],
    )).rows[0]).toEqual({ fact_watermark: null, checked: null })
    await ok(await send(world, "PATCH", SETTINGS, { memory_dreaming: "propose" }))
    const second = await startDream(world)
    await runMemoryDreams(fixture.engine, { schedule: false })
    expect(await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${second}`))).toMatchObject({ status: "succeeded", counts: { checked: 2 } })
  })
})

describe("the 1000-item dormancy limit across resumed runs", () => {
  test("items whose re-check fails count toward the limit: no overcount after a crash and resume", async () => {
    await open(answering("same"))
    const batches = ["甲", "乙", "丙", "丁", "戊"]
    const entries: string[] = []
    const distilled: string[] = []
    for (const batch of batches) {
      const entry = await writeAndDistill(world, `/notes/n${batch}.md`, `迁走了${batch}批备份磁带`, `核对${batch}批恢复手册`)
      entries.push(entry)
      distilled.push(await factIdOf(world, entry, `做过：迁走了${batch}批备份磁带`))
    }
    const facts = distilled.toSorted()
    await fixture.admin.query("UPDATE facts SET created_at = now() - interval '100 days' WHERE id = ANY($1::text[])", [facts])
    await fixture.admin.query("UPDATE entry_distillations SET distilled_at = now() - interval '100 days' WHERE entry_id = ANY($1::text[])", [entries])
    for (let index = 0; index < 2; index += 1) {
      await fixture.admin.query(
        `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, status, started_at, finished_at)
         VALUES ($1, $2, $3, 'project', 'schedule', 'succeeded', now() - interval '1 hour', now() - interval '1 hour')`,
        [TREE_TENANT, `drm_prior_${String(index)}`, TREE_SPACE],
      )
    }
    // The first chunk counts 2 items: the first is read before persist (its re-check fails, stale) and the second is
    // persisted as reported.
    const id = await startDream(world)
    let dormancyChunks = 0
    await expect(runMemoryDreams(fixture.engine, {
      schedule: false, dormancyKeep: 0, dormancyLimits: { chunk: 2, run: 3 },
      hooks: {
        afterDormancyCompute: async () => {
          dormancyChunks += 1
          if (dormancyChunks === 1) await ok(await send(world, "GET", `/v2/memories/${encodeURIComponent(facts[0] ?? "")}`))
        },
        afterChunk: () => { if (dormancyChunks === 1) throw new Error("crash after the first dormancy chunk") },
      },
    })).rejects.toThrow("crash after the first dormancy chunk")
    expect((await fixture.admin.query<{ handled: number; candidates: number }>(
      "SELECT (counts ->> 'dormancy_handled')::int AS handled, (counts ->> 'dormancy_candidates')::int AS candidates FROM memory_dream_runs WHERE id = $1", [id],
    )).rows[0]).toEqual({ handled: 2, candidates: 1 })

    await fixture.admin.query("UPDATE memory_dream_runs SET next_run_at = now() WHERE id = $1", [id])
    await runMemoryDreams(fixture.engine, { schedule: false, dormancyKeep: 0, dormancyLimits: { chunk: 2, run: 3 } })
    const reported = (await fixture.admin.query("SELECT 1 FROM memory_dream_actions WHERE run_id = $1 AND reason = 'unused'", [id])).rows
    // Of the limit of 3 counted items, the first attempt used 2 (including the stale one), so the resumed run can count
    // only 1 more.
    expect(reported).toHaveLength(2)
  })
})
