import { afterEach, beforeEach, expect, test } from "vitest"

import { DeveloperContextResponseSchema, type DeveloperContextResponse } from "../cloud-api/resources/developer-retrieval-contract.js"
import { processUntilIdle } from "../ingest.js"
import { cachedFeedbackMultipliers, clearFeedbackWeightCache, readFeedbackPacks, refreshTenantFeedback } from "../recall/context-router/feedback-weights.js"
import { NOOP_CONTEXT_PLANNER, PlannerCache, type ContextPlanner, type PlannerCallResult } from "../recall/context-router/planner.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, FILES } from "./file-test-support.js"

// The planning step of the context compiler: real routes, a real key and a real database; the planner and reranker are
// fakes that look at the query. Covered: each planned need gets its own search and implied needs come back (fixing a
// login failure needs the auth configuration); a failed plan falls back to the rules with the same result as no
// planner; `fast` never touches the planner; planned queries, file names and weights cannot exceed authorization; task
// and plan text stay out of `rules_fired` and traces; the coverage follow-up search in `deep`; the tenant's own
// feedback.

const CONTEXT = "/v2/retrieval/context"
const FOREIGN_SPACE = "col-planner-foreign"
const TASK = "fix the login failure"
const LOGIN = "export function login(user) { return createSession(user) } // login entry point"
const AUTH = "session cookie settings: ttl 30 minutes, secure flag on, oauth provider github"
const ONBOARDING = "welcome to the team, read the handbook first"
const CANARY = "CANARY-PLANNER session cookie settings for the board"
/**
 * Every need has at least two candidates: with a single strong lexical candidate the selection stage skips reranking
 * and that pass has no scores (`recall-selection.ts`).
 */
const FILLER = "misc function settings entry list"

/** Relevant when half of the query's content words (three letters or more) appear in the candidate. */
function relevance(query: string, text: string): number {
  const words = query.toLowerCase().split(/[^a-z0-9-]+/u).filter((word) => word.length >= 3)
  if (words.length === 0) return 0
  const hits = words.filter((word) => text.toLowerCase().includes(word)).length
  return hits / words.length >= 0.5 ? 0.9 : 0.02
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let narrow: SeededApiKey
let queries: string[]
/**
 * The rerank stub fails outright the first time for these queries, simulating a first pass that finds nothing: a pass
 * without rerank scores is dropped whole.
 */
let coldOnce: Set<string>
let plannerOutput: () => Promise<PlannerCallResult>
let plannerCalls: number
let planner: ContextPlanner

function stubPlanner(timeoutMs = 300): ContextPlanner {
  return {
    configured: true, tiers: new Set(["standard", "deep"] as const), timeoutMs, model: "stub", cache: new PlannerCache(),
    plan: () => {
      plannerCalls += 1
      return plannerOutput()
    },
  }
}

const PLAN = {
  kind: "debugging",
  needs: [
    { q: "login function entry point", src: ["knowledge", "files"] },
    { q: "session cookie settings", src: ["knowledge"], implicit: true },
    { q: "CANARY-PLANNER board settings", src: ["knowledge"] },
  ],
  weights: { knowledge: 0.8, files: 0.5, agent_profile: 1 },
  files: ["canary.md"],
}

/**
 * For cases whose name carries this marker the engine turns on feedback weighting
 * (`MIRABASE_CONTEXT_FEEDBACK_WEIGHTS=on`); the rest use the default (off).
 */
const FEEDBACK_ON = "[反馈开关打开]"
let engineEnv: Readonly<Record<string, string>> = FILE_ENV

beforeEach(async (context) => {
  engineEnv = context.task.name.includes(FEEDBACK_ON) ? { ...FILE_ENV, MIRABASE_CONTEXT_FEEDBACK_WEIGHTS: "on" } : FILE_ENV
  queries = []
  coldOnce = new Set()
  plannerCalls = 0
  plannerOutput = async () => ({ kind: "generated", json: JSON.stringify(PLAN) })
  planner = stubPlanner()
  clearFeedbackWeightCache()
  fixture = await createApiKeyFixture({
    engineEnv, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      // Each case swaps the implementation by assigning `planner`: the engine holds this forwarding object.
      contextPlanner: {
        get configured() { return planner.configured },
        get tiers() { return planner.tiers },
        get timeoutMs() { return planner.timeoutMs },
        get model() { return planner.model },
        get cache() { return planner.cache },
        plan: (input, signal) => planner.plan(input, signal),
      },
      reranker: {
        model: "context-planner",
        async rerank(query, candidates) {
          queries.push(query)
          if (coldOnce.delete(query)) throw new Error("reranker unavailable")
          return candidates.map((candidate) => ({ index: candidate.index, score: relevance(query, candidate.text) }))
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'board', 'principal-alice')", [FOREIGN_SPACE])
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(engineEnv)
  const files = fileClient(app, () => admin.token)
  await files.write("/src/login.ts", LOGIN)
  await files.write("/config/auth.yaml", AUTH)
  await files.write("/docs/onboarding.md", ONBOARDING)
  await files.write("/docs/misc.md", FILLER)
  await fileClient(app, () => admin.token, FILES.replace("col-default-alice", FOREIGN_SPACE)).write("/board/canary.md", CANARY)
  await processUntilIdle(fixture.engine)
  // Newly written files are all nominated as recent changes, and nominated chunks skip the relevance floor: moving the
  // changes more than seven days back leaves only what retrieval selects.
  await fixture.admin.query("UPDATE space_change_events SET created_at = created_at - interval '30 days'")
  // Same principal, with the key narrowed to one Space: content in the other Space exists but this key cannot reach it.
  narrow = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-alice"] })
})

afterEach(async () => {
  await fixture.close()
})

async function context(body: Readonly<Record<string, unknown>>, token = narrow.token): Promise<DeveloperContextResponse> {
  const response = await app.request(CONTEXT, { method: "POST", headers: keyHeaders(token), body: JSON.stringify({ task: TASK, ...body }) })
  expect(response.status, await response.clone().text()).toBe(200)
  return DeveloperContextResponseSchema.parse(await response.json())
}

const paths = (result: DeveloperContextResponse, source = "knowledge") =>
  [...new Set(result.items.filter((item) => item.source === source).map((item) => item.path))].sort()

/** `pack_id` differs each time and the token counts jitter with it: compare content, not these. */
function comparable(result: DeveloperContextResponse) {
  return { items: result.items.map(({ citation_id: _c, ...item }) => item), sources: result.route.sources.map(({ used: _u, budget: _b, ...source }) => source) }
}

test("a successful plan: each need gets its own search and the implied auth configuration comes back; task and plan text stay out of rules_fired and traces", async () => {
  const result = await context({ explain: true })
  expect(plannerCalls).toBe(1)
  expect(queries).toEqual(expect.arrayContaining([TASK, "login function entry point", "session cookie settings"]))
  expect(paths(result)).toContain("/config/auth.yaml")
  expect(result.route.rules_fired).toEqual(expect.arrayContaining(["planner:planned", "purpose:planned:coding", "budget:table:kind:debugging"]))
  const rules = result.route.rules_fired.join(" ")
  for (const text of [TASK, "login", "session", "CANARY", "auth.yaml"]) expect(rules).not.toContain(text)
  expect(result.explain?.plan).toMatchObject({
    status: "planned", task_kind: "debugging", needs: [
      { query: "login function entry point", sources: ["knowledge", "files"], implicit: false },
      { query: "session cookie settings", sources: ["knowledge"], implicit: true },
      { query: "CANARY-PLANNER board settings", sources: ["knowledge"], implicit: false },
    ],
  })
  const trace = await fixture.admin.query<{ readonly row: string }>("SELECT row_to_json(t)::text AS row FROM recall_traces t WHERE id = $1", [result.pack_id])
  expect(trace.rows).toHaveLength(1)
  for (const text of [TASK, "login function", "session cookie", "CANARY", "auth.yaml"]) expect(trace.rows[0]?.row).not.toContain(text)
  // Asking the same sentence again hits the cache without calling the model.
  expect((await context({})).route.rules_fired).toContain("planner:cache_hit")
  expect(plannerCalls).toBe(1)
})

test("a plan cannot exceed authorization: queries, named files and weights reach neither Spaces outside the narrowing nor disabled sources", async () => {
  const result = await context({ explain: true })
  expect(JSON.stringify(result)).not.toContain("CANARY-PLANNER session")
  expect(result.scope_used.space_ids).toEqual(["col-default-alice"])
  // A human identity has no agent profile: the source stays off even when the plan gives it weight 1.
  expect(result.route.sources.map((source) => source.source)).not.toContain("agent_profile")
  expect(result.route.rules_fired).toContain("source:off:agent_profile:not_agent_caller")
  // The same plan with an unnarrowed key: the canary comes in, which shows the check above is not vacuous.
  clearFeedbackWeightCache()
  const wide = await context({}, admin.token)
  expect(JSON.stringify(wide)).toContain("CANARY-PLANNER")
})

test("a planner timeout falls back to the rules with the same result as no planner; the fast tier never asks the planner", async () => {
  plannerOutput = () => new Promise(() => undefined)
  planner = stubPlanner(80)
  const timedOut = await context({})
  expect(timedOut.route.rules_fired).toContain("planner:fallback:timeout")
  planner = NOOP_CONTEXT_PLANNER
  const rules = await context({})
  expect(rules.route.rules_fired.filter((rule) => rule.startsWith("planner:"))).toEqual([])
  expect(comparable(timedOut)).toEqual(comparable(rules))
  expect(timedOut.route.rules_fired.filter((rule) => !rule.startsWith("planner:"))).toEqual(rules.route.rules_fired)

  planner = stubPlanner()
  plannerCalls = 0
  const fastPlanned = await context({ tier: "fast" })
  expect(plannerCalls).toBe(0)
  planner = NOOP_CONTEXT_PLANNER
  const fastRules = await context({ tier: "fast" })
  expect(comparable(fastPlanned)).toEqual(comparable(fastRules))
  expect({ ...fastPlanned.route, unused_tokens: 0, sources: [] }).toEqual({ ...fastRules.route, unused_tokens: 0, sources: [] })
})

test("invalid output and call errors both fall back with fixed reasons; no planning when the caller turns rerank off", async () => {
  plannerOutput = async () => ({ kind: "generated", json: "{\"kind\": \"lookup\", \"needs\": []}" })
  expect((await context({})).route.rules_fired).toContain("planner:fallback:invalid_schema")
  plannerOutput = async () => ({ kind: "failed", reason: "error" })
  planner = stubPlanner()
  expect((await context({ task: "another task" })).route.rules_fired).toContain("planner:fallback:error")
  const off = await context({ task: "third task", rerank: false, explain: true })
  expect(off.route.rules_fired).toContain("planner:skipped:rerank_off")
  expect(off.explain?.plan).toEqual({ status: "skipped", reason: "rerank_off", latency_ms: 0 })
})

test("deep: a need without support in the first pass gets one follow-up search merged into the pack; standard does not", async () => {
  plannerOutput = async () => ({ kind: "generated", json: JSON.stringify({ kind: "debugging", needs: [{ q: "login function entry point" }, { q: "session cookie settings", implicit: true }] }) })
  coldOnce = new Set(["session cookie settings"])
  const standard = await context({ tier: "standard", explain: true })
  expect(paths(standard)).not.toContain("/config/auth.yaml")
  expect(standard.route.rules_fired.some((rule) => rule.startsWith("coverage:"))).toBe(false)

  coldOnce = new Set(["session cookie settings"])
  const deep = await context({ tier: "deep", task: "fix the login failure please", explain: true })
  expect(deep.route.rules_fired).toEqual(expect.arrayContaining(["coverage:gaps:1", "coverage:filled:1"]))
  expect(paths(deep)).toContain("/config/auth.yaml")
  expect(deep.explain?.plan?.coverage).toEqual({ gaps: 1, filled: 1 })
})

async function seedFeedback(tenant: string, principal: string, packs: number): Promise<void> {
  for (let index = 0; index < packs; index += 1) {
    const id = `trc_feedback_${tenant}_${principal}_${String(index)}`
    const citations = [
      { citation_id: "c1", source: "knowledge" }, { citation_id: "c2", source: "knowledge" },
      { citation_id: "c3", source: "changes" }, { citation_id: "c4", source: "changes" },
    ]
    await fixture.admin.query(
      "INSERT INTO recall_traces (id, tenant, principal_id, question, mode, citations, retrieval) VALUES ($1, $2, $3, '', 'context', $4, '{}')",
      [id, tenant, principal, JSON.stringify(citations)],
    )
    await fixture.admin.query(
      "INSERT INTO context_pack_feedback (pack_id, tenant, principal_id, used_citation_ids) VALUES ($1, $2, $3, ARRAY['c1', 'c2'])",
      [id, tenant, principal],
    )
  }
}

test("feedback weighting is off by default: with enough feedback the standard shares still do not move", async () => {
  planner = NOOP_CONTEXT_PLANNER
  const before = await context({})
  await seedFeedback("tenant-acme", "principal-alice", 30)
  await refreshTenantFeedback(fixture.engine, "tenant-acme")
  const after = await context({})
  expect(after.route.rules_fired).not.toContain("weights:feedback")
  expect(after.route.sources.map(({ used: _u, ...source }) => source)).toEqual(before.route.sources.map(({ used: _u, ...source }) => source))
})

test(`${FEEDBACK_ON} 反馈只调这个租户自己的份额：别的租户的回报一点不影响；fast 不用；请求不等数据库`, async () => {
  planner = NOOP_CONTEXT_PLANNER
  await seedFeedback("tenant-beta", "principal-bob", 30)
  await refreshTenantFeedback(fixture.engine, "tenant-acme")
  const untouched = await context({})
  expect(untouched.route.rules_fired).not.toContain("weights:feedback")
  for (const principal of ["principal-alice", "principal-p2", "principal-p3", "principal-p4"]) await seedFeedback("tenant-acme", principal, 8)
  clearFeedbackWeightCache()
  // The cache is empty: this request does not wait for the database and proceeds without feedback while the computation
  // runs in the background.
  const first = await context({})
  expect(first.route.rules_fired).not.toContain("weights:feedback")
  await refreshTenantFeedback(fixture.engine, "tenant-acme")
  const adjusted = await context({})
  expect(adjusted.route.rules_fired).toContain("weights:feedback")
  const knowledge = (result: DeveloperContextResponse) => result.route.sources.find((source) => source.source === "knowledge")?.budget ?? 0
  const changes = (result: DeveloperContextResponse) => result.route.sources.find((source) => source.source === "changes")?.budget ?? 0
  expect(changes(adjusted)).toBeLessThanOrEqual(changes(untouched))
  expect(knowledge(adjusted)).toBeGreaterThanOrEqual(knowledge(untouched))
  expect((await context({ tier: "fast" })).route.rules_fired).not.toContain("weights:feedback")
  expect((await context({ weights: { knowledge: 1 } })).route.rules_fired).not.toContain("weights:feedback")
})

test(`${FEEDBACK_ON} 一个主体刷回报挪不到边界；再回报同一个包不让它变新`, async () => {
  await seedFeedback("tenant-acme", "principal-alice", 60)
  clearFeedbackWeightCache()
  await refreshTenantFeedback(fixture.engine, "tenant-acme")
  const alone = cachedFeedbackMultipliers(fixture.engine, "tenant-acme") ?? {}
  for (const value of Object.values(alone)) {
    expect(value).toBeGreaterThan(0.94)
    expect(value).toBeLessThan(1.07)
  }
  // The first feedback was 60 days ago and another came just now: decay uses the time of the first.
  await fixture.admin.query("UPDATE context_pack_feedback SET created_at = now() - interval '60 days', updated_at = now() WHERE tenant = 'tenant-acme'")
  const packs = await readFeedbackPacks(fixture.engine, "tenant-acme")
  expect(packs.length).toBeGreaterThan(0)
  for (const pack of packs) expect(pack.ageDays).toBeGreaterThan(59)
})

test("file names invented by the plan and absent from the task are not pinned: they must pass the relevance floor", async () => {
  await fileClient(app, () => admin.token).write("/hr/salaries.md", "SALARY-SHEET: alice 100k, bob 90k")
  await processUntilIdle(fixture.engine)
  await fixture.admin.query("UPDATE space_change_events SET created_at = created_at - interval '30 days'")
  plannerOutput = async () => ({ kind: "generated", json: JSON.stringify({ kind: "debugging", needs: [{ q: "login function entry point" }], files: ["salaries.md", "onboarding.md"] }) })
  const result = await context({ task: "fix the login failure invented" })
  expect(JSON.stringify(result)).not.toContain("SALARY-SHEET")
  expect(result.items.filter((item) => item.source === "files")).toEqual([])
  // Names written in the task are still pinned.
  plannerOutput = async () => ({ kind: "generated", json: JSON.stringify({ kind: "debugging", needs: [{ q: "login function entry point" }], files: ["salaries.md"] }) })
  const literal = await context({ task: "check salaries.md for the login failure" })
  expect(literal.items.some((item) => item.path === "/hr/salaries.md")).toBe(true)
})

test("another key of the same principal cannot see this key's plan cache", async () => {
  const other = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-default-alice"] })
  const secret = "draft the layoff list for the platform team"
  expect((await context({ task: secret }, narrow.token)).route.rules_fired).toContain("planner:planned")
  expect((await context({ task: secret }, narrow.token)).route.rules_fired).toContain("planner:cache_hit")
  const probe = await context({ task: secret, explain: true }, other.token)
  expect(probe.route.rules_fired).toContain("planner:planned")
  expect(probe.explain?.plan?.status).toBe("planned")
  expect(plannerCalls).toBe(2)
})

test("the deep coverage follow-up repacks without exceeding a small budget", async () => {
  plannerOutput = async () => ({ kind: "generated", json: JSON.stringify({ kind: "debugging", needs: [{ q: "login function entry point" }, { q: "session cookie settings", implicit: true }] }) })
  for (const budget of [500, 700, 1_000]) {
    coldOnce = new Set(["session cookie settings"])
    const result = await context({ tier: "deep", task: `fix the login failure ${String(budget)}`, budget_tokens: budget })
    expect(result.tokens_used).toBeLessThanOrEqual(budget)
    expect(result.route.rules_fired.some((rule) => rule.startsWith("coverage:gaps:"))).toBe(true)
  }
})
