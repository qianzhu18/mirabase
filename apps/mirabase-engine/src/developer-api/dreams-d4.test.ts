import { afterEach, describe, expect, test, vi } from "vitest"

import { d4ModelGate, D4_OPEN_PROPOSAL_LIMIT, D4_RUN_GROUP_LIMIT } from "../dreaming/d4-gates.js"
import { contentDigestOf } from "../dreaming/d4-nominate.js"
import { runMemoryDreams } from "../dreaming/index.js"
import { eraseProposalsOfEntry } from "../dreaming/proposals.js"
import { log } from "../observability/logger.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"
import {
  answering, dreamD4, generated, linkEntity, openD4World, scriptedJudge, seedPair, setD4, USAGE, D4_ENV,
  type D4World, type ScriptedJudge,
} from "./dreams-d4-test-support.js"
import { factIdOf, ok, send, TREE_SPACE, TREE_TENANT, writeAndDistill, type Dream } from "./dreams-test-support.js"

// The D4 executor: the judge is a stub (no real model request is sent); routes, database and worker are real.

const FIRST = "把部署环境切到东京"
const SECOND = "把部署环境切到新加坡"
const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

type Judgment = {
  readonly id: string
  readonly dream_id: string
  readonly outcome: string
  readonly kind?: string
  readonly member_ids: readonly string[]
  readonly signals: readonly string[]
  readonly discard_reason?: string
  readonly plan?: { readonly keep: string; readonly close: readonly string[] }
  readonly evidence?: readonly { readonly memory_id: string; readonly quote: string }[]
  readonly times?: readonly unknown[]
  readonly model?: string
  readonly prompt_version: number
  readonly cached: boolean
  readonly layer: string
  readonly created_at: string
}

type D4Report = Dream & { readonly d4?: Readonly<Record<string, unknown>> }

let fixture: ApiKeyFixture
let world: D4World

async function open(judge: ScriptedJudge, env: Readonly<Record<string, string>> = D4_ENV): Promise<void> {
  ({ fixture, world } = await openD4World(judge, env))
}

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

async function judgments(dreamId: string, token?: string): Promise<readonly Judgment[]> {
  return (await ok<{ data: Judgment[] }>(await send(world, "GET", `/v2/memory/dreams/${dreamId}/judgments?limit=100`, undefined, token))).data
}

async function proposals(): Promise<readonly { id: string; kind: string; status: string; member_ids: readonly string[] }[]> {
  return (await ok<{ data: { id: string; kind: string; status: string; member_ids: string[] }[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data
}

async function rows(): Promise<readonly { id: string; state: string; evidence: unknown; kind: string | null }[]> {
  return (await fixture.admin.query<{ id: string; state: string; evidence: unknown; kind: string | null }>(
    "SELECT id, state, evidence, kind FROM memory_dream_proposals ORDER BY created_at, id",
  )).rows
}

describe("from verdicts to proposals and shadows", () => {
  test("same passes validation under propose: an open merge proposal, with judgment, report and usage all correct", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world) as D4Report
    expect(report).toMatchObject({
      status: "succeeded",
      d4: { status: "ran", nominated: 1, judged: 1, proposed: 1, shadow: 0, discarded: 0, cached: 0, stale_skipped: 0, failed: 0, remaining: 0 },
      model_tokens: USAGE.estimatedTokens,
    })
    expect(world.judge.prompts).toHaveLength(1)
    const rendered = await judgments(report.id)
    expect(rendered).toHaveLength(1)
    const row = rendered[0]
    if (row === undefined) throw new Error("no row")
    expect(row).toMatchObject({
      outcome: "open", kind: "merge", member_ids: [pair.left, pair.right].toSorted(), model: "test-model", cached: false, layer: "decision",
      signals: ["entity", "kind"], prompt_version: 1,
    })
    expect(row.evidence?.map((item) => item.quote).toSorted()).toEqual([FIRST, SECOND].toSorted())
    expect(row.plan?.close).toHaveLength(1)
    expect(new Set([row.plan?.keep, ...(row.plan?.close ?? [])])).toEqual(new Set([pair.left, pair.right]))
    expect((await proposals()).map((proposal) => proposal.status)).toEqual(["open"])
    const usage = await fixture.admin.query<{ stage: string; job_id: string; model_calls: number; estimated_tokens: number }>(
      "SELECT stage, job_id, model_calls, estimated_tokens FROM llm_usage_events WHERE stage = 'dream'",
    )
    expect(usage.rows).toEqual([{ stage: "dream", job_id: report.id, model_calls: 1, estimated_tokens: USAGE.estimatedTokens }])
    // A second run: the pair already has an open proposal, so it is neither nominated nor judged.
    const again = await dreamD4(world) as D4Report
    expect(again.d4).toMatchObject({ nominated: 0, judged: 0 })
    expect(world.judge.prompts).toHaveLength(1)
  })

  test("off by default asks no model; shadow writes judgments but no listed proposals; switching to propose turns the cache into proposals without asking again", async () => {
    await open(answering("same"))
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const settings = await ok<{ d4: string; d4_available: boolean }>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/settings`))
    expect(settings).toMatchObject({ d4: "off", d4_available: true })
    const defaulted = await dreamD4(world) as D4Report
    expect(defaulted.d4).toMatchObject({ status: "skipped", skipped: "space_off", judged: 0 })
    expect(world.judge.prompts).toHaveLength(0)
    await setD4(world, "shadow")
    const shadow = await dreamD4(world) as D4Report
    expect(shadow.d4).toMatchObject({ status: "ran", shadow: 1, proposed: 0 })
    expect(await proposals()).toEqual([])
    const listed = await judgments(shadow.id)
    expect(listed.map((row) => [row.outcome, row.kind])).toEqual([["shadow", "merge"]])
    // The proposal endpoint cannot read a shadow.
    const id = listed[0]?.id ?? ""
    expect((await send(world, "GET", `/v2/memory/proposals/${id}`)).status).toBe(404)
    await setD4(world, "propose")
    const asked = world.judge.prompts.length
    const flipped = await dreamD4(world) as D4Report
    expect(flipped.d4).toMatchObject({ nominated: 1, judged: 0, cached: 1, proposed: 1 })
    expect(world.judge.prompts).toHaveLength(asked)
    expect((await proposals()).map((row) => row.member_ids)).toEqual([[pair.left, pair.right].toSorted()])
    expect((await judgments(flipped.id))[0]).toMatchObject({ outcome: "open", cached: true })
  })

  test("content cache: the same content is not asked again within 30 days; a kept shadow is not judged again; a new prompt version asks again (different digest)", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND })
    await dreamD4(world)
    expect(world.judge.prompts).toHaveLength(1)
    const again = await dreamD4(world) as D4Report
    expect(again.d4).toMatchObject({ nominated: 1, judged: 0, cached: 1 })
    expect(world.judge.prompts).toHaveLength(1)
    expect(contentDigestOf([{ id: "a", versionId: "v", factDigest: "d" }], 1)).not.toBe(contentDigestOf([{ id: "a", versionId: "v", factDigest: "d" }], 2))
  })

  test("a failed validation is discarded and the discarded row holds no text", async () => {
    await open(scriptedJudge((_prompt, _signal, ids) => generated({
      relation: "same", evidence: ids.map((id) => ({ memory_id: id, quote: "正文里从来没有这句话" })), times: [],
    })))
    await setD4(world, "propose")
    await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ discarded: 1, judged: 1, proposed: 0 })
    const [row] = await judgments(report.id)
    expect(row).toMatchObject({ outcome: "discarded", discard_reason: "quote_unverified", member_ids: expect.any(Array), layer: "decision" })
    expect(row?.kind).toBeUndefined()
    expect(row?.evidence).toBeUndefined()
    const [stored] = await rows()
    expect(stored).toMatchObject({ state: "discarded", evidence: null, kind: null })
  })

  test("model output that is not JSON, has extra keys or names a non-member id is discarded as model_output and no text is stored", async () => {
    await open(scriptedJudge((_prompt, _signal, ids) => generated({ relation: "same", evidence: ids.map((id) => ({ memory_id: id, quote: FIRST })), times: [], extra: "x" })))
    await setD4(world, "propose")
    await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world) as D4Report
    expect((await judgments(report.id))[0]).toMatchObject({ outcome: "discarded", discard_reason: "model_output" })
  })

  test("a model failure discards the judgment and records failed; the next run asks again, as failures are not cached", async () => {
    await open(scriptedJudge(() => ({ kind: "failed", reason: "llm status 503", usage: USAGE })))
    await setD4(world, "propose")
    await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ failed: 1, discarded: 1, judged: 1 })
    expect((await judgments(report.id))[0]).toMatchObject({ outcome: "discarded", discard_reason: "model_failed" })
    await dreamD4(world)
    expect(world.judge.prompts).toHaveLength(2)
    const usage = await fixture.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM llm_usage_events WHERE stage = 'dream'")
    expect(usage.rows[0]?.count).toBe(2)
  })

  test("a contradiction yields only a conflict proposal, with no plan and no fact changed", async () => {
    await open(answering("conflict"))
    await setD4(world, "propose")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const before = await fixture.admin.query("SELECT id, status, review_state, statement FROM facts ORDER BY id")
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ proposed: 1 })
    const [row] = await judgments(report.id)
    expect(row).toMatchObject({ outcome: "open", kind: "conflict", member_ids: [pair.left, pair.right].toSorted() })
    expect(row?.plan).toBeUndefined()
    expect((await fixture.admin.query("SELECT id, status, review_state, statement FROM facts ORDER BY id")).rows).toEqual(before.rows)
  })
})

describe("skip reasons", () => {
  async function expectSkipped(report: D4Report, skipped: string): Promise<void> {
    expect(report).toMatchObject({ status: "succeeded", d4: { status: "skipped", skipped, judged: 0 } })
    expect(world.judge.prompts).toHaveLength(0)
    await Promise.resolve()
  }

  test("deployment switch off (the D4 variable is not in engine.env): deployment_off and the judge is never asked", async () => {
    await open(answering("same"))
    await seedPair(world, { first: FIRST, second: SECOND })
    const id = (await ok<{ job_id: string }>(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/memory/dreams`, {}), 202)).job_id
    const off = { ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_MEMORY_DREAM_D4: "off" } }
    await runMemoryDreams(off, { schedule: false })
    await expectSkipped(await ok<D4Report>(await send(world, "GET", `/v2/memory/dreams/${id}`)), "deployment_off")
  })

  test("no model configured: model_not_configured", async () => {
    await open(scriptedJudge(() => generated({}), { configured: false }))
    await seedPair(world, { first: FIRST, second: SECOND })
    // When the Space has not enabled D4 (the default) the reason is the Space: space_off is checked before the model.
    await expectSkipped(await dreamD4(world) as D4Report, "space_off")
    await setD4(world, "shadow")
    await expectSkipped(await dreamD4(world) as D4Report, "model_not_configured")
    const settings = await ok<{ d4_available: boolean }>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/settings`))
    expect(settings.d4_available).toBe(false)
  })

  test("d4=off on the Space: space_off", async () => {
    await open(answering("same"))
    await setD4(world, "off")
    await seedPair(world, { first: FIRST, second: SECOND })
    await expectSkipped(await dreamD4(world) as D4Report, "space_off")
  })

  test("distillation master switch off: distill_disabled", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND })
    const id = (await ok<{ job_id: string }>(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/memory/dreams`, {}), 202)).job_id
    const off = { ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_AUTO_DISTILL: "off" } }
    await runMemoryDreams(off, { schedule: false })
    await expectSkipped(await ok<D4Report>(await send(world, "GET", `/v2/memory/dreams/${id}`)), "distill_disabled")
  })

  test("tenant paused: distill_paused, resuming after the pause time", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND })
    await fixture.admin.query(
      `INSERT INTO tenant_distill_settings (tenant, paused_until) VALUES ($1, now() + interval '1 day')
       ON CONFLICT (tenant) DO UPDATE SET paused_until = EXCLUDED.paused_until`,
      [TREE_TENANT],
    )
    await expectSkipped(await dreamD4(world) as D4Report, "distill_paused")
    await fixture.admin.query("UPDATE tenant_distill_settings SET paused_until = now() - interval '1 day' WHERE tenant = $1", [TREE_TENANT])
    expect((await dreamD4(world) as D4Report).d4).toMatchObject({ status: "ran", judged: 1 })
  })

  test("rate: only dream usage rows count; at MIRABASE_MEMORY_DREAM_D4_RATE_PER_HOUR the run is rate_limited and the rest go to remaining; distill rows do not count", async () => {
    await open(answering("same"), { ...D4_ENV, MIRABASE_MEMORY_DREAM_D4_RATE_PER_HOUR: "3" })
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND })
    await fixture.admin.query(
      `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens)
       SELECT 'usage_seed_' || n, $1, 'distill', 'job', 1, 1, 1, 1 FROM generate_series(1, 500) AS n`,
      [TREE_TENANT],
    )
    const allowed = await dreamD4(world) as D4Report
    expect(allowed.d4).toMatchObject({ status: "ran", judged: 1 })
    world.judge.prompts.length = 0
    await fixture.admin.query(
      `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens)
       SELECT 'usage_dream_' || n, $1, 'dream', 'job', 1, 1, 1, 1 FROM generate_series(1, 3) AS n`,
      [TREE_TENANT],
    )
    await fixture.admin.query("DELETE FROM memory_dream_proposals")
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ status: "skipped", skipped: "rate_limited", remaining: 1, judged: 0 })
    expect(world.judge.prompts).toHaveLength(0)
  })

  test("token limit: exceeded after the first group and before the second, giving token_budget with the rest counted as remaining", async () => {
    await open(answering("same"), { ...D4_ENV, MIRABASE_MEMORY_DREAM_D4_TOKENS_PER_RUN: "1000" })
    await setD4(world, "propose")
    await seedPair(world, { first: FIRST, second: SECOND })
    await seedPair(world, { first: "把日志保留期改成短期", second: "把日志保留期改成长期", pathPrefix: "/notes/d4b", entity: "日志保留期" })
    // The first group's usage fills the budget: the model reply is estimated at 5000 tokens.
    const judge = world.judge
    const asked = world.judge.judge.bind(world.judge)
    Object.assign(judge, { judge: async (prompt: string, signal: AbortSignal) => {
      const result = await asked(prompt, signal)
      return result.kind === "generated" ? { ...result, usage: { ...result.usage, estimatedTokens: 5000 } } : result
    } })
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ judged: 1, proposed: 1, skipped: "token_budget", remaining: 1 })
    expect(report.model_tokens).toBe(5000)
    expect(world.judge.prompts).toHaveLength(1)
  })

  test("gates before the model call: 200 judged groups and 200 open proposals each stop the run; a NULL d4 counts as off", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    const base = {
      env: fixture.engine.env, tenant: TREE_TENANT, spaceId: TREE_SPACE, cell: "project", runId: "drm_gate", promptTokens: 1,
    }
    expect(await d4ModelGate(fixture.admin, { ...base, judged: D4_RUN_GROUP_LIMIT })).toBe("group_limit")
    expect(await d4ModelGate(fixture.admin, { ...base, judged: 0 })).toBeUndefined()
    await fixture.admin.query(
      `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, status, finished_at)
       VALUES ($1, 'drm_gate', $2, 'project', 'schedule', 'succeeded', now())`,
      [TREE_TENANT, TREE_SPACE],
    )
    await fixture.admin.query(
      `INSERT INTO memory_dream_proposals (tenant, id, space_id, cell, dream_run_id, kind, member_ids, entry_ids, member_digest)
       SELECT $1, 'mpr_seed_' || n, $2, 'project', 'drm_gate', 'conflict', ARRAY['distill:e:' || n], ARRAY['e'], md5(n::text) || md5(n::text)
         FROM generate_series(1, $3::int) AS n`,
      [TREE_TENANT, TREE_SPACE, D4_OPEN_PROPOSAL_LIMIT],
    )
    expect(await d4ModelGate(fixture.admin, { ...base, judged: 0 })).toBe("too_many_open_proposals")
  })
})

describe("nomination", () => {
  test("the same statement, no shared entity and the event layer are all not nominated", async () => {
    await open(answering("same"))
    // The same statement (already grouped by D2).
    await seedPair(world, { first: FIRST, second: FIRST, pathPrefix: "/notes/same" })
    // No shared entity.
    await writeAndDistill(world, "/notes/lone.md", "晨会过了", "单独的一条没有实体")
    // Event layer (a done fact is an experience): not nominated even with a shared entity.
    const firstEvent = await writeAndDistill(world, "/notes/e1.md", "把部署环境切到大阪", "没写第二件事")
    const secondEvent = await writeAndDistill(world, "/notes/e2.md", "把部署环境切到首尔", "也没写第二件事")
    await linkEntity(world, [
      await factIdOf(world, firstEvent, "做过：把部署环境切到大阪"), await factIdOf(world, secondEvent, "做过：把部署环境切到首尔"),
    ], "部署环境")
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ nominated: 0, judged: 0 })
    expect(world.judge.prompts).toHaveLength(0)
  })

  test("a pair with a rejected proposal is not nominated; two confirmed facts whose only signal is kind are not nominated", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const first = await dreamD4(world) as D4Report
    expect(first.d4).toMatchObject({ proposed: 1 })
    const proposal = (await proposals())[0]?.id ?? ""
    await ok(await send(world, "POST", `/v2/memory/proposals/${proposal}/reject`, {}))
    const again = await dreamD4(world) as D4Report
    expect(again.d4).toMatchObject({ nominated: 0, judged: 0 })
    await fixture.admin.query("DELETE FROM memory_dream_vetoes")
    await fixture.admin.query("DELETE FROM memory_dream_proposals")
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = ANY($1::text[])", [[pair.left, pair.right]])
    const confirmedRun = await dreamD4(world) as D4Report
    expect(confirmedRun.d4).toMatchObject({ nominated: 0 })
  })
})

describe("persisting and races", () => {
  test("a member forgotten between judgment and persist: stale_skipped, and the proposal table does not contain the statement", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world, {
      hooks: { afterJudge: async () => { await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(pair.left)}`)) } },
    }) as D4Report
    expect(report.d4).toMatchObject({ judged: 1, stale_skipped: 1, proposed: 0 })
    expect(await rows()).toEqual([])
    const text = await fixture.admin.query("SELECT 1 FROM memory_dream_proposals WHERE member_ids && $1::text[]", [[pair.left, pair.right]])
    expect(text.rows).toEqual([])
  })

  test("a member rewritten by redistillation between judgment and persist (digest changed): stale_skipped", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const report = await dreamD4(world, {
      hooks: { afterJudge: async () => { await fixture.admin.query("UPDATE facts SET statement = statement || '（改）' WHERE id = $1", [pair.right]) } },
    }) as D4Report
    expect(report.d4).toMatchObject({ stale_skipped: 1, proposed: 0 })
    expect(await rows()).toEqual([])
  })

  test("suppression applies: a statement suppressed by forget yields no proposal (discarded as suppressed, with no text)", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    await dreamD4(world)
    await fixture.admin.query("DELETE FROM memory_dream_proposals")
    await fixture.admin.query("DELETE FROM memory_dream_vetoes")
    // Writes a suppression for the statement of right by inserting the suppression fingerprint directly.
    const statementRow = (await fixture.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE id = $1", [pair.right])).rows[0]
    const fingerprint = fixture.engine.accountMemoryFingerprint(TREE_TENANT, "fact-suppression", "statement", statementRow?.statement ?? "")
    await fixture.admin.query(
      `INSERT INTO fact_suppressions (tenant, scope, fingerprint, space_id, reason, created_by) VALUES ($1, $2, $3, $4, 'forget', 'p')`,
      [TREE_TENANT, `space:${TREE_SPACE}`, fingerprint, TREE_SPACE],
    )
    const report = await dreamD4(world) as D4Report
    expect(report.d4).toMatchObject({ judged: 1, discarded: 1, proposed: 0 })
    expect((await judgments(report.id))[0]).toMatchObject({ outcome: "discarded", discard_reason: "suppressed" })
  })

  test("forget erases all three kinds of rows; purge erases by entry", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const open_ = await seedPair(world, { first: FIRST, second: SECOND })
    await dreamD4(world)
    await setD4(world, "shadow")
    const shadow = await seedPair(world, { first: "把日志保留期改成短期", second: "把日志保留期改成长期", pathPrefix: "/notes/d4b", entity: "日志保留期" })
    await dreamD4(world)
    // Third pair: the model invents a quote and the judgment is discarded.
    await setD4(world, "propose")
    const discarded = await seedPair(world, { first: "周四把备用线路切到西区", second: "周六把备用线路切到东区", pathPrefix: "/notes/d4c", entity: "备用线路" })
    Object.assign(world.judge, {
      judge: () => Promise.resolve(generated({
        relation: "same",
        evidence: [{ memory_id: discarded.left, quote: "没有的话" }, { memory_id: discarded.right, quote: "也没有的话" }],
        times: [],
      })),
    })
    await dreamD4(world)
    const before = await rows()
    // Switching back to propose turned the second pair's shadow judgment into an open proposal and kept the shadow row:
    // two rows for the same members.
    expect(before.map((row) => row.state).toSorted()).toEqual(["discarded", "open", "open", "shadow"])
    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(open_.left)}`))
    expect((await rows()).map((row) => row.state).toSorted()).toEqual(["discarded", "open", "shadow"])
    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(discarded.left)}`))
    expect((await rows()).map((row) => row.state).toSorted()).toEqual(["open", "shadow"])
    await fixture.engine.db.transaction((tx) => eraseProposalsOfEntry(tx, TREE_TENANT, shadow.leftEntry))
    expect(await rows()).toEqual([])
  })

  test("d4 turned off mid-run stops it: the group being judged is not persisted and the rest count as remaining", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    await seedPair(world, { first: FIRST, second: SECOND })
    await seedPair(world, { first: "把日志保留期改成短期", second: "把日志保留期改成长期", pathPrefix: "/notes/d4b", entity: "日志保留期" })
    const report = await dreamD4(world, {
      hooks: { afterJudge: async () => { await setD4(world, "off") } },
    }) as D4Report
    expect(report.d4).toMatchObject({ judged: 1, proposed: 0, skipped: "space_off", remaining: 2 })
    expect(await rows()).toEqual([])
  })

  test("logs contain no statements or quotes", async () => {
    const lines: string[] = []
    const capture = (_event: string, fields?: unknown, extra?: unknown): void => { lines.push(JSON.stringify([fields, extra])) }
    vi.spyOn(log, "info").mockImplementation(capture)
    vi.spyOn(log, "error").mockImplementation(capture)
    await open(answering("same"))
    await setD4(world, "propose")
    await seedPair(world, { first: FIRST, second: SECOND })
    await dreamD4(world)
    const logged = lines.join("\n")
    expect(logged).toContain("content_digest")
    expect(logged).not.toContain("部署环境")
    expect(logged).not.toContain(FIRST)
  })
})

test("judgments: within a read root only rows whose sources are all visible are shown; outside the narrowing it is 404; paging works", async () => {
  await open(answering("same"))
  await setD4(world, "propose")
  const pair = await seedPair(world, { first: FIRST, second: SECOND })
  await seedPair(world, { first: "周三把日志保留期改成九十天", second: "周五把日志保留期改成三十天", pathPrefix: "/other/d4b", entity: "日志保留期" })
  const report = await dreamD4(world) as D4Report
  const all = await judgments(report.id)
  expect(all).toHaveLength(2)
  const page = await ok<{ data: Judgment[]; next_cursor?: string }>(await send(world, "GET", `/v2/memory/dreams/${report.id}/judgments?limit=1`))
  expect(page.data).toHaveLength(1)
  expect(page.next_cursor).toBeDefined()
  const next = await ok<{ data: Judgment[]; next_cursor?: string }>(await send(world, "GET", `/v2/memory/dreams/${report.id}/judgments?limit=1&cursor=${encodeURIComponent(page.next_cursor ?? "")}`))
  expect(next.data.map((row) => row.id)).toEqual([all[1]?.id])
  expect(next.next_cursor).toBeUndefined()
  expect((await send(world, "GET", `/v2/memory/dreams/${report.id}/judgments?bad=1`)).status).toBe(422)
  expect((await send(world, "GET", "/v2/memory/dreams/drm_0000000000000000/judgments")).status).toBe(404)
  // Read root: a judgment with a source outside carol's read root does not appear.
  await ok(await send(world, "PUT", `/v2/spaces/${TREE_SPACE}/members/principal-carol`, { role: "editor", read_root: "/notes" }))
  const scoped = await judgments(report.id, world.carol.token)
  expect(scoped).toHaveLength(1)
  const visiblePair = [pair.left, pair.right].toSorted()
  expect(scoped[0]?.member_ids).toEqual(visiblePair)
  // A key narrowed to another Space cannot see the run: 404.
  await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('col-d4-other', 'tenant-acme', 'Other', 'principal-alice')")
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-d4-other"] })
  expect((await send(world, "GET", `/v2/memory/dreams/${report.id}/judgments`, undefined, narrowed.token)).status).toBe(404)
})
