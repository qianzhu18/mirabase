import { afterEach, describe, expect, test, vi } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { D4_NOMINATE_PAIR_LIMIT, nominateD4Pairs } from "../dreaming/d4-nominate.js"
import { DREAM_JUDGE_PROMPT_VERSION } from "../dreaming/d4-judge.js"
import { insertDreamJudgment } from "../dreaming/proposals.js"
import { sweepFinishedDreamRuns } from "../dreaming/runs-store.js"
import { EngineError } from "../engine-error.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent } from "../ingest/distill-test-support.js"
import { runMemoryDreams } from "../dreaming/index.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"
import {
  answering, D4_ENV, dreamD4, generated, linkEntity, openD4World, scriptedJudge, seedPair, setD4, USAGE,
  type D4World, type ScriptedJudge,
} from "./dreams-d4-test-support.js"
import {
  factIdOf, failureOf, ok, redistillSameVersion, send, TREE_SPACE, TREE_TENANT, undo, writeAndDistill, type Dream,
} from "./dreams-test-support.js"

// Dreaming regression cases: the judge is a stub; routes, key, database and worker are real, and no real model request
// is sent.

const FIRST = "把部署环境切到东京"
const SECOND = "把部署环境切到新加坡"
const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

type Proposal = {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly member_ids: readonly string[]
  readonly plan?: { readonly keep: string; readonly close: readonly string[] }
  readonly evidence?: readonly unknown[]
  readonly times?: readonly unknown[]
}

type Provenance = { readonly sources: readonly { readonly entry_id: string; readonly version_id: string; readonly merged_from?: string; readonly quote?: string }[] }

type D4Report = Dream & { readonly d4?: Readonly<Record<string, unknown>> }

let fixture: ApiKeyFixture
let world: D4World

async function open(judge: ScriptedJudge, env?: Readonly<Record<string, string>>, distiller?: FactExtractor): Promise<void> {
  ({ fixture, world } = await openD4World(judge, env ?? D4_ENV, distiller === undefined ? {} : { distiller }))
  await setD4(world, "propose")
}

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

const encoded = (id: string): string => encodeURIComponent(id)
const approve = (id: string, headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
  send(world, "POST", `/v2/memory/proposals/${id}/approve`, {}, world.admin.token, headers)
// Erasing for good (`mode=erase`): these cases check that nothing physically erased comes back.
const forget = (id: string): Promise<Response> => send(world, "DELETE", `/v2/memories/${encoded(id)}?mode=erase`)

async function openProposals(): Promise<readonly Proposal[]> {
  return (await ok<{ data: readonly Proposal[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data
}

async function storedState(id: string): Promise<{ readonly status: string; readonly review_state: string | null } | undefined> {
  return (await fixture.admin.query<{ status: string; review_state: string | null }>("SELECT status, review_state FROM facts WHERE id = $1", [id])).rows[0]
}

async function inLedger(factId: string): Promise<boolean> {
  return (await fixture.admin.query("SELECT 1 FROM entry_distillations WHERE $1 = ANY(fact_ids)", [factId])).rows.length === 1
}

async function actionStates(dreamId: string): Promise<ReadonlyMap<string, string>> {
  const rows = (await fixture.admin.query<{ fact_id: string; state: string }>(
    "SELECT fact_id, state FROM memory_dream_actions WHERE run_id = $1", [dreamId],
  )).rows
  return new Map(rows.map((row) => [row.fact_id, row.state]))
}

type Seeded = {
  readonly dreamId: string
  readonly proposal: Proposal
  readonly keep: string
  readonly close: string
  readonly keepEntry: string
  readonly closeEntry: string
}

async function seeded(): Promise<Seeded> {
  const pair = await seedPair(world, { first: FIRST, second: SECOND })
  const report = await dreamD4(world)
  const proposal = (await openProposals())[0]
  if (proposal?.plan === undefined) throw new Error("no proposal")
  const keep = proposal.plan.keep
  const close = proposal.plan.close[0] ?? ""
  return {
    dreamId: report.id, proposal, keep, close,
    keepEntry: keep === pair.left ? pair.leftEntry : pair.rightEntry,
    closeEntry: close === pair.left ? pair.leftEntry : pair.rightEntry,
  }
}

/**
 * Redistillation writes a closed fact back: `ingestFacts` rewrites statement and quote under the same id and makes it
 * current again; the ledger has it again and the link remains.
 */
async function rewriteClosedFact(factId: string, statement: string, quote: string): Promise<void> {
  await fixture.admin.query(
    `UPDATE facts SET statement = $2, status = 'active', review_state = NULL,
            sources = jsonb_build_array(jsonb_build_object('rawEventId', split_part(id, ':', 2), 'quote', $3::text))
      WHERE id = $1`,
    [factId, statement, quote],
  )
  await fixture.admin.query(
    "UPDATE entry_distillations SET fact_ids = array_append(fact_ids, $1) WHERE entry_id = split_part($1, ':', 2)",
    [factId],
  )
}

const provenance = async (id: string): Promise<Provenance> => ok<Provenance>(await send(world, "GET", `/v2/memories/${encoded(id)}/provenance`))

describe("whether a merge link still identifies the original row", () => {
  test("the id of close reused by redistillation: provenance does not count it, and forgetting keep neither deletes it nor suppresses the new statement", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    expect((await provenance(s.keep)).sources.some((source) => source.merged_from === s.close)).toBe(true)

    await rewriteClosedFact(s.close, "要做：另一句无关的话", "另一句无关的话")
    expect((await provenance(s.keep)).sources.some((source) => source.merged_from !== undefined)).toBe(false)
    await ok(await forget(s.keep))
    expect(await storedState(s.close)).toEqual({ status: "active", review_state: null })
    expect(await inLedger(s.close)).toBe(true)
    const forgotten = (await fixture.admin.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM fact_suppressions WHERE reason = 'forget' AND scope = $1", [`entry:${s.closeEntry}`],
    )).rows[0]?.count
    expect(forgotten).toBe(0)
  })

  test("the id of keep reused with different content: the old source does not belong to the new keep, and forgetting the new keep does not take it along", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await redistillSameVersion(world, s.keep, { statement: "要做：同一个 id 的新内容" })
    expect((await provenance(s.keep)).sources.some((source) => source.merged_from !== undefined)).toBe(false)
    await ok(await forget(s.keep))
    expect(await storedState(s.close)).toMatchObject({ status: "deleted", review_state: `superseded:dream:${s.dreamId}` })
  })

  test("the version_id of a merged source is the version containing the quote and does not change when the ledger moves to a new version", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    const version = (await fixture.admin.query<{ fact_version_id: string }>("SELECT fact_version_id FROM memory_fact_links")).rows[0]?.fact_version_id
    expect(version).toEqual(expect.any(String))
    await fixture.admin.query("UPDATE entry_distillations SET version_id = 'ver_rewritten' WHERE entry_id = $1", [s.closeEntry])
    const merged = (await provenance(s.keep)).sources.find((source) => source.merged_from === s.close)
    expect(merged?.version_id).toBe(version)
  })
})

/**
 * One quoted sentence distilled into several facts: all sources are the same sentence, the typical `merge` candidate
 * within one entry.
 */
function oneQuoteDistiller(quote: string, statements: readonly string[]): FactExtractor {
  return {
    configured: true,
    extractFacts: (prompt: string): Promise<ExtractionResult> => {
      const event = promptEvent(prompt)
      return Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          memoryFacts: statements.map((statement, index) => ({
            id: `f${String(index + 1)}`, kind: "task", statement, sources: [{ rawEventId: event.id, quote }],
          })),
          episodeRelations: [],
        }),
      })
    },
  }
}

describe("approval does not suppress the kept fact", () => {
  test("same entry and same quote: after approval and redistillation keep and the third fact remain and the closed one does not return", async () => {
    const quote = "把部署环境切到东京"
    const one = "要做：把部署环境切到东京"
    const two = "要做：部署环境切换到东京"
    const three = "要做：确认东京机房的容量"
    await open(answering("same"), undefined, oneQuoteDistiller(quote, [one, two, three]))
    await world.files.write("/notes/one-quote.md", `${quote}。`)
    await processUntilIdle(fixture.engine)
    const entry = (await ok<{ id: string }>(await world.files.get("/notes/one-quote.md", "&view=meta"))).id
    const [f1, f2, f3] = [`distill:${entry}:f1`, `distill:${entry}:f2`, `distill:${entry}:f3`]
    await linkEntity(world, [f1, f2], "部署环境")
    const answered = scriptedJudge((_prompt, _signal, ids) => generated({
      relation: "same", evidence: ids.map((id) => ({ memory_id: id, quote })), times: [],
    }))
    world = { ...world, judge: answered }
    Object.assign(fixture.engine, { dreamJudge: answered })
    await dreamD4(world)
    const proposal = (await openProposals())[0]
    if (proposal?.plan === undefined) throw new Error("no proposal")
    const { keep } = proposal.plan
    const close = proposal.plan.close[0] ?? ""
    await ok(await approve(proposal.id))

    await ok(await send(world, "PATCH", `/v2/entries/${entry}`, { memory_exclude: true }))
    await ok(await send(world, "PATCH", `/v2/entries/${entry}`, { memory_exclude: false }))
    await processUntilIdle(fixture.engine)
    expect(await storedState(keep)).toMatchObject({ status: "active" })
    expect(await inLedger(keep)).toBe(true)
    expect(await storedState(f3)).toMatchObject({ status: "active" })
    expect(await inLedger(f3)).toBe(true)
    expect(await inLedger(close)).toBe(false)
  })

  test("a confirmed sibling turns the approval stale and nothing is closed", async () => {
    await open(answering("same"))
    const s = await seeded()
    const sentence = s.close.includes(FIRST) ? FIRST : SECOND
    const statement = (await fixture.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE id = $1", [s.close])).rows[0]?.statement ?? `要做：${sentence}`
    const third = await writeAndDistill(world, "/notes/third.md", "晨会说了一遍", statement.replace(/^[^：]*：/u, ""))
    const sibling = await factIdOf(world, third, statement)
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [sibling])
    expect(await failureOf(await approve(s.proposal.id))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect(await storedState(s.close)).toMatchObject({ status: "active" })
    expect(await storedState(sibling)).toMatchObject({ status: "active", review_state: "confirmed" })
    expect((await fixture.admin.query<{ state: string }>("SELECT state FROM memory_dream_proposals WHERE id = $1", [s.proposal.id])).rows[0]?.state).toBe("stale")
  })
})

describe("undo does not revive forgotten statements", () => {
  async function withCandidateSibling(): Promise<Seeded & { readonly sibling: string }> {
    const s = await seeded()
    const statement = (await fixture.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE id = $1", [s.close])).rows[0]?.statement ?? ""
    const third = await writeAndDistill(world, "/notes/sibling.md", "晨会说了一遍", statement.replace(/^[^：]*：/u, ""))
    const sibling = await factIdOf(world, third, statement)
    await fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'pending' WHERE id = $1", [sibling])
    await ok(await approve(s.proposal.id))
    expect(await storedState(sibling)).toEqual({ status: "deleted", review_state: `superseded-candidate:dream:${s.dreamId}` })
    return { ...s, sibling }
  }

  test("forgetting a candidate sibling erases the current one too, and undo cannot restore it", async () => {
    await open(answering("same"))
    const s = await withCandidateSibling()
    await ok(await forget(s.sibling))
    expect(await storedState(s.close)).toBeUndefined()
    expect(await storedState(s.sibling)).toBeUndefined()
    await ok(await undo(world, s.dreamId))
    expect(await storedState(s.close)).toBeUndefined()
  })

  test("forgetting the current one erases the candidate sibling too, and it does not come back as a candidate", async () => {
    await open(answering("same"))
    const s = await withCandidateSibling()
    await ok(await forget(s.close))
    expect(await storedState(s.sibling)).toBeUndefined()
    await ok(await undo(world, s.dreamId))
    expect(await storedState(s.sibling)).toBeUndefined()
  })

  test("the fingerprint was already upgraded to forget (the same statement forgotten elsewhere): undo skips it and the fact stays closed", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await fixture.admin.query("UPDATE fact_suppressions SET reason = 'forget' WHERE scope = $1", [`space:${TREE_SPACE}`])
    await ok(await undo(world, s.dreamId))
    expect(await storedState(s.close)).toMatchObject({ status: "deleted", review_state: `superseded:dream:${s.dreamId}` })
    expect(await inLedger(s.close)).toBe(false)
    expect((await actionStates(s.dreamId)).get(s.close)).toBe("conflict_skipped")
  })
})

describe("a merge chain within one run can be undone whole", () => {
  /**
   * Three facts written in the order A, B, C: `keep` is the earlier one, so the proposals are B into A and C into B.
   */
  async function chain(): Promise<{ readonly a: string; readonly b: string; readonly c: string; readonly dreamId: string; readonly byClose: (id: string) => Proposal }> {
    const factOf = async (name: string): Promise<string> =>
      factIdOf(world, await writeAndDistill(world, `/notes/chain-${name}.md`, "晨会过了", `部署方案定为${name}`), `要做：部署方案定为${name}`)
    const a = await factOf("甲")
    const b = await factOf("乙")
    const c = await factOf("丙")
    await linkEntity(world, [a, b, c], "部署方案")
    const report = await dreamD4(world)
    const page = await openProposals()
    return {
      a, b, c, dreamId: report.id,
      byClose: (id) => {
        const found = page.find((proposal) => proposal.plan?.close.includes(id) === true && proposal.member_ids.length === 2 && !(proposal.plan?.keep === a && id === c))
        if (found === undefined) throw new Error(`no proposal closing ${id}`)
        return found
      },
    }
  }

  test("C merged into B and B into A: after undo all three return, the links are deleted and every action is undone", async () => {
    await open(answering("same"))
    const { a, b, c, dreamId, byClose } = await chain()
    await ok(await approve(byClose(c).id))
    await ok(await approve(byClose(b).id))
    expect(await storedState(a)).toMatchObject({ status: "active" })
    expect(await storedState(b)).toMatchObject({ status: "deleted" })
    expect(await storedState(c)).toMatchObject({ status: "deleted" })

    expect(await ok<Dream>(await undo(world, dreamId))).toMatchObject({ counts: { undone: 2, conflict_skipped: 0 } })
    for (const id of [a, b, c]) {
      expect(await storedState(id)).toMatchObject({ status: "active" })
      expect(await inLedger(id)).toBe(true)
    }
    expect((await fixture.admin.query("SELECT 1 FROM memory_fact_links")).rows).toEqual([])
    expect([...(await actionStates(dreamId)).values()]).toEqual(["undone", "undone"])
  })

  test("the later hop cannot be undone (A forgotten): the earlier hop is skipped too and nothing changes", async () => {
    await open(answering("same"))
    const { a, b, c, dreamId, byClose } = await chain()
    await ok(await approve(byClose(c).id))
    await ok(await approve(byClose(b).id))
    await ok(await forget(a))
    await ok(await undo(world, dreamId))
    expect(await storedState(a)).toBeUndefined()
    const states = await actionStates(dreamId)
    expect(states.get(b) ?? "gone").not.toBe("undone")
    expect(states.get(c) ?? "gone").not.toBe("undone")
  })
})

describe("shadows become proposals using the current members", () => {
  test("close became confirmed after the shadow judgment: keep switches to the confirmed one", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    const shadow = await dreamD4(world)
    const judged = (await ok<{ data: readonly { plan?: { keep: string; close: readonly string[] } }[] }>(
      await send(world, "GET", `/v2/memory/dreams/${shadow.id}/judgments?limit=100`),
    )).data[0]
    const close = judged?.plan?.close[0] ?? ""
    expect([pair.left, pair.right]).toContain(close)
    await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [close])
    await setD4(world, "propose")
    const asked = world.judge.prompts.length
    await dreamD4(world)
    expect(world.judge.prompts).toHaveLength(asked)
    const proposal = (await openProposals())[0]
    expect(proposal?.plan?.keep).toBe(close)
  })

  test("a member rewritten after nomination: the content digest no longer matches, counted as stale_skipped with no open proposal", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    const pair = await seedPair(world, { first: FIRST, second: SECOND })
    await dreamD4(world)
    await setD4(world, "propose")
    const report = await dreamD4(world, {
      hooks: { afterD4Nominate: async () => { await redistillSameVersion(world, pair.left, { statement: "要做：提名之后写的新内容" }) } },
    }) as D4Report
    expect(report.d4).toMatchObject({ stale_skipped: 1, proposed: 0 })
    expect(await openProposals()).toEqual([])
  })
})

describe("the cost gate is checked before every model call", () => {
  async function twoPairs(): Promise<void> {
    await seedPair(world, { first: FIRST, second: SECOND, entity: "部署环境", pathPrefix: "/notes/one" })
    await seedPair(world, { first: "把周报发到运营群", second: "把周报发到管理群", entity: "周报", pathPrefix: "/notes/two" })
  }

  test("tenant paused after the first group: the second is not asked and the report says distill_paused", async () => {
    const judge = answering("same")
    const pausing = scriptedJudge(async (prompt, signal, ids) => {
      await fixture.admin.query(
        `INSERT INTO tenant_distill_settings (tenant, paused_until) VALUES ($1, now() + interval '1 day')
         ON CONFLICT (tenant) DO UPDATE SET paused_until = EXCLUDED.paused_until`,
        [TREE_TENANT],
      )
      return judge.judge(prompt, signal).then((result) => result, () => generated({ relation: "unrelated", evidence: ids.map((id) => ({ memory_id: id, quote: "x" })), times: [] }))
    })
    await open(pausing)
    await twoPairs()
    const report = await dreamD4(world) as D4Report
    expect(pausing.prompts).toHaveLength(1)
    expect(report.d4).toMatchObject({ judged: 1, skipped: "distill_paused", remaining: 1 })
  })

  test("Space switched to d4=off after the first group: the second is not asked and the report says space_off", async () => {
    await open(answering("same"))
    await twoPairs()
    const report = await dreamD4(world, {
      hooks: { afterChunk: async () => { if (world.judge.prompts.length === 1) await fixture.admin.query("UPDATE memory_dream_settings SET d4 = 'off'") } },
    }) as D4Report
    expect(world.judge.prompts).toHaveLength(1)
    expect(report.d4).toMatchObject({ judged: 1, skipped: "space_off", remaining: 1 })
  })

  test("retry after a failed persist: spent tokens stay on the books, the second attempt fails the token gate, and model_tokens uses the same accounting", async () => {
    const pricey = { ...USAGE, estimatedTokens: 950 }
    const judge = scriptedJudge((_prompt, _signal, ids) => ({
      kind: "generated", usage: pricey,
      json: JSON.stringify({ relation: "unrelated", evidence: ids.map((id) => ({ memory_id: id, quote: "x" })), times: [] }),
    }))
    await open(judge, { ...D4_ENV, MIRABASE_MEMORY_DREAM_D4_TOKENS_PER_RUN: "1000" })
    await seedPair(world, { first: FIRST, second: SECOND })
    let first = true
    const id = (await ok<{ job_id: string }>(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/memory/dreams`, {}), 202)).job_id
    await runMemoryDreams(fixture.engine, {
      schedule: false,
      hooks: { afterJudge: () => { if (first) { first = false; throw new EngineError("space_busy", 409, "busy", undefined, true) } } },
    })
    await fixture.admin.query("UPDATE memory_dream_runs SET next_run_at = now() WHERE id = $1", [id])
    await runMemoryDreams(fixture.engine, { schedule: false })
    const report = await ok<D4Report>(await send(world, "GET", `/v2/memory/dreams/${id}`))
    expect(judge.prompts).toHaveLength(1)
    expect(report.d4).toMatchObject({ skipped: "token_budget" })
    expect(report.model_tokens).toBe(950)
  })
})

describe("nomination paging", () => {
  test("the head fully occupied by cached pairs: later pairs still get their turn", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND, entity: "部署环境", pathPrefix: "/notes/page-a" })
    await seedPair(world, { first: "把周报发到运营群", second: "把周报发到管理群", entity: "周报", pathPrefix: "/notes/page-b" })
    await seedPair(world, { first: "把灰度比例定成一成", second: "把灰度比例定成两成", entity: "灰度", pathPrefix: "/notes/page-c" })
    const judgedIds = new Set<string>()
    for (let round = 0; round < 3; round += 1) {
      const before = world.judge.prompts.length
      const report = await dreamD4(world, { d4NominateLimit: 1 }) as D4Report
      expect(report.d4).toMatchObject({ nominated: 1 })
      expect(world.judge.prompts).toHaveLength(before + 1)
      judgedIds.add(world.judge.prompts.at(-1) ?? "")
    }
    expect(judgedIds.size).toBe(3)
    // Everything has been judged: the next run is all cache hits and asks nothing.
    const again = await dreamD4(world, { d4NominateLimit: 1 }) as D4Report
    expect(again.d4).toMatchObject({ judged: 0 })
    expect(world.judge.prompts).toHaveLength(3)
  })

  test("the cache key computed in SQL equals contentDigestOf, which the ordering relies on", async () => {
    await open(answering("same"))
    await setD4(world, "shadow")
    await seedPair(world, { first: FIRST, second: SECOND, entity: "部署环境", pathPrefix: "/notes/key-a" })
    await seedPair(world, { first: "把周报发到运营群", second: "把周报发到管理群", entity: "周报", pathPrefix: "/notes/key-b" })
    const scope = { tenant: TREE_TENANT, spaceId: TREE_SPACE, cell: "project" as const }
    const initial = await nominateD4Pairs(fixture.engine.db, scope, DREAM_JUDGE_PROMPT_VERSION, { flipShadow: false })
    expect(initial).toHaveLength(2)
    expect(initial.length).toBeLessThanOrEqual(D4_NOMINATE_PAIR_LIMIT)
    const [head] = initial
    if (head === undefined) throw new Error("no pair")
    await fixture.admin.query(
      `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, status, finished_at) VALUES ($1, 'drm_cached', $2, 'project', 'schedule', 'succeeded', now())`,
      [TREE_TENANT, TREE_SPACE],
    )
    await fixture.engine.db.transaction((tx) => insertDreamJudgment(tx, {
      tenantId: TREE_TENANT, spaceId: TREE_SPACE, cell: "project", dreamRunId: "drm_cached", memberIds: head.ids, entryIds: ["e"],
      memberDigest: head.memberDigestValue, contentDigest: head.contentDigest, signals: head.signals, membersState: [],
      state: "discarded", kind: null, discardReason: "unrelated",
      judgment: { prompt_version: DREAM_JUDGE_PROMPT_VERSION, tokens: 0, cached: false, layer: "decision" },
    }))
    const after = await nominateD4Pairs(fixture.engine.db, scope, DREAM_JUDGE_PROMPT_VERSION, { flipShadow: false, limit: 1 })
    expect(after).toHaveLength(1)
    expect(after[0]?.ids).not.toEqual(head.ids)
  })
})

describe("idempotency receipts store no user text", () => {
  test.each(["approve", "reject"] as const)("%s: the ledger holds no quotes and the replay reads the proposal row; it is 404 once forget erased the proposal", async (action) => {
    await open(answering("same"))
    const s = await seeded()
    const headers = { "idempotency-key": `receipt-${action}` }
    const first = await ok<Proposal>(await send(world, "POST", `/v2/memory/proposals/${s.proposal.id}/${action}`, {}, world.admin.token, headers))
    expect(first.evidence).toBeDefined()
    const stored = (await fixture.admin.query<{ response_body: Readonly<Record<string, unknown>> }>(
      "SELECT response_body FROM cloud_idempotency_ledger WHERE response_body ->> 'id' = $1", [s.proposal.id],
    )).rows[0]?.response_body
    expect(stored).toBeDefined()
    expect(stored).not.toHaveProperty("evidence")
    expect(stored).not.toHaveProperty("times")
    expect(await ok<Proposal>(await send(world, "POST", `/v2/memory/proposals/${s.proposal.id}/${action}`, {}, world.admin.token, headers))).toEqual(first)
    await ok(await forget(s.keep))
    expect(await failureOf(await send(world, "POST", `/v2/memory/proposals/${s.proposal.id}/${action}`, {}, world.admin.token, headers)))
      .toMatchObject({ status: 404 })
  })
})

describe("run retention follows the undo anchor", () => {
  test("ended long ago but approved late: not swept until the approval is also over 90 days old", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await fixture.admin.query("UPDATE memory_dream_runs SET finished_at = now() - interval '91 days' WHERE id = $1", [s.dreamId])
    expect(await sweepFinishedDreamRuns(fixture.engine.db)).toBe(0)
    expect(await ok<Dream>(await send(world, "GET", `/v2/memory/dreams/${s.dreamId}`))).toMatchObject({ id: s.dreamId, undoable: true })
    await fixture.admin.query("UPDATE memory_dream_actions SET created_at = now() - interval '91 days' WHERE run_id = $1", [s.dreamId])
    expect(await sweepFinishedDreamRuns(fixture.engine.db)).toBe(1)
  })
})
