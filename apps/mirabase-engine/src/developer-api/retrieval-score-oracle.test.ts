import { resolveRecallPolicy } from "@mirabase/retrieval-policy"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { buildCloudRetrievalFilter, collectCloudCandidates } from "../recall/retrieval-candidates.js"
import { spaceAccessMode } from "../access/space-access.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/model.js"
import { withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import type { CandidateAuthority } from "../recall/candidate-authority.js"
import { ftsBranch } from "../recall/recall-candidates.js"
import type { RecallAuthorityBoundary } from "../recall/recall-authority.js"
import { selectAuthorizedRecallHits } from "../recall/recall-selection.js"
import { openReadWorld, send, setMember, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Scores, ranks and counts in a response must not include chunks the caller cannot read. The score of a probe word must
// equal that of a control word.

type Json = Record<string, unknown>

async function ok<T = Json>(pending: Response | Promise<Response>): Promise<T> {
  const response = await pending
  const text = await response.clone().text()
  if (response.status >= 300) throw new Error(`expected 2xx, got ${String(response.status)}: ${text}`)
  return await response.json() as T
}

const SECRET = "zebrafishmerger"
const CONTROL = "walrusonlyinside"
const MEMORY_SECRET = "ospreyvendorswitch"
/**
 * A long readable note that mentions each probe word once: every chunk that is really about the word ranks ahead of it.
 */
const filler = Array.from({ length: 60 }, (_, index) => `filler${String(index)}`).join(" ")
const rankOf = (score: number): number => Math.round(1 / score - 60)

describe("hit scores count only chunks the caller can read", () => {
  let world: ReadWorld
  const privateIds: string[] = []
  beforeAll(async () => {
    world = await openReadWorld()
    // Outside the read root: three files about the topic.
    for (let index = 0; index < 3; index += 1) {
      await world.files.write(`/hr/plan-${String(index)}.md`, `${SECRET} ${SECRET} ${SECRET} plan ${String(index)}`)
    }
    // Three private memories of the Agent (`principal-editor`), with a different word.
    for (let index = 0; index < 3; index += 1) {
      const created = await ok<{ id: string }>(send(world, "POST", "/v2/memories", {
        scope: "agent", space_id: TREE_SPACE, kind: "decision", text: `${MEMORY_SECRET} ${MEMORY_SECRET} decision ${String(index)}`,
      }, world.agent.token))
      privateIds.push(created.id)
    }
    await world.files.write("/team/bait.md", `${filler} ${SECRET} ${MEMORY_SECRET} ${CONTROL} ${filler}`)
    await processUntilIdle(world.fixture.engine)
  }, 120_000)
  afterAll(async () => { await world.fixture.close() })

  const search = (body: Json, token: string) => ok<Json>(send(world, "POST", "/v2/retrieval/search", body, token))
  const hitsOf = (body: Json): Json[] => body["data"] as Json[]

  test("Agent key with a read root, tier fast: three better chunks outside the root leave the score and explain equal to the control word", async () => {
    const control = await search({ query: CONTROL, tier: "fast", explain: true }, world.agent.token)
    const probe = await search({ query: SECRET, tier: "fast", explain: true }, world.agent.token)
    expect(hitsOf(control).map((hit) => hit["path"])).toEqual(["/team/bait.md"])
    expect(hitsOf(probe).map((hit) => hit["path"])).toEqual(["/team/bait.md"])
    const controlScore = Number(hitsOf(control)[0]?.["score"])
    const probeScore = Number(hitsOf(probe)[0]?.["score"])
    expect(rankOf(controlScore)).toBe(1)
    // Counting the three unreadable chunks would give 0.015625 (rank 4).
    expect(probeScore).toBe(controlScore)
    expect((probe["explain"] as Json)["candidates"]).toEqual((control["explain"] as Json)["candidates"])
    for (const body of [control, probe]) {
      const hit = hitsOf(body)[0]
      const fused = ((hit?.["explain"] as Json)["fused"] as Json)
      expect(fused["score"]).toBe(hit?.["score"])
      expect(fused["rank"]).toBe(1)
    }
  })

  test("no controls: with one readable candidate and no rerank the score still excludes out-of-root chunks", async () => {
    const control = await search({ query: CONTROL }, world.agent.token)
    const probe = await search({ query: SECRET }, world.agent.token)
    expect(hitsOf(probe).map((hit) => hit["path"])).toEqual(["/team/bait.md"])
    expect(hitsOf(probe)[0]?.["score"]).toBe(hitsOf(control)[0]?.["score"])
  })

  test("rerank: false behaves the same", async () => {
    const control = await search({ query: CONTROL, rerank: false }, world.agent.token)
    const probe = await search({ query: SECRET, rerank: false }, world.agent.token)
    expect(hitsOf(probe).map((hit) => hit["path"])).toEqual(["/team/bait.md"])
    expect(hitsOf(probe)[0]?.["score"]).toBe(hitsOf(control)[0]?.["score"])
  })

  test("a member without a read root: three private memories of another Agent do not enter the score, with or without include", async () => {
    await setMember(world, "principal-carol", { role: "editor", read_root: null })
    try {
      const rows = (await world.fixture.admin.query<{ memory_scope: string | null }>(
        "SELECT memory_scope FROM entries WHERE id = ANY($1::text[])", [privateIds])).rows
      expect(rows.length).toBe(3)
      expect(rows.every((row) => row.memory_scope === "agent:principal-editor")).toBe(true)
      for (const extra of [{ include: ["memory"] }, {}]) {
        const control = await search({ query: CONTROL, tier: "fast", explain: true, ...extra }, world.carol.token)
        const probe = await search({ query: MEMORY_SECRET, tier: "fast", explain: true, ...extra }, world.carol.token)
        expect(JSON.stringify(hitsOf(probe))).not.toContain("decision 0")
        expect(hitsOf(probe).length).toBe(1)
        expect(rankOf(Number(hitsOf(control)[0]?.["score"]))).toBe(1)
        // Counting the unreadable memories would give rank 4.
        expect(hitsOf(probe)[0]?.["score"]).toBe(hitsOf(control)[0]?.["score"])
        expect((((hitsOf(probe)[0]?.["explain"]) as Json)["fused"] as Json)["score"]).toBe(hitsOf(probe)[0]?.["score"])
      }
    } finally {
      await setMember(world, "principal-carol", { role: "editor", read_root: "/team" })
    }
  })

  test("an Agent still finds its own private memory: the pushed-down filter keeps the exception that the read root does not restrict it", async () => {
    const own = await search({ query: MEMORY_SECRET, tier: "fast", include: ["memory"] }, world.agent.token)
    expect(hitsOf(own).length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(hitsOf(own))).toContain("decision")
    expect(JSON.stringify(hitsOf(own))).not.toContain("/hr/")
  })

  test("context pack: omitted.max_score and the entries contain nothing out of root, and the probe and control packs have the same shape", async () => {
    const pack = async (task: string) => ok<Json>(send(world, "POST", "/v2/retrieval/context", { task, rerank: false }, world.agent.token))
    const control = await pack(CONTROL)
    const probe = await pack(SECRET)
    expect(JSON.stringify(probe)).not.toContain("/hr/")
    expect(probe["omitted"]).toEqual(control["omitted"])
  })

  test("lexical candidate slots: unreadable chunks take no slot, so with a candidate limit of 1 the in-root chunk is still a candidate", async () => {
    const engine = withEngineTenant(world.fixture.engine, TREE_TENANT)
    const auth = agentAuth()
    const filter = buildCloudRetrievalFilter(auth, [TREE_SPACE], undefined)
    const authority: CandidateAuthority = { principalId: auth.principal_id, spaceAccessMode: spaceAccessMode(auth), agentGrantId: auth.principal_id, readScope: true }
    const unscoped = await ftsBranch(engine, SECRET, filter, 1)
    const scoped = await ftsBranch(engine, SECRET, filter, 1, undefined, undefined, false, undefined, undefined, authority)
    const bait = (await world.fixture.admin.query<{ id: string }>(
      "SELECT c.id FROM chunks c JOIN path_nodes n ON n.entry_id = c.entry_id WHERE n.name_key = 'bait.md'")).rows.map((row) => row.id)
    // Without pushdown the only slot goes to an out-of-root chunk.
    expect(unscoped.length).toBe(1)
    expect(bait).not.toContain(unscoped[0]?.chunkId)
    expect(scoped.map((ref) => ref.chunkId)).toEqual([bait.find((id) => id === scoped[0]?.chunkId)])
  })

  function agentAuth(): AuthContext {
    return {
      principal_id: PrincipalIdSchema.parse("principal-editor"), tenant_id: TenantIdSchema.parse(TREE_TENANT), roles: ["agent"],
      entitlements: [], capabilities: ["knowledge:read"], path_scoped: true, api_key: { key_id: world.agent.id },
    }
  }

  test("an unrestricted caller (the owner) gets identical hits, order and scores with and without pushdown and re-fusion", async () => {
    const engine = withEngineTenant(world.fixture.engine, TREE_TENANT)
    const auth: AuthContext = {
      principal_id: PrincipalIdSchema.parse("principal-alice"), tenant_id: TenantIdSchema.parse(TREE_TENANT), roles: ["tenant_admin"],
      entitlements: [], capabilities: ["knowledge:read"], path_scoped: true,
    }
    const filter = buildCloudRetrievalFilter(auth, [TREE_SPACE], undefined)
    const boundary: RecallAuthorityBoundary = {
      durableFilter: filter, spacePrincipalId: auth.principal_id, spaceAccessMode: spaceAccessMode(auth),
      footprintScope: undefined, footprintCandidates: new Map(),
    }
    const authority: CandidateAuthority = { principalId: auth.principal_id, spaceAccessMode: spaceAccessMode(auth), readScope: false }
    let compared = 0
    for (const query of [SECRET, CONTROL, "plan", "filler3 filler7", "inside deep other"]) {
      for (const semantic of [true, false]) {
        const policy = resolveRecallPolicy({ topK: 10, profile: undefined }, engine.env)
        const base = { engine, traceId: "trc_before_after", query, filter, policy, ...(semantic ? {} : { semantic: false as const }) }
        const before = await collectCloudCandidates(base)
        const after = await collectCloudCandidates({ ...base, authority })
        expect(after.hits).toEqual(before.hits)
        const selection = {
          engine, traceId: "trc_before_after", query, boundary, rerankPool: policy.rerankPool,
          rerankTopN: (size: number) => Math.min(policy.rerankTopN, size), rerankMinScore: undefined, topK: 10,
          maxChunksPerEntry: policy.maxChunksPerEntry,
        }
        for (const skip of [{}, { skipRerank: "caller" as const }]) {
          const old = await selectAuthorizedRecallHits({ ...selection, ...skip, candidates: before.hits })
          const now = await selectAuthorizedRecallHits({ ...selection, ...skip, candidates: after.hits, readableFusion: after.fusionBranches })
          expect(now.hits).toEqual(old.hits)
          expect(now.hits.map((hit) => hit.score)).toEqual(old.hits.map((hit) => hit.score))
          expect(now.funnel).toEqual(old.funnel)
          compared += old.hits.length
        }
      }
    }
    // The compared set is not empty.
    expect(compared).toBeGreaterThan(10)
  })
})
