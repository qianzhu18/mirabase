import { afterAll, beforeAll, expect, test } from "vitest"

import type { AnswerContext } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { clearFeedbackWeightCache, refreshTenantFeedback } from "../recall/context-router/feedback-weights.js"
import { NOOP_CONTEXT_PLANNER, PlannerCache, type ContextPlanner } from "../recall/context-router/planner.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// With planning limited to deep (`MIRABASE_CONTEXT_PLANNER=deep`; the default is off, which plans nowhere) and feedback
// weighting off, standard context and answer responses are identical to those of an engine with no planner and no
// feedback. Same data and same engine, with only the planner implementation swapped and 30 packs with feedback added:
// every byte except `pack_id` matches.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let plannerCalls = 0
let planner: ContextPlanner = NOOP_CONTEXT_PLANNER
const answered: (readonly AnswerContext[])[] = []

/**
 * `MIRABASE_CONTEXT_PLANNER=deep`: has a model and plans only in deep. The default is no planning, that is
 * `NOOP_CONTEXT_PLANNER`.
 */
const DEFAULT_PLANNER: ContextPlanner = {
  configured: true, tiers: new Set(["deep"] as const), timeoutMs: 1_500, model: "stub", cache: new PlannerCache(),
  plan: async () => {
    plannerCalls += 1
    return { kind: "generated", json: JSON.stringify({ kind: "debugging", needs: [{ q: "session cookie" }, { q: "login code", implicit: true }], files: ["auth.yaml"] }) }
  },
}

function relevance(query: string, text: string): number {
  const words = query.toLowerCase().split(/[^a-z0-9-]+/u).filter((word) => word.length >= 3)
  if (words.length === 0) return 0
  return Math.min(0.95, 0.05 + words.filter((word) => text.toLowerCase().includes(word)).length / words.length)
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    answerer: {
      async generateAnswer(_question, contexts) {
        answered.push(contexts)
        return { kind: "generated", answer: `stub answer [${contexts[0]?.label ?? "c1"}].` }
      },
    },
    engineOverrides: {
      contextPlanner: {
        get configured() { return planner.configured }, get tiers() { return planner.tiers }, get timeoutMs() { return planner.timeoutMs },
        get model() { return planner.model }, get cache() { return planner.cache }, plan: (input, signal) => planner.plan(input, signal),
      },
      reranker: { model: "parity", async rerank(query, candidates) { return candidates.map((candidate) => ({ index: candidate.index, score: relevance(query, candidate.text) })) } },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  const files = fileClient(app, () => admin.token)
  await files.write("/src/login.ts", "export function login(user) { return createSession(user) } // login entry point")
  await files.write("/config/auth.yaml", "session cookie settings: ttl 30 minutes, secure flag on, login session")
  await files.write("/docs/onboarding.md", "welcome to the team, read the handbook first")
  await files.write("/docs/release.md", "release process: tag, build, publish. The login fix shipped on Friday.")
  await files.write("/data/orders.csv", "month,units\n2026-09,300\n2026-10,1320\n")
  await processUntilIdle(fixture.engine)
}, 120_000)

afterAll(async () => {
  await fixture.close()
})

const CONTEXT_CASES: readonly Readonly<Record<string, unknown>>[] = [
  { task: "fix the login failure and check the session cookie", tier: "standard" },
  { task: "fix the login failure", tier: "standard", explain: true },
  { task: "when did the login fix ship?", tier: "standard", render: "compact" },
  { task: "how many units in total were sold", tier: "standard", render: "text" },
  { task: "fix the login failure", tier: "standard", weights: { knowledge: 0.2, files: 1 } },
  { task: "audit what changed in login.ts", tier: "standard", purpose: "audit" },
  { task: "fix the login failure", tier: "standard", budget_tokens: 600 },
  { task: "fix the login failure", tier: "fast" },
]

/**
 * Only the pack id differs between runs. It is a random string inside the counted text, and cl100k tokenizes it into a
 * few more or fewer tokens each time, so the pack's `tokens_used` and the derived `unused_tokens` jitter. Items,
 * per-source usage and rules are compared exactly.
 */
function stable(body: unknown): unknown {
  return JSON.parse(JSON.stringify(body, (key, value: unknown) => (key === "pack_id" ? "<pack>" : key === "tokens_used" || key === "unused_tokens" ? "<jitter>" : value)))
}

async function snapshot(): Promise<unknown> {
  const results: unknown[] = []
  for (const body of CONTEXT_CASES) {
    const response = await app.request("/v2/retrieval/context", { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })
    results.push({ status: response.status, body: stable(await response.json()) })
  }
  answered.length = 0
  const response = await app.request("/v2/retrieval/answer", { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ question: "when did the login fix ship?" }) })
  results.push({ status: response.status, body: stable(await response.json()), contexts: answered.map((contexts) => contexts.map((context) => [context.label, context.text])) })
  return results
}

test("with planning only in deep, standard context and answer are identical to having no planner and no feedback", async () => {
  planner = NOOP_CONTEXT_PLANNER
  const baseline = await snapshot()
  for (let index = 0; index < 30; index += 1) {
    const id = `trc_parity_${String(index)}`
    await fixture.admin.query(
      "INSERT INTO recall_traces (id, tenant, principal_id, question, mode, citations, retrieval) VALUES ($1, 'tenant-acme', $2, '', 'context', $3, '{}')",
      [id, `principal-${String(index % 5)}`, JSON.stringify([{ citation_id: "c1", source: "knowledge" }, { citation_id: "c2", source: "changes" }])],
    )
    await fixture.admin.query("INSERT INTO context_pack_feedback (pack_id, tenant, principal_id, used_citation_ids) VALUES ($1, 'tenant-acme', $2, ARRAY['c1'])", [id, `principal-${String(index % 5)}`])
  }
  clearFeedbackWeightCache()
  await refreshTenantFeedback(fixture.engine, "tenant-acme")
  planner = DEFAULT_PLANNER
  const withDefaults = await snapshot()
  expect(withDefaults).toEqual(baseline)
  expect(plannerCalls).toBe(0)
})
