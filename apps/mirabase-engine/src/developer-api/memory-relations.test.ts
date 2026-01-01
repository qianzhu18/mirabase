import { afterEach, describe, expect, test } from "vitest"

import { acquireCloudRetrievalLease } from "../cloud-api/resources/retrieval-concurrency.js"
import { processUntilIdle } from "../ingest.js"
import { recordMemoryRelations, syncFactProvenance } from "../memory/provenance.js"
import { keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  answering, D4_ENV, dreamD4, generated, openD4World, scriptedJudge, seedPair, setD4, type D4World, type ScriptedJudge,
} from "./dreams-d4-test-support.js"
import { failureOf, factIdOf, MEMBERS, ok, send, writeAndDistill, TREE_SPACE, TREE_TENANT } from "./dreams-test-support.js"

// Relations between memories (`MIRABASE_MEMORY_LINKING`): the unified read and the bounded walk. Real routes, keys and
// database; the distiller is scripted (one fact per sentence, quoting it). Chains are built by writing the rows an
// approved supersede leaves (`link`); the real approval path has its own cases below.

const ENV = { ...D4_ENV, MIRABASE_MEMORY_LINKING: "on" } as const
const GRAPH = `/v2/spaces/${TREE_SPACE}/memory/graph`
const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

type Related = {
  readonly relation: string; readonly direction: string; readonly origin: string; readonly depth: number; readonly via?: string
  readonly memory: { readonly id: string; readonly text: string; readonly status: string }
  readonly evidence?: readonly { readonly memory_id: string; readonly entry_id: string; readonly version_id: string }[]
}
type RelatedPage = { readonly memory_id: string; readonly data: readonly Related[]; readonly has_more: boolean }
type Graph = {
  readonly nodes: readonly { readonly id: string }[]
  readonly edges: readonly { readonly from: string; readonly to: string; readonly relation: string; readonly origin: string; readonly evidence?: readonly unknown[] }[]
  readonly truncated: boolean
}

let fixture: ApiKeyFixture
let world: D4World

afterEach(async () => {
  await fixture.close()
})

async function open(judge: ScriptedJudge = answering("unrelated"), env: Readonly<Record<string, string>> = ENV): Promise<void> {
  ({ fixture, world } = await openD4World(judge, env))
}

const encoded = (id: string): string => encodeURIComponent(id)

async function related(id: string, query = "", token?: string): Promise<RelatedPage> {
  return ok<RelatedPage>(await send(world, "GET", `/v2/memories/${encoded(id)}/related${query}`, undefined, token))
}

async function graph(body: unknown, token?: string): Promise<Graph> {
  return ok<Graph>(await send(world, "POST", GRAPH, body, token))
}

/** Sorted: the response orders by depth, then by memory id, and ids here are random. */
const summary = (page: RelatedPage): readonly string[] =>
  page.data.map((item) => `${String(item.depth)} ${item.relation} ${item.direction} ${item.origin} ${item.memory.id}`).sort()

/** One file, one fact of interest; returns the fact and its entry. */
async function fact(path: string, sentence: string): Promise<{ readonly id: string; readonly entry: string }> {
  const entry = await writeAndDistill(world, path, `开场白${path}`, sentence)
  return { id: await factIdOf(world, entry, `要做：${sentence}`), entry }
}

/**
 * What an approved supersede leaves: `older` closed in favour of `newer`, and the link row between them. Read as
 * `newer —updates→ older`, origin `dream`.
 */
async function link(newer: string, older: string): Promise<void> {
  await fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'superseded:dream:drm_linked' WHERE id = $1", [older])
  await fixture.admin.query(
    `INSERT INTO memory_fact_links (tenant, fact_id, target_fact_id, space_id, cell, kind, dream_run_id, proposal_id, created_by)
     VALUES ($1, $2, $3, $4, 'project', 'supersede', 'drm_linked', 'mdp_linked', 'principal-alice')`,
    [TREE_TENANT, older, newer, TREE_SPACE],
  )
}

/** A chain a —updates→ b —updates→ c, with `b` outside `/team`. */
async function chain(): Promise<{ readonly a: string; readonly b: string; readonly c: string; readonly bEntry: string; readonly aEntry: string }> {
  const a = await fact("/team/a.md", "把周报改成双周一次")
  const b = await fact("/other/b.md", "把评审挪到周四下午")
  const c = await fact("/team/c.md", "把值班表交给运维维护")
  await link(a.id, b.id)
  await link(b.id, c.id)
  return { a: a.id, b: b.id, c: c.id, bEntry: b.entry, aEntry: a.entry }
}

describe("the unified read", () => {
  test("reads relations in both directions and by depth; rows of memory_relations are never read", async () => {
    await open()
    const { a, b, c } = await chain()
    // `forgets` links a request to what it retired, and nothing validates the other kinds against id reuse yet.
    await recordMemoryRelations(fixture.admin, TREE_TENANT, { memoryId: c, relatedIds: [a], relation: "forgets" })
    await recordMemoryRelations(fixture.admin, TREE_TENANT, { memoryId: a, relatedIds: [c], relation: "extends" })
    expect(summary(await related(a))).toEqual([`1 updates out dream ${b}`])
    expect(summary(await related(b))).toEqual([`1 updates in dream ${a}`, `1 updates out dream ${c}`])
    expect(summary(await related(b, "?direction=out"))).toEqual([`1 updates out dream ${c}`])
    expect(summary(await related(b, "?direction=in"))).toEqual([`1 updates in dream ${a}`])
    const deep = await related(a, "?depth=3")
    expect(summary(deep)).toEqual([`1 updates out dream ${b}`, `2 updates out dream ${c}`])
    expect(deep.data[1]?.via).toBe(b)
    expect(deep.data[0]).not.toHaveProperty("via")
    expect(summary(await related(a, "?relation=extends,supports"))).toEqual([])
    expect((await related(a, "?limit=1&depth=3"))).toMatchObject({ has_more: true, data: [{ memory: { id: b } }] })
    expect((await related(a, "?depth=3")).data.map((item) => item.depth)).toEqual([1, 2])
  })

  test("two memories resting on the same located quote support each other; evidence names the entry and version", async () => {
    await open()
    const entry = await writeAndDistill(world, "/team/plan.md", "预算先按三百万做", "下周把合同寄出去")
    const done = await factIdOf(world, entry, "做过：预算先按三百万做")
    const todo = await factIdOf(world, entry, "要做：下周把合同寄出去")
    expect(summary(await related(done))).toEqual([])
    // Both facts now cite the same sentence of the text.
    await fixture.admin.query(
      "UPDATE facts SET sources = jsonb_build_array(jsonb_build_object('rawEventId', $2::text, 'quote', '预算先按三百万做')) WHERE id = ANY($1::text[])",
      [[done, todo], entry],
    )
    await syncFactProvenance(fixture.admin, TREE_TENANT, [done, todo])
    const page = await related(done, "?include=evidence")
    const [first, second] = [done, todo].sort()
    expect(summary(page)).toEqual([`1 supports ${done === first ? "out" : "in"} rule ${done === first ? second : first}`])
    const version = (await fixture.admin.query<{ id: string }>("SELECT current_version_id AS id FROM entries WHERE id = $1", [entry])).rows[0]?.id
    expect(page.data[0]?.evidence).toEqual(expect.arrayContaining([
      { memory_id: done, entry_id: entry, version_id: version }, { memory_id: todo, entry_id: entry, version_id: version },
    ]))

    // A new version without the quote leaves the rows `stale` (`reanchorEntryProvenance`): the edge is gone with no
    // hook of its own, and back once the quote is located again.
    await fixture.admin.query("UPDATE memory_provenance SET state = 'stale' WHERE memory_id = $1", [todo])
    expect(summary(await related(done))).toEqual([])
    await fixture.admin.query("UPDATE memory_provenance SET state = 'live' WHERE memory_id = $1", [todo])
    expect(summary(await related(done))).toHaveLength(1)
  })

  test("an approved supersede reads as updates from the dream, the newer memory pointing at the older", async () => {
    // The newer of a supersede must be the one written later; the prompt lists members by id.
    const newer = { id: "" }
    await open(scriptedJudge((prompt, _signal, ids) => {
      const members = (JSON.parse(prompt) as { members: { id: string; statement: string }[] }).members
      const quoteOf = (id: string): string => (members.find((member) => member.id === id)?.statement ?? "").replace(/^[^：]*：/u, "")
      return generated({ relation: "supersede", newer: newer.id, evidence: ids.map((id) => ({ memory_id: id, quote: quoteOf(id) })), times: [] })
    }))
    await setD4(world, "propose")
    newer.id = (await seedPair(world)).right
    await dreamD4(world)
    const proposal = (await ok<{ data: readonly { id: string; kind: string; plan?: { keep: string; close: readonly string[] } }[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
    if (proposal?.plan === undefined) throw new Error("no proposal")
    expect(proposal.kind).toBe("supersede")
    await ok(await send(world, "POST", `/v2/memory/proposals/${proposal.id}/approve`, {}))
    const closed = proposal.plan.close[0] ?? ""
    expect(summary(await related(proposal.plan.keep))).toEqual([`1 updates out dream ${closed}`])
    expect(summary(await related(closed, "?direction=in"))).toEqual([`1 updates in dream ${proposal.plan.keep}`])
    expect(summary(await related(closed, "?direction=out"))).toEqual([])
  })

  test("an approved merge reads as merged_from, from the dream", async () => {
    await open(answering("same"))
    await setD4(world, "propose")
    const pair = await seedPair(world)
    await dreamD4(world)
    const proposal = (await ok<{ data: readonly { id: string; plan?: { keep: string; close: readonly string[] } }[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
    if (proposal?.plan === undefined) throw new Error("no proposal")
    await ok(await send(world, "POST", `/v2/memory/proposals/${proposal.id}/approve`, {}))
    const { keep } = proposal.plan
    const closed = proposal.plan.close[0] ?? ""
    expect([pair.left, pair.right]).toContain(keep)
    expect(summary(await related(keep))).toEqual([`1 merged_from out dream ${closed}`])
    const back = await related(closed)
    expect(summary(back)).toEqual([`1 merged_from in dream ${keep}`])
    expect(back.data[0]?.memory.status).toBe("confirmed")
    expect((await related(keep)).data[0]?.memory.status).toBe("superseded")

    // The closed id is distilled again with other content: the link no longer describes it.
    await fixture.admin.query("UPDATE facts SET statement = statement || '（改写）' WHERE id = $1", [closed])
    expect(summary(await related(keep))).toEqual([])
  })
})

describe("visibility", () => {
  test("a walk never passes through a memory the caller cannot read, and tells nothing about it", async () => {
    await open()
    const { a, b, c } = await chain()
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", read_root: "/team" }))
    // The owner reaches c through b.
    expect(summary(await related(a, "?depth=3"))).toEqual([`1 updates out dream ${b}`, `2 updates out dream ${c}`])
    // Carol reads a and c but not b: nothing is related to a, at any depth, and nothing says more exists.
    const scoped = await related(a, "?depth=3", world.carol.token)
    expect(scoped).toEqual({ memory_id: a, data: [], has_more: false })
    expect(await related(c, "?depth=3", world.carol.token)).toEqual({ memory_id: c, data: [], has_more: false })
    expect(await failureOf(await send(world, "GET", `/v2/memories/${encoded(b)}/related`, undefined, world.carol.token))).toMatchObject({ status: 404, code: "not_found" })
    // The same on the graph: b as a start is ignored, and the two readable ends stay unconnected.
    const walked = await graph({ start: { memory_ids: [a, b, c] }, depth: 3 }, world.carol.token)
    expect(walked.nodes.map((node) => node.id).sort()).toEqual([a, c].sort())
    expect(walked).toMatchObject({ edges: [], truncated: false })
    expect(JSON.stringify(walked)).not.toContain(b)
    const full = await graph({ start: { memory_ids: [a] }, depth: 3, include: ["evidence"] })
    expect(full.nodes.map((node) => node.id)).toEqual([a, b, c])
    expect(full.edges.map((edge) => `${edge.from}>${edge.to}`).sort()).toEqual([`${a}>${b}`, `${b}>${c}`].sort())
    expect(full.edges.every((edge) => (edge.evidence?.length ?? 0) === 2)).toBe(true)
  })

  test("candidates, rejected memories and other Spaces take no part", async () => {
    await open()
    const { a, b } = await chain()
    await fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'pending' WHERE id = $1", [b])
    expect(summary(await related(a, "?depth=3"))).toEqual([])
    // The candidate itself is readable, and has no relations.
    expect(await related(b)).toEqual({ memory_id: b, data: [], has_more: false })
    expect((await graph({ start: { memory_ids: [b] } })).nodes).toEqual([])
    // A memory written directly is not a node either.
    const written = await ok<{ id: string }>(await send(world, "POST", "/v2/memories", { space_id: TREE_SPACE, kind: "preference", text: "回答用中文", scope: "project" }), 201)
    expect(await related(written.id)).toEqual({ memory_id: written.id, data: [], has_more: false })
    // Another Space: the route is 404 for a Space the caller cannot see, and ids of this Space are not found from there.
    expect((await send(world, "POST", "/v2/spaces/col_missing/memory/graph", { start: { memory_ids: [a] } })).status).toBe(404)
  })

  test("a key narrowed to another Space reads neither the memory nor the graph of this one", async () => {
    await open()
    const { a, b } = await chain()
    const other = (await ok<{ id: string }>(await send(world, "POST", "/v2/spaces", { name: "Elsewhere" }), 201)).id
    const bound = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [other] })
    expect(await failureOf(await send(world, "GET", `/v2/memories/${encoded(a)}/related`, undefined, bound.token))).toMatchObject({ status: 404, code: "not_found" })
    expect((await send(world, "POST", GRAPH, { start: { memory_ids: [a] } }, bound.token)).status).toBe(404)
    // In the Space it can read, ids of this Space are ignored like ids that never existed.
    expect(await ok<Graph>(await send(world, "POST", `/v2/spaces/${other}/memory/graph`, { start: { memory_ids: [a, b] }, depth: 3 }, bound.token)))
      .toEqual({ nodes: [], edges: [], truncated: false })
    expect(await ok<Graph>(await send(world, "POST", `/v2/spaces/${other}/memory/graph`, { start: { memory_ids: [a, b] }, depth: 3 })))
      .toEqual({ nodes: [], edges: [], truncated: false })
  })

  test("a key with a metadata scope is refused on both routes", async () => {
    await open()
    const { a } = await chain()
    const key = await ok<{ token: string }>(await send(world, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "acme" },
      grant_capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "memory:candidate", "memory:confirm"],
    }), 201)
    expect(await failureOf(await send(world, "GET", `/v2/memories/${encoded(a)}/related`, undefined, key.token)))
      .toMatchObject({ status: 403, code: "scoped_key_route_unavailable" })
    expect(await failureOf(await send(world, "POST", GRAPH, { start: { memory_ids: [a] } }, key.token)))
      .toMatchObject({ status: 403, code: "scoped_key_route_unavailable" })
  })

  test("an agent's private memories stay apart from project memories", async () => {
    await open()
    const { a } = await chain()
    const privateEntry = await ok<{ id: string }>(await send(world, "POST", "/v2/memories", {
      space_id: TREE_SPACE, kind: "preference", text: "私有记忆", scope: "agent",
    }, world.agent.token), 201)
    // A fact distilled into the agent's cell, linked by a stray row to a project fact: the edge is not read.
    const agentFact = await fact("/team/agent.md", "把草稿留在自己的目录里")
    await fixture.admin.query("UPDATE entries SET memory_scope = 'agent:principal-editor' WHERE id = split_part($1, ':', 2)", [agentFact.id])
    await link(a, agentFact.id)
    expect(summary(await related(a))).toEqual(expect.not.arrayContaining([expect.stringContaining(agentFact.id)]))
    expect((await graph({ start: { memory_ids: [a, agentFact.id] }, depth: 2 })).nodes.map((node) => node.id)).not.toContain(agentFact.id)
    expect(privateEntry.id).toBeDefined()
  })
})

describe("lifecycle follows the sources", () => {
  test("trash hides the relation, restore brings it back, forget and purge remove it for good", async () => {
    await open()
    const { a, b, c, bEntry, aEntry } = await chain()
    expect((await send(world, "DELETE", `/v2/entries/${bEntry}`)).status).toBeLessThan(300)
    await processUntilIdle(fixture.engine)
    expect(summary(await related(a, "?depth=3"))).toEqual([])
    expect(summary(await related(c, "?depth=3"))).toEqual([])
    await ok(await send(world, "POST", `/v2/entries/${bEntry}/restore`))
    await processUntilIdle(fixture.engine)
    expect(summary(await related(a, "?depth=3"))).toEqual([`1 updates out dream ${b}`, `2 updates out dream ${c}`])

    // Erasing c: nothing names it any more.
    await ok(await send(world, "DELETE", `/v2/memories/${encoded(c)}?mode=erase`))
    expect(summary(await related(a, "?depth=3"))).toEqual([`1 updates out dream ${b}`])
    expect((await send(world, "GET", `/v2/memories/${encoded(c)}/related`)).status).toBe(404)

    // Purging a's entry: a is gone, and so is every relation that named it.
    expect((await send(world, "POST", `/v2/entries/${aEntry}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect((await send(world, "GET", `/v2/memories/${encoded(a)}/related`)).status).toBe(404)
    expect(summary(await related(b))).toEqual([])
  })
})

describe("the request", () => {
  test("bad parameters are 422 with the field, and the switch off leaves no route", async () => {
    await open()
    const { a } = await chain()
    for (const [query, field] of [["?depth=4", "depth"], ["?depth=0", "depth"], ["?limit=201", "limit"], ["?relation=forgets", "relation"],
      ["?direction=sideways", "direction"], ["?include=quotes", "include"], ["?cursor=x", "cursor"]] as const) {
      expect(await failureOf(await send(world, "GET", `/v2/memories/${encoded(a)}/related${query}`)), query).toMatchObject({ status: 422, field })
    }
    for (const body of [{ start: {} }, { start: { memory_ids: [] } }, { start: { memory_ids: [a], entity: "x" } }, { start: { memory_ids: [a] }, depth: 4 },
      { start: { memory_ids: [a] }, max_nodes: 501 }, { start: { memory_ids: [a] }, relations: ["forgets"] }, { start: { query: "x" } }]) {
      expect((await send(world, "POST", GRAPH, body)).status, JSON.stringify(body)).toBe(422)
    }
    const off = fixture.appWithEnv(D4_ENV)
    const headers = keyHeaders(world.admin.token)
    expect((await off.request(`/v2/memories/${encoded(a)}/related`, { headers })).status).toBe(404)
    expect((await off.request(GRAPH, { method: "POST", headers, body: JSON.stringify({ start: { memory_ids: [a] } }) })).status).toBe(404)
  })

  test("both routes take one of the caller's retrieval slots and release it; a refused request holds none", async () => {
    // Queue wait 1 ms: only whether the slots are taken matters here, not the 5 second queue.
    const env = { ...ENV, MIRABASE_DEVELOPER_RETRIEVAL_SLOT_WAIT_MS: "1" }
    await open(answering("unrelated"), env)
    const { a } = await chain()
    const app = fixture.appWithEnv(env)
    const headers = keyHeaders(world.admin.token)
    const principal = "principal-alice"
    const walk = (): Promise<Response> => Promise.resolve(app.request(GRAPH, { method: "POST", headers, body: JSON.stringify({ start: { memory_ids: [a] }, depth: 3 }) }))
    const read = (): Promise<Response> => Promise.resolve(app.request(`/v2/memories/${encoded(a)}/related?depth=3`, { headers }))
    // A tenant without an account row is on the standard plan: 8 slots, shared with search and context.
    const held = Array.from({ length: 7 }, () => acquireCloudRetrievalLease(TREE_TENANT, principal, 8))
    try {
      expect((await walk()).status).toBe(200)
      expect((await read()).status).toBe(200)
      // Refused and malformed requests release nothing they did not take: the eighth slot is still free afterwards.
      expect((await app.request(GRAPH, { method: "POST", headers, body: JSON.stringify({ start: {} }) })).status).toBe(422)
      expect((await app.request(`/v2/memories/${encoded("distill:missing:x")}/related`, { headers })).status).toBe(404)
      expect((await walk()).status).toBe(200)
      held.push(acquireCloudRetrievalLease(TREE_TENANT, principal, 8))
      for (const response of [await walk(), await read()]) {
        expect(response.status).toBe(429)
        expect((await response.json() as { readonly error: Record<string, unknown> }).error).toMatchObject({ code: "rate_limited", limit: "concurrency" })
      }
    } finally {
      for (const lease of held) lease.release()
    }
    expect((await walk()).status).toBe(200)
  })

  test("max_nodes bounds the walk and reports it", async () => {
    await open()
    const { a, b } = await chain()
    const walked = await graph({ start: { memory_ids: [a] }, depth: 3, max_nodes: 2 })
    expect(walked.nodes.map((node) => node.id)).toEqual([a, b])
    expect(walked.truncated).toBe(true)
  })
})
