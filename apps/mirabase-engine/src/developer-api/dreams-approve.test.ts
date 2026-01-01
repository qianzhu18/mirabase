import { afterEach, describe, expect, test, vi } from "vitest"

import { factDigestSql } from "../dreaming/marks.js"
import { insertDreamProposal } from "../dreaming/proposals.js"
import { sweepDanglingDreamState } from "../dreaming/runs-store.js"
import { processUntilIdle } from "../ingest.js"
import { buildEvidenceLedger, parseQueryIntent } from "../recall/evidence-ledger.js"
import type { ChunkHit } from "../recall/chunk-hit.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"
import {
  answering, D4_ENV, dreamD4, generated, openD4World, scriptedJudge, seedPair, setD4, type D4World, type ScriptedJudge,
} from "./dreams-d4-test-support.js"
import { failureOf, factIdOf, MEMBERS, ok, send, undo, writeAndDistill, TREE_SPACE, TREE_TENANT, type Dream } from "./dreams-test-support.js"

// Dreaming, approving proposals. The judge is a stub; routes, key, database and worker are real.

const FIRST = "把部署环境切到东京"
const SECOND = "把部署环境切到新加坡"
const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`
const MEMORY_FILE = "/.mirabase/memory/MEMORY.md"
const RECENT_FILE = "/.mirabase/memory/RECENT.md"

type Proposal = {
  readonly id: string
  readonly kind: string
  readonly status: string
  readonly member_ids: readonly string[]
  readonly plan?: { readonly keep: string; readonly close: readonly string[] }
  readonly reviewed_by_principal_id?: string
  readonly closed_at?: string
}

type Memory = {
  readonly id: string
  readonly status: string
  readonly text: string
  readonly pending_proposals?: readonly string[]
  readonly sources?: readonly { readonly memory_id: string }[]
}

type Provenance = {
  readonly sources: readonly { readonly entry_id: string; readonly quote?: string; readonly merged_from?: string }[]
}

type Action = {
  readonly seq: number
  readonly memory_id: string
  readonly action: string
  readonly reason: string
  readonly state: string
  readonly proposal_id?: string
  readonly target_memory_id?: string
}

type Report = Dream & { readonly d4?: Readonly<Record<string, unknown>> }

let fixture: ApiKeyFixture
let world: D4World

/**
 * The `newer` of a supersession must match write order, while the prompt lists members sorted by id, so the stub
 * answers with the one written later.
 */
const newerId = { value: "" }

function answeringLater(): ScriptedJudge {
  return scriptedJudge((prompt, _signal, ids) => {
    const members = (JSON.parse(prompt) as { members: { id: string; statement: string }[] }).members
    const quoteOf = (id: string): string => (members.find((member) => member.id === id)?.statement ?? "").replace(/^[^：]*：/u, "")
    return generated({ relation: "supersede", newer: newerId.value, evidence: ids.map((id) => ({ memory_id: id, quote: quoteOf(id) })), times: [] })
  })
}

async function open(judge: ScriptedJudge): Promise<void> {
  ({ fixture, world } = await openD4World(judge, D4_ENV))
  await setD4(world, "propose")
}

afterEach(async () => {
  vi.restoreAllMocks()
  await fixture.close()
})

const encoded = (id: string): string => encodeURIComponent(id)
const approve = (id: string, token: string = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
  send(world, "POST", `/v2/memory/proposals/${id}/approve`, {}, token, headers)
// Erasing for good (`mode=erase`, what `DELETE` did before 2026-11-29): these cases check physical deletion and suppression.
const forget = (id: string): Promise<Response> => send(world, "DELETE", `/v2/memories/${encoded(id)}?mode=erase`)
const correct = (id: string, text: string): Promise<Response> => send(world, "POST", `/v2/memories/${encoded(id)}/correct`, { text })
const read = async (id: string): Promise<Memory> => ok<Memory>(await send(world, "GET", `/v2/memories/${encoded(id)}`))

async function listed(status?: string): Promise<readonly Memory[]> {
  const query = status === undefined ? "" : `&status=${status}`
  return (await ok<{ data: readonly Memory[] }>(await send(world, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100${query}`))).data
}

async function rowExists(id: string): Promise<boolean> {
  return (await fixture.admin.query("SELECT 1 FROM facts WHERE id = $1", [id])).rows.length === 1
}

async function storedState(id: string): Promise<{ readonly status: string; readonly review_state: string | null } | undefined> {
  return (await fixture.admin.query<{ status: string; review_state: string | null }>("SELECT status, review_state FROM facts WHERE id = $1", [id])).rows[0]
}

async function inLedger(factId: string, entryId: string): Promise<boolean> {
  return (await fixture.admin.query("SELECT 1 FROM entry_distillations WHERE entry_id = $1 AND $2 = ANY(fact_ids)", [entryId, factId])).rows.length === 1
}

async function suppressionReasons(): Promise<readonly string[]> {
  return (await fixture.admin.query<{ reason: string }>("SELECT reason FROM fact_suppressions ORDER BY scope, fingerprint")).rows.map((row) => row.reason)
}

async function links(): Promise<readonly { readonly fact_id: string; readonly target_fact_id: string; readonly kind: string; readonly dream_run_id: string; readonly proposal_id: string }[]> {
  return (await fixture.admin.query<{ fact_id: string; target_fact_id: string; kind: string; dream_run_id: string; proposal_id: string }>(
    "SELECT fact_id, target_fact_id, kind, dream_run_id, proposal_id FROM memory_fact_links ORDER BY fact_id",
  )).rows
}

async function actions(dreamId: string, token?: string): Promise<readonly Action[]> {
  return (await ok<{ data: readonly Action[] }>(await send(world, "GET", `/v2/memory/dreams/${dreamId}/actions?limit=100`, undefined, token))).data
}

const report = async (dreamId: string): Promise<Report> => ok<Report>(await send(world, "GET", `/v2/memory/dreams/${dreamId}`))

async function proposalRead(id: string): Promise<Proposal> {
  return ok<Proposal>(await send(world, "GET", `/v2/memory/proposals/${id}`))
}

async function audit(action: string): Promise<number> {
  return (await fixture.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM access_events WHERE action = $1", [action])).rows[0]?.count ?? 0
}

type Seeded = {
  readonly left: string
  readonly right: string
  readonly leftEntry: string
  readonly rightEntry: string
  readonly dreamId: string
  readonly proposal: Proposal
  readonly keep: string
  readonly close: string
  readonly closeEntry: string
  readonly keepEntry: string
}

/** Seeds a pair of facts, runs once and returns the `open` proposal. */
async function seeded(options: { readonly before?: (pair: { left: string; right: string; leftEntry: string; rightEntry: string }) => Promise<void> } = {}): Promise<Seeded> {
  const pair = await seedPair(world, { first: FIRST, second: SECOND })
  await options.before?.(pair)
  const dreamReport = await dreamD4(world)
  const page = await ok<{ data: readonly Proposal[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))
  const proposal = page.data[0]
  if (proposal?.plan === undefined) throw new Error(`no proposal: ${JSON.stringify(dreamReport)}`)
  const keep = proposal.plan.keep
  const close = proposal.plan.close[0] ?? ""
  return {
    ...pair, dreamId: dreamReport.id, proposal, keep, close,
    closeEntry: close === pair.left ? pair.leftEntry : pair.rightEntry,
    keepEntry: keep === pair.left ? pair.leftEntry : pair.rightEntry,
  }
}

const statementOf = (factId: string, s: Seeded): string => `要做：${factId === s.left ? FIRST : SECOND}`

/** Marks a fact as confirmed before the run, so the snapshot contains it as such. */
async function confirmFact(factId: string): Promise<void> {
  await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = $1", [factId])
}

/**
 * The model is asked again only when the ledger entry is gone: republishing unchanged content is stopped by the
 * fingerprint.
 */
async function redistill(entryId: string): Promise<void> {
  await ok(await send(world, "PATCH", `/v2/entries/${entryId}`, { memory_exclude: true }))
  await ok(await send(world, "PATCH", `/v2/entries/${entryId}`, { memory_exclude: false }))
  await processUntilIdle(fixture.engine)
}

async function memoryFile(): Promise<{ readonly text: string; readonly etag: string | null }> {
  const response = await world.files.get(MEMORY_FILE)
  expect(response.status).toBe(200)
  return { text: await response.text(), etag: response.headers.get("etag") }
}

async function servedCount(factId: string): Promise<number> {
  return (await fixture.admin.query<{ served_count: number }>("SELECT served_count FROM memory_served WHERE fact_id = $1", [factId])).rows[0]?.served_count ?? 0
}

describe("approval effects", () => {
  test("merge: closes the non-keep fact; the proposal is approved, suppressions are written, the ledger entry removed, link, action and audit recorded, and an idempotent replay gives the same response", async () => {
    await open(answering("same"))
    const s = await seeded()
    const headers = { "idempotency-key": "approve-1" }
    const approved = await ok<Proposal>(await approve(s.proposal.id, world.admin.token, headers))
    expect(approved).toMatchObject({ id: s.proposal.id, status: "approved", reviewed_by_principal_id: "principal-alice" })
    expect(approved.closed_at).toBeDefined()
    expect(await ok<Proposal>(await approve(s.proposal.id, world.admin.token, headers))).toEqual(approved)
    expect(await failureOf(await approve(s.proposal.id))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect(await audit("memory.proposal.approve")).toBe(1)

    expect(await storedState(s.close)).toEqual({ status: "deleted", review_state: `superseded:dream:${s.dreamId}` })
    expect(await storedState(s.keep)).toEqual({ status: "active", review_state: null })
    expect(await inLedger(s.close, s.closeEntry)).toBe(false)
    expect(await inLedger(s.keep, s.keepEntry)).toBe(true)
    // The same suppression as a correction: one statement row for the Space, and one statement row and one quote row
    // for the entry.
    expect(await suppressionReasons()).toEqual(["correct", "correct", "correct"])
    expect(await links()).toEqual([{ fact_id: s.close, target_fact_id: s.keep, kind: "merge", dream_run_id: s.dreamId, proposal_id: s.proposal.id }])

    const landed = await actions(s.dreamId)
    expect(landed).toEqual([expect.objectContaining({
      memory_id: s.close, action: "merge", reason: "proposal", state: "applied", proposal_id: s.proposal.id, target_memory_id: s.keep,
    })])
    const raw = await fixture.admin.query<{ version_id: string; fact_digest: string; target_version_id: string; target_digest: string; review_state_at: string | null }>(
      "SELECT version_id, fact_digest, target_version_id, target_digest, review_state_at FROM memory_dream_actions WHERE action = 'merge'",
    )
    expect(raw.rows[0]?.review_state_at).toBeNull()
    expect(raw.rows[0]?.fact_digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(raw.rows[0]?.target_digest).toMatch(/^[0-9a-f]{64}$/u)
    expect((await report(s.dreamId)).counts).toMatchObject({ merged: 1 })
    expect((await report(s.dreamId)).undoable).toBe(true)
  })

  test("reader views: /v2/memories reports superseded and the default list omits it; provenance has merged_from; retrieval no longer routes it; the evidence ledger treats it as withdrawn", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await send(world, "POST", "/v2/retrieval/search", { query: "部署环境", include: ["memory"] }))
    expect(await servedCount(s.close)).toBeGreaterThan(0)
    await ok(await approve(s.proposal.id))

    expect((await read(s.close)).status).toBe("superseded")
    expect((await read(s.keep)).status).toBe("confirmed")
    expect((await listed()).map((memory) => memory.id)).not.toContain(s.close)
    expect((await listed("superseded")).map((memory) => memory.id)).toEqual([s.close])

    const provenance = await ok<Provenance>(await send(world, "GET", `/v2/memories/${encoded(s.keep)}/provenance`))
    const merged = provenance.sources.filter((source) => source.merged_from !== undefined)
    expect(merged).toEqual([expect.objectContaining({ entry_id: s.closeEntry, merged_from: s.close, quote: statementOf(s.close, s).replace(/^要做：/u, "") })])
    expect(provenance.sources.some((source) => source.merged_from === undefined && source.entry_id === s.keepEntry)).toBe(true)

    // Reading by id also records a served event, so the count is taken here.
    const servedBefore = await servedCount(s.close)
    await ok(await send(world, "POST", "/v2/retrieval/search", { query: "部署环境", include: ["memory"] }))
    expect(await servedCount(s.close)).toBe(servedBefore)

    const closed = (await fixture.admin.query<{ recorded_to: string | null; valid_to: string | null }>(
      "SELECT recorded_to::text, valid_to::text FROM claims WHERE source_fact_id = $1", [s.close],
    )).rows
    expect(closed.length).toBeGreaterThan(0)
    for (const claim of closed) expect(claim.recorded_to).not.toBeNull()
    const hit: ChunkHit = {
      chunk_id: "chk_close", entry_id: s.closeEntry, version_id: "ver", seq: 0, text: "候选", title: null, source_type: "api", source_id: null,
      space_id: null, tier: "memory", content_role: null, user_relation: null, relation_reason: null, score: 0.5,
      projection: { kind: "fact", fact_id: s.close, statement: "候选" },
    }
    const ledger = await buildEvidenceLedger(fixture.admin, TREE_TENANT, parseQueryIntent("最近的记录"), [hit])
    expect(ledger.qualifying).toEqual([])
    expect(ledger.excluded.map((item) => item.reason)).toEqual(["stale_or_superseded"])

    // The list and `?status=superseded` work as usual under D2 grouping.
    const superseded = (await listed("superseded"))[0]
    expect(superseded?.sources).toEqual([{ memory_id: s.close, entry_id: s.closeEntry }])
  })

  test("supersede: MEMORY.md loses the line and its ETag changes; RECENT.md omits it too; a confirmed old fact can be superseded as well", async () => {
    await open(answeringLater())
    const s = await seeded({ before: async (pair) => { newerId.value = pair.right; await confirmFact(pair.left) } })
    expect(s.close).toBe(s.left)
    expect(s.proposal.kind).toBe("supersede")
    const before = await memoryFile()
    expect(before.text).toContain(FIRST)
    expect(await (await world.files.get(RECENT_FILE)).text()).toContain(FIRST)
    await ok(await approve(s.proposal.id))
    const after = await memoryFile()
    expect(after.text).not.toContain(FIRST)
    expect(after.etag).not.toBe(before.etag)
    expect(await (await world.files.get(RECENT_FILE)).text()).not.toContain(FIRST)
    expect(await storedState(s.close)).toEqual({ status: "deleted", review_state: `superseded:dream:${s.dreamId}` })
    expect(await links()).toEqual([expect.objectContaining({ fact_id: s.close, target_fact_id: s.keep, kind: "supersede" })])
    expect((await report(s.dreamId)).counts).toMatchObject({ superseded: 1 })
    // Superseding is not merging: the provenance has no quote from the old fact.
    const provenance = await ok<Provenance>(await send(world, "GET", `/v2/memories/${encoded(s.keep)}/provenance`))
    expect(provenance.sources.every((source) => source.merged_from === undefined)).toBe(true)
  })

  test("siblings with the same statement close together: one link and one action each, and undo restores them all; siblings of keep are untouched", async () => {
    newerId.value = ""
    await open(answeringLater())
    // Write order decides the direction of a supersession, so close is always the earlier statement (FIRST). A third
    // file says the same statement, without an entity mention, so it is not nominated.
    let copyEntry = ""
    const s = await seeded({
      before: async (pair) => {
        newerId.value = pair.right
        copyEntry = await writeAndDistill(world, "/notes/d4-copy.md", "午后过了一遍排期", FIRST)
      },
    })
    expect(s.close).toBe(s.left)
    const copy = await factIdOf(world, copyEntry, `要做：${FIRST}`)
    await ok(await approve(s.proposal.id))
    expect(await storedState(copy)).toEqual({ status: "deleted", review_state: `superseded:dream:${s.dreamId}` })
    expect(await inLedger(copy, copyEntry)).toBe(false)
    expect((await links()).map((link) => link.fact_id).toSorted()).toEqual([s.close, copy].toSorted())
    expect((await actions(s.dreamId)).length).toBe(2)
    expect((await report(s.dreamId)).counts).toMatchObject({ superseded: 2 })
    expect(await ok<Dream>(await undo(world, s.dreamId))).toMatchObject({ counts: { undone: 2, conflict_skipped: 0 } })
    expect(await storedState(copy)).toEqual({ status: "active", review_state: null })
    expect(await storedState(s.close)).toEqual({ status: "active", review_state: null })
    expect(await inLedger(copy, copyEntry)).toBe(true)
    expect(await suppressionReasons()).toEqual([])
  })

  test("redistilling the same entry (ledger cleared, model returns the same statement) does not write the closed fact back", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await redistill(s.closeEntry)
    const statement = statementOf(s.close, s)
    const live = await fixture.admin.query("SELECT 1 FROM facts WHERE statement = $1 AND status = 'active'", [statement])
    expect(live.rows).toEqual([])
    expect(await storedState(s.keep)).toEqual({ status: "active", review_state: null })
  })
})

describe("criteria and stale", () => {
  test("conflict is 422, the proposal stays open and nothing is written", async () => {
    await open(answering("conflict"))
    const s = await seedPair(world, { first: FIRST, second: SECOND })
    await dreamD4(world)
    const page = await ok<{ data: readonly Proposal[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))
    const proposal = page.data[0]
    if (proposal === undefined) throw new Error("no proposal")
    expect(proposal.kind).toBe("conflict")
    expect(await failureOf(await approve(proposal.id))).toMatchObject({ status: 422, code: "validation_error", field: "proposal_id" })
    expect((await proposalRead(proposal.id)).status).toBe("open")
    expect(await storedState(s.left)).toEqual({ status: "active", review_state: null })
    expect(await audit("memory.proposal.approve")).toBe(0)
  })

  test.each<[string, (s: Seeded) => Promise<void>]>([
    ["成员被改正", async (s) => { await ok(await correct(s.close, "另一种说法")) }],
    ["keep 被改正", async (s) => { await ok(await correct(s.keep, "另一种说法")) }],
    ["成员的 Entry 被 memory_exclude", async (s) => { await ok(await send(world, "PATCH", `/v2/entries/${s.closeEntry}`, { memory_exclude: true })) }],
    ["成员被重新提炼改写（同一版本）", async (s) => {
      await fixture.admin.query("UPDATE facts SET statement = statement || '（改）' WHERE id = $1", [s.keep])
    }],
    ["成员被标 dormant", async (s) => {
      await fixture.admin.query(
        `INSERT INTO memory_fact_marks (tenant, fact_id, space_id, cell, entry_id, version_id, state, reason, dream_run_id, fact_digest)
         SELECT f.tenant, f.id, $2, 'project', ledger.entry_id, ledger.version_id, 'dormant', 'quote_missing', $3, ${factDigestSql("f")}
           FROM facts AS f JOIN entry_distillations AS ledger ON ledger.entry_id = split_part(f.id, ':', 2)
          WHERE f.id = $1`,
        [s.close, TREE_SPACE, s.dreamId],
      )
    }],
    ["成员的来源引文被压制（同一 Entry 别的事实遗忘时共用引文）", async (s) => {
      const sibling = await factIdOf(world, s.closeEntry, s.closeEntry === s.leftEntry ? "做过：晨会过了一遍进度" : "做过：晨会过了一遍发布清单")
      await fixture.admin.query("UPDATE facts SET sources = (SELECT sources FROM facts WHERE id = $2) WHERE id = $1", [sibling, s.close])
      await ok(await forget(sibling))
    }],
  ])("%s: approval turns the proposal stale with 409 proposal_closed and writes nothing; approving again gives the same response", async (_name, change) => {
    await open(answering("same"))
    const s = await seeded()
    await change(s)
    const stateBefore = await storedState(s.close)
    const suppressionsBefore = await suppressionReasons()
    expect(await failureOf(await approve(s.proposal.id))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect((await proposalRead(s.proposal.id)).status).toBe("stale")
    expect(await failureOf(await approve(s.proposal.id, world.admin.token, { "idempotency-key": "stale-1" }))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect(await storedState(s.close)).toEqual(stateBefore)
    expect(await suppressionReasons()).toEqual(suppressionsBefore)
    expect(await links()).toEqual([])
    expect(await actions(s.dreamId)).toEqual([])
    expect(await audit("memory.proposal.approve")).toBe(0)
  })

  test("a new version of the file (redistilled) makes the proposal stale", async () => {
    await open(answering("same"))
    const s = await seeded()
    const closePath = s.close === s.left ? "/notes/d4-a.md" : "/notes/d4-b.md"
    await world.files.write(closePath, "完全不同的新内容。\n再也没有那一句。")
    await processUntilIdle(fixture.engine)
    expect(await failureOf(await approve(s.proposal.id))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect((await proposalRead(s.proposal.id)).status).toBe("stale")
  })
})

describe("permissions", () => {
  test("project cell: capability, editor, write root, read root and proposal mode; outside the read root is 404; extra body fields are rejected", async () => {
    await open(answering("same"))
    const s = await seeded()
    const id = s.proposal.id
    const noConfirm = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    expect((await failureOf(await approve(id, noConfirm.token))).status).toBe(403)
    const noWrite = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "memory:confirm"] })
    expect((await failureOf(await approve(id, noWrite.token))).status).toBe(403)
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: "/notes" }))
    expect(await failureOf(await approve(id, world.carol.token))).toMatchObject({ status: 403, code: "outside_write_root" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: null, read_root: "/notes" }))
    expect(await failureOf(await approve(id, world.carol.token))).toMatchObject({ status: 403, code: "outside_write_root" })
    // Not all sources are visible: 404.
    await world.files.write("/team/x.md", "占位")
    await processUntilIdle(fixture.engine)
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", read_root: "/team" }))
    expect(await failureOf(await approve(id, world.carol.token))).toMatchObject({ status: 404, code: "not_found", field: "proposal_id" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-editor`, { role: "editor", write_mode: "proposal" }))
    expect(await failureOf(await approve(id, world.agent.token))).toMatchObject({ status: 403, code: "proposal_required" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "viewer", read_root: null }))
    expect((await failureOf(await approve(id, world.carol.token))).status).toBe(403)
    expect((await proposalRead(id)).status).toBe("open")
    expect(await audit("memory.proposal.approve")).toBe(0)
    expect((await failureOf(await send(world, "POST", `/v2/memory/proposals/${id}/approve`, { note: "x" }))).status).toBe(422)
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor" }))
    expect((await ok<Proposal>(await approve(id, world.carol.token))).reviewed_by_principal_id).toBe("principal-carol")
  })

  test("agent cell: only that agent itself; the owner gets 403 and others 404; a row without a snapshot cannot be compared and turns stale", async () => {
    await open(answering("same"))
    const a = await writeAndDistill(world, "/notes/agent-a.md", "晨会甲", "乙事项")
    const b = await writeAndDistill(world, "/notes/agent-b.md", "晨会丙", "丁事项")
    const left = await factIdOf(world, a, "要做：乙事项")
    const right = await factIdOf(world, b, "要做：丁事项")
    await fixture.admin.query("UPDATE entries SET memory_scope = 'agent:principal-editor' WHERE id = ANY($1::text[])", [[a, b]])
    const run = await dreamD4(world)
    const id = await fixture.engine.db.transaction((tx) => insertDreamProposal(tx, {
      tenantId: TREE_TENANT, spaceId: TREE_SPACE, cell: "agent:principal-editor", dreamRunId: run.id, kind: "merge",
      memberIds: [left, right], plan: { keep: left, close: [right] },
    }))
    if (id === undefined) throw new Error("not written")
    expect(await failureOf(await approve(id))).toMatchObject({ status: 403, code: "forbidden", field: "proposal_id" })
    expect((await failureOf(await approve(id, world.carol.token))).status).toBe(404)
    expect(await failureOf(await approve(id, world.agent.token))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect((await ok<Proposal>(await send(world, "GET", `/v2/memory/proposals/${id}`, undefined, world.agent.token))).status).toBe("stale")
  })

  test("approve does not exist on a deployment with dreaming off", async () => {
    await open(answering("same"))
    const s = await seeded()
    const off = fixture.appWithEnv({ ...D4_ENV, MIRABASE_MEMORY_DREAMING: "off" })
    const response = await Promise.resolve(off.request(`/v2/memory/proposals/${s.proposal.id}/approve`, {
      method: "POST", headers: { authorization: `Bearer ${world.admin.token}`, "content-type": "application/json" }, body: "{}",
    }))
    expect(response.status).toBe(404)
    expect((await proposalRead(s.proposal.id)).status).toBe("open")
  })
})

describe("undo", () => {
  test("undoing a merge: fact and ledger entry restored, suppressions lifted, link deleted, rejection written, action undone, and the same pair is not proposed again", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    const undone = await ok<Dream>(await undo(world, s.dreamId))
    expect(undone.counts).toMatchObject({ undone: 1, conflict_skipped: 0, merged: 1 })
    expect(await storedState(s.close)).toEqual({ status: "active", review_state: null })
    expect(await inLedger(s.close, s.closeEntry)).toBe(true)
    expect(await suppressionReasons()).toEqual([])
    expect(await links()).toEqual([])
    expect((await actions(s.dreamId)).map((action) => action.state)).toEqual(["undone"])
    expect((await fixture.admin.query<{ action: string }>("SELECT action FROM memory_dream_vetoes WHERE action LIKE 'proposal:%'")).rows).toEqual([{ action: "proposal:merge" }])
    // The approved status is history and does not change; whether it is in effect depends on the action.
    expect((await proposalRead(s.proposal.id)).status).toBe("approved")
    expect((await read(s.close)).status).toBe("confirmed")
    const asked = world.judge.prompts.length
    const again = await dreamD4(world) as Report
    expect(again.d4).toMatchObject({ nominated: 0, judged: 0 })
    expect(world.judge.prompts).toHaveLength(asked)
  })

  test("undoing a supersession: a confirmed fact returns to confirmed and MEMORY.md is restored", async () => {
    await open(answeringLater())
    const s = await seeded({ before: async (pair) => { newerId.value = pair.right; await confirmFact(pair.left) } })
    const before = await memoryFile()
    await ok(await approve(s.proposal.id))
    expect((await memoryFile()).text).not.toContain(FIRST)
    expect(await ok<Dream>(await undo(world, s.dreamId))).toMatchObject({ counts: { undone: 1, conflict_skipped: 0 } })
    expect(await storedState(s.close)).toEqual({ status: "active", review_state: "confirmed" })
    expect(await memoryFile()).toEqual(before)
  })

  test.each<[string, (s: Seeded) => Promise<void>]>([
    ["遗忘 close", async (s) => { await ok(await forget(s.close)) }],
    ["遗忘 keep", async (s) => { await ok(await forget(s.keep)) }],
    ["改正 keep", async (s) => { await ok(await correct(s.keep, "另一种说法")) }],
    ["keep 的 Entry 被排除提炼", async (s) => { await ok(await send(world, "PATCH", `/v2/entries/${s.keepEntry}`, { memory_exclude: true })) }],
    ["close 的账本在批准之后重写过", async (s) => {
      await fixture.admin.query("UPDATE entry_distillations SET distilled_at = now() + interval '1 second' WHERE entry_id = $1", [s.closeEntry])
    }],
    ["close 的来源进了废纸篓", async (s) => { await ok(await send(world, "DELETE", `/v2/entries/${s.closeEntry}`)) }],
  ])("%s: conflict_skipped and nothing changes", async (name, change) => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await change(s)
    const stateBefore = await storedState(s.close)
    const suppressionsBefore = await suppressionReasons()
    const report1 = await ok<Dream>(await undo(world, s.dreamId))
    // A trashed source is invisible and the report counts visible actions, so the count comes from the action table.
    expect(report1.counts.undone, name).toBe(0)
    expect(await storedState(s.close), name).toEqual(stateBefore)
    expect(await suppressionReasons(), name).toEqual(suppressionsBefore)
    const rows = (await fixture.admin.query<{ state: string }>("SELECT state FROM memory_dream_actions WHERE action = 'merge'")).rows
    expect(rows.map((row) => row.state), name).toEqual(["conflict_skipped"])
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes WHERE action LIKE 'proposal:%'")).rows, name).toEqual([])
  })

  test("window anchor: a run that ended long ago but was approved late can still be undone; the window closes 30 days after approval or after three later successful runs in the same cell", async () => {
    await open(answering("same"))
    const s = await seeded()
    await fixture.admin.query("UPDATE memory_dream_runs SET finished_at = now() - interval '29 days' WHERE id = $1", [s.dreamId])
    await ok(await approve(s.proposal.id))
    await fixture.admin.query("UPDATE memory_dream_runs SET finished_at = now() - interval '40 days' WHERE id = $1", [s.dreamId])
    expect((await report(s.dreamId)).undoable).toBe(true)
    await fixture.admin.query("UPDATE memory_dream_actions SET created_at = now() - interval '31 days' WHERE action = 'merge'")
    expect((await report(s.dreamId)).undoable).toBe(false)
    expect(await failureOf(await undo(world, s.dreamId))).toMatchObject({ status: 409, code: "conflict", field: "dream_id" })

    await fixture.admin.query("UPDATE memory_dream_actions SET created_at = now() WHERE action = 'merge'")
    expect((await report(s.dreamId)).undoable).toBe(true)
    for (const id of ["drm_later1", "drm_later2", "drm_later3"]) {
      await fixture.admin.query(
        `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, status, finished_at)
         VALUES ($1, $2, $3, 'project', 'schedule', 'succeeded', now() + interval '1 minute')`,
        [TREE_TENANT, id, TREE_SPACE],
      )
    }
    expect((await report(s.dreamId)).undoable).toBe(false)
  })

  test("shared fingerprints: undoing a correction does not lift the dreaming supersession's suppression, and undoing dreaming does not lift the correction's", async () => {
    await open(answering("same"))
    const s = await seeded()
    // Another fact of the same entry quotes the same sentence as close, so it shares a suppression fingerprint with
    // close.
    const siblingStatement = s.closeEntry === s.leftEntry ? "做过：晨会过了一遍进度" : "做过：晨会过了一遍发布清单"
    const sibling = await factIdOf(world, s.closeEntry, siblingStatement)
    await fixture.admin.query("UPDATE facts SET sources = (SELECT sources FROM facts WHERE id = $2) WHERE id = $1", [sibling, s.close])
    await ok(await approve(s.proposal.id))
    const replacement = await ok<{ id: string }>(await correct(sibling, "同一个 Entry 的另一种说法"))
    const shared = await fixture.admin.query<{ fingerprint: string }>(
      "SELECT fingerprint FROM fact_suppressions WHERE scope = $1", [`entry:${s.closeEntry}`],
    )
    expect(shared.rows.length).toBe(3)   // close's statement, the sibling's statement and the shared quote

    // Undoing the correction: the sibling returns and its own statement suppression is lifted; the shared quote stays
    // for the dreaming supersession.
    await ok(await send(world, "POST", `/v2/memories/${replacement.id}/undo`, {}))
    expect(await storedState(sibling)).toMatchObject({ status: "active" })
    const afterCorrectionUndo = await fixture.admin.query<{ fingerprint: string }>(
      "SELECT fingerprint FROM fact_suppressions WHERE scope = $1", [`entry:${s.closeEntry}`],
    )
    expect(afterCorrectionUndo.rows.length).toBe(2)

    // Correct once more, then undo dreaming: the dreaming statement suppression is lifted and the shared quote stays
    // for the correction.
    await ok(await correct(sibling, "又一种说法"))
    await ok(await undo(world, s.dreamId))
    const afterDreamUndo = await fixture.admin.query<{ fingerprint: string }>(
      "SELECT fingerprint FROM fact_suppressions WHERE scope = $1", [`entry:${s.closeEntry}`],
    )
    expect(afterDreamUndo.rows.length).toBe(2)
    expect(await storedState(s.close)).toMatchObject({ status: "active" })
  })
})

describe("forget", () => {
  test("forgetting keep (merge): merged sources are physically deleted too, each writing a forget suppression for its own entry; MEMORY.md and provenance no longer have them; redistilling does not bring them back", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await ok(await forget(s.keep))
    expect(await rowExists(s.keep)).toBe(false)
    expect(await rowExists(s.close)).toBe(false)
    expect(await links()).toEqual([])
    const rows = await fixture.admin.query<{ scope: string; reason: string }>("SELECT scope, reason FROM fact_suppressions ORDER BY scope")
    expect(new Set(rows.rows.map((row) => row.scope))).toEqual(new Set([`entry:${s.closeEntry}`, `entry:${s.keepEntry}`, `space:${TREE_SPACE}`]))
    expect(new Set(rows.rows.map((row) => row.reason))).toEqual(new Set(["forget"]))
    // The proposal holds statements and quotes, so the whole row is gone.
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_proposals WHERE id = $1", [s.proposal.id])).rows).toEqual([])
    await redistill(s.closeEntry)
    await redistill(s.keepEntry)
    const live = await fixture.admin.query("SELECT 1 FROM facts WHERE statement = ANY($1::text[]) AND status = 'active'", [[`要做：${FIRST}`, `要做：${SECOND}`]])
    expect(live.rows).toEqual([])
  })

  test("merge chain: A merged into B and B into C, so forgetting C takes A and B with it", async () => {
    await open(answering("same"))
    const a = await writeAndDistill(world, "/notes/chain-a.md", "晨会甲", "第一条")
    const b = await writeAndDistill(world, "/notes/chain-b.md", "晨会乙", "第二条")
    const c = await writeAndDistill(world, "/notes/chain-c.md", "晨会丙", "第三条")
    const [factA, factB, factC] = [await factIdOf(world, a, "要做：第一条"), await factIdOf(world, b, "要做：第二条"), await factIdOf(world, c, "要做：第三条")]
    await fixture.admin.query(
      `INSERT INTO memory_fact_links (tenant, fact_id, target_fact_id, space_id, cell, kind, dream_run_id, proposal_id, created_by)
       VALUES ($1, $2, $3, $4, 'project', 'merge', 'drm_x', 'mpr_x', 'p'), ($1, $3, $5, $4, 'project', 'merge', 'drm_y', 'mpr_y', 'p')`,
      [TREE_TENANT, factA, factB, TREE_SPACE, factC],
    )
    await fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'superseded:dream:drm_x' WHERE id = $1", [factA])
    await fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'superseded:dream:drm_y' WHERE id = $1", [factB])
    await ok(await forget(factC))
    expect(await rowExists(factA)).toBe(false)
    expect(await rowExists(factB)).toBe(false)
    expect(await rowExists(factC)).toBe(false)
  })

  test("forgetting close: physical deletion and the link is removed, keep is untouched", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await ok(await forget(s.close))
    expect(await rowExists(s.close)).toBe(false)
    expect(await links()).toEqual([])
    expect(await storedState(s.keep)).toEqual({ status: "active", review_state: null })
    const provenance = await ok<Provenance>(await send(world, "GET", `/v2/memories/${encoded(s.keep)}/provenance`))
    expect(provenance.sources.every((source) => source.merged_from === undefined)).toBe(true)
  })

  // Until forgetting the keep of a supersession left the older fact on record, readable under
  // `status=superseded`. It is an earlier version of the same matter, so forgetting now erases it with the keep
  // (`factsFoldedInto`), as forgetting a memory entry erases the chain it replaced.
  test("supersede: forgetting keep erases the older fact it replaced, and the link", async () => {
    await open(answeringLater())
    const s = await seeded({ before: (pair) => { newerId.value = pair.right; return Promise.resolve() } })
    await ok(await approve(s.proposal.id))
    await ok(await forget(s.keep))
    expect(await rowExists(s.keep)).toBe(false)
    expect(await rowExists(s.close)).toBe(false)
    expect(await links()).toEqual([])
  })

  test("retention: the dangling sweep deletes a link whose either end no longer exists", async () => {
    await open(answering("same"))
    const s = await seeded()
    await ok(await approve(s.proposal.id))
    await fixture.admin.query("DELETE FROM facts WHERE id = $1", [s.close])
    expect((await links()).length).toBe(1)
    expect(await sweepDanglingDreamState(fixture.engine.db)).toBeGreaterThanOrEqual(1)
    expect(await links()).toEqual([])
  })
})

describe("pending_proposals", () => {
  test("lists only visible open proposals; they disappear after approval; the key is absent when dreaming is off", async () => {
    await open(answering("same"))
    const pair = await seedPair(world, { first: FIRST, second: SECOND, paths: ["/team/d4-a.md", "/other/d4-b.md"] })
    await dreamD4(world)
    const proposal = (await ok<{ data: readonly Proposal[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
    if (proposal === undefined) throw new Error("no proposal")
    expect((await read(pair.left)).pending_proposals).toEqual([proposal.id])
    expect((await read(pair.right)).pending_proposals).toEqual([proposal.id])
    expect((await listed()).find((memory) => memory.id === pair.left)?.pending_proposals).toEqual([proposal.id])

    // The read root shows only one side: the proposal is invisible and is not mentioned on this fact either.
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", read_root: "/team" }))
    const asCarol = await ok<Memory>(await send(world, "GET", `/v2/memories/${encoded(pair.left)}`, undefined, world.carol.token))
    expect(asCarol.pending_proposals).toBeUndefined()

    const off = fixture.appWithEnv({ ...D4_ENV, MIRABASE_MEMORY_DREAMING: "off" })
    const plain = await Promise.resolve(off.request(`/v2/memories/${encoded(pair.left)}`, { headers: { authorization: `Bearer ${world.admin.token}` } }))
    expect(plain.status).toBe(200)
    expect(((await plain.json()) as Memory).pending_proposals).toBeUndefined()

    await ok(await approve(proposal.id))
    const keep = proposal.plan?.keep ?? ""
    expect((await read(keep)).pending_proposals).toBeUndefined()
  })
})
