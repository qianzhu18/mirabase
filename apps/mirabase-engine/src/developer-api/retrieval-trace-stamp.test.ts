import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { TRACE_COUNTS_READABLE } from "../cloud-api/request-logs/trace-read.js"
import { traceCountsStamp } from "../cloud-api/resources/retrieval-trace.js"
import { INSIDE_WORD, openReadWorld, send, type ReadWorld } from "./read-root-test-support.js"
import { TREE_TENANT } from "./tree-test-support.js"

// `GET /v2/retrieval/traces/{id}` returns every `recall_traces` row of the caller, including rows written before counts
// were authorization-aware. In those rows `fts_count` and `fused_count` were counted before authorization, which would
// tell a member with a read root how many out-of-root candidates mention a word. Rows written by the developer API
// carry a stamp (`retrieval.counts`); rows without it do not expose branch and fusion counts.

type Json = Record<string, unknown>

async function ok<T = Json>(pending: Response | Promise<Response>): Promise<T> {
  const response = await pending
  const text = await response.clone().text()
  if (response.status >= 300) throw new Error(`expected 2xx, got ${String(response.status)}: ${text}`)
  return await response.json() as T
}

/**
 * The part of the `/outside.md` text that appears only outside the read root (the rest of `OUTSIDE_WORD` appears on
 * both sides).
 */
const OUTSIDE_ONLY = "猕猴桃"

/**
 * The row shape an earlier release wrote for one of carol's searches: nothing returned and 3 lexical candidates
 * counted, all outside her read root.
 */
const BEFORE_UPGRADE = {
  surface: "cloud", principal_id: "principal-carol", vector_count: 0, entry_vector_count: 0, fts_count: 3,
  fact_projection_count: 0, episode_relation_projection_count: 0, fused_count: 3, ranked_count: 0, final_count: 0,
  rerank_applied: false, partial: false, duration_ms: 12, stages: [],
}

describe("retrieval trace counts are exposed only for stamped rows", () => {
  let world: ReadWorld
  beforeAll(async () => { world = await openReadWorld() }, 120_000)
  afterAll(async () => { await world.fixture.close() })

  const insertTrace = (id: string, retrieval: Json) => world.fixture.admin.query(
    `INSERT INTO recall_traces (id, tenant, principal_id, question, mode, answer, citations, retrieval)
     VALUES ($1, $2, 'principal-carol', 'layoff', 'retrieve', NULL, '[]'::jsonb, $3::jsonb)`,
    [id, TREE_TENANT, JSON.stringify(retrieval)],
  )
  const readTrace = (id: string, token: string) => ok<Json>(send(world, "GET", `/v2/retrieval/traces/${id}`, undefined, token))
  const search = (query: string, token: string) => ok<Json>(send(world, "POST", "/v2/retrieval/search", { query }, token))

  test("an unstamped row is readable without branch and fusion counts; counts taken after authorization are returned", async () => {
    await insertTrace("trc_before_upgrade", BEFORE_UPGRADE)
    const summary = (await readTrace("trc_before_upgrade", world.carol.token))["summary"] as Json
    expect(summary).not.toHaveProperty("candidates")
    expect(summary).not.toHaveProperty("fused_count")
    expect(JSON.stringify(summary)).not.toContain("3")
    expect(summary).toMatchObject({ ranked_count: 0, final_count: 0, rerank_applied: false, partial: false, duration_ms: 12 })
    // A manager reading the same row gets the same: the two numbers do not count readable candidates, so they are wrong
    // for anyone.
    const managerView = (await readTrace("trc_before_upgrade", world.admin.token))["summary"] as Json
    expect(managerView).not.toHaveProperty("candidates")
    expect(managerView).not.toHaveProperty("fused_count")
  })

  test("a wrong stamp value is rejected: only the writer's stamp is accepted", async () => {
    await insertTrace("trc_other_stamp", { ...BEFORE_UPGRADE, counts: "all" })
    const summary = (await readTrace("trc_other_stamp", world.carol.token))["summary"] as Json
    expect(summary).not.toHaveProperty("candidates")
    expect(summary).not.toHaveProperty("fused_count")
  })

  test("rows written by search carry the stamp and count only readable candidates: 0 for an out-of-root word and the real count for an in-root word", async () => {
    const outside = await search(OUTSIDE_ONLY, world.carol.token)
    expect(outside["data"]).toEqual([])
    const stored = (await world.fixture.admin.query<{ retrieval: Json }>(
      "SELECT retrieval::jsonb AS retrieval FROM recall_traces WHERE id = $1", [outside["trace_id"]])).rows[0]?.retrieval
    expect(stored).toMatchObject({ counts: TRACE_COUNTS_READABLE, fts_count: 0, fused_count: 0 })
    const outsideSummary = (await readTrace(String(outside["trace_id"]), world.carol.token))["summary"] as Json
    expect(outsideSummary).toMatchObject({ candidates: { lexical: 0 }, fused_count: 0 })
    // The owner, who can read the word, gets a count for it: a stamp does not mean always 0.
    const owner = await search(OUTSIDE_ONLY, world.admin.token)
    expect((owner["data"] as Json[]).length).toBe(1)
    const ownerSummary = (await readTrace(String(owner["trace_id"]), world.admin.token))["summary"] as Json
    expect(ownerSummary).toMatchObject({ candidates: { lexical: 1 }, fused_count: 1 })
    const inside = await search(INSIDE_WORD, world.carol.token)
    const insideSummary = (await readTrace(String(inside["trace_id"]), world.carol.token))["summary"] as Json
    expect(insideSummary).toMatchObject({ candidates: { lexical: 1 }, fused_count: 1 })
  })
})

describe("the stamp follows developer API identities only", () => {
  const base: AuthContext = Object.freeze({
    principal_id: PrincipalIdSchema.parse("principal-a"), tenant_id: TenantIdSchema.parse("tenant-a"), roles: [], entitlements: [], capabilities: [],
  })

  test("`/v1` identities have no `path_scoped`: the trace gains no key", () => {
    expect(traceCountsStamp(base)).toEqual({})
    expect(Object.keys({ stages: [], ...traceCountsStamp(base) })).toEqual(["stages"])
  })

  test("a developer API identity is stamped", () => {
    expect(traceCountsStamp({ ...base, path_scoped: true })).toEqual({ counts: "readable" })
  })
})
