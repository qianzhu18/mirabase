import { createHash } from "node:crypto"

import { expect, test } from "vitest"

import { CONTEXT_PLANNER_PROMPT_VERSION, CONTEXT_PLANNER_SYSTEM_PROMPT, parsePlannerOutput, PlannerCache, plannerCacheKey, plannerCredential, plannerUserPrompt } from "./planner.js"

const ALL = ["memory", "skills", "files", "changes", "knowledge"] as const
const CONTEXT: { readonly tier: "standard" | "deep"; readonly sources: typeof ALL; readonly today: string } = { tier: "standard", sources: ALL, today: "2026-11-20" }

function planned(json: unknown, context = CONTEXT) {
  const result = parsePlannerOutput(JSON.stringify(json), context)
  if (result.kind !== "planned") throw new Error(`expected a plan, got ${result.reason}`)
  return result.plan
}

test("accepts a valid plan as is, with missing booleans as false", () => {
  const plan = planned({
    kind: "debugging",
    needs: [{ q: "login handler code", src: ["knowledge", "files"] }, { q: "auth session config", src: ["knowledge"], implicit: true }],
    weights: { knowledge: 0.7, files: 0.4 },
    time: null,
    files: ["src/auth/login.ts"],
    entities: ["Atlas"],
  })
  expect(plan).toEqual({
    kind: "debugging",
    needs: [
      { query: "login handler code", sources: ["knowledge", "files"], implicit: false },
      { query: "auth session config", sources: ["knowledge"], implicit: true },
    ],
    weights: { knowledge: 0.7, files: 0.4 },
    aggregate: false,
    current: false,
    files: ["login.ts"],
    entities: ["Atlas"],
  })
})

test("disabled and unknown sources are dropped: the model cannot grant a source the caller does not have", () => {
  const plan = planned({
    kind: "personal",
    needs: [{ q: "user diet preferences", src: ["agent_profile", "memory", "secrets"] }],
    weights: { agent_profile: 1, memory: 0.9, secrets: 1 },
  })
  expect(plan.needs[0]?.sources).toEqual(["memory"])
  expect(plan.weights).toEqual({ memory: 0.9 })
})

test("needs are truncated by tier, deduplicated, stripped of control characters and length-limited, and weights are clamped to 0–1", () => {
  const plan = planned({
    kind: "lookup",
    needs: [
      { q: "a\u0000b  c\n d" }, { q: "A\u0000B  C\n D" }, { q: "x".repeat(400) }, { q: "third" }, { q: "fourth" },
    ],
    weights: { knowledge: 3, memory: -1 },
  })
  expect(plan.needs.map((need) => need.query)).toEqual(["a b c d", "x".repeat(160), "third"])
  expect(plan.weights).toEqual({ knowledge: 1, memory: 0 })
  expect(planned({ kind: "lookup", needs: [{ q: "one" }, { q: "two" }, { q: "three" }, { q: "four" }, { q: "five" }] }, { ...CONTEXT, tier: "deep" }).needs).toHaveLength(4)
})

test("time window: both ends must be valid dates, in order and plausible", () => {
  expect(planned({ kind: "timeline", needs: [{ q: "release" }], time: { from: "2026-11-09", to: "2026-11-15" } }).window).toEqual({ from: "2026-11-09", to: "2026-11-15" })
  expect(planned({ kind: "timeline", needs: [{ q: "release" }], time: { from: "2026-11-15", to: "2026-11-09" } }).window).toBeUndefined()
  expect(planned({ kind: "timeline", needs: [{ q: "release" }], time: { from: "last week" } }).window).toBeUndefined()
  expect(planned({ kind: "timeline", needs: [{ q: "release" }], time: { from: "1900-01-01" } }).window).toBeUndefined()
  expect(planned({ kind: "timeline", needs: [{ q: "release" }], time: { to: "2026-11-15" } }).window).toEqual({ to: "2026-11-15" })
})

test("each kind of invalid output has its own reason", () => {
  expect(parsePlannerOutput("not json", CONTEXT)).toEqual({ kind: "invalid", reason: "not_json" })
  expect(parsePlannerOutput(JSON.stringify({ kind: "chat", needs: [{ q: "x y" }] }), CONTEXT)).toEqual({ kind: "invalid", reason: "schema" })
  expect(parsePlannerOutput(JSON.stringify({ kind: "lookup", needs: [] }), CONTEXT)).toEqual({ kind: "invalid", reason: "schema" })
  expect(parsePlannerOutput(JSON.stringify({ kind: "lookup", needs: [{ q: " " }] }), CONTEXT)).toEqual({ kind: "invalid", reason: "no_needs" })
  expect(parsePlannerOutput(JSON.stringify({ kind: "lookup", needs: [{ q: "x" }], weights: { knowledge: "high" } }), CONTEXT)).toEqual({ kind: "invalid", reason: "schema" })
})

test("file names go through the router's normalization: a path keeps only its file name and a sentence is not a file name", () => {
  expect(planned({ kind: "coding", needs: [{ q: "x y" }], files: ["/src/Auth/Login.TS", "not a file", "README"] }).files).toEqual(["login.ts"])
})

test("the user prompt has only today's date, the enabled sources and the task text", () => {
  const prompt = plannerUserPrompt({ task: "修复登录失败", sources: ["knowledge", "files"], today: "2026-11-20", timeZone: "Asia/Singapore" })
  expect(prompt).toBe("Today: 2026-11-20 (Asia/Singapore)\nAvailable sources: knowledge, files\nTask:\n修复登录失败")
  // A prompt change requires a version bump: this fingerprint fails on any change, as a reminder to increment the
  // version and re-record the `evals/context-plan-v1` fixtures.
  expect({ version: CONTEXT_PLANNER_PROMPT_VERSION, digest: createHash("sha256").update(CONTEXT_PLANNER_SYSTEM_PROMPT).digest("hex") })
    .toEqual({ version: 3, digest: "247bdeb61406d53e1a40b065d39b68238239ee20ca7d7bf4c7954be0347f15eb" })
})

test("credential description: any difference in key, its Space narrowing, metadata scope or requested Spaces changes it, and order does not matter", () => {
  const base = { keyId: "key_1", keySpaces: ["s1", "s2"], metadataScope: [["customer=a", "customer=b"]], requestSpaces: ["s1"] }
  const id = plannerCredential(base)
  expect(plannerCredential({ ...base, keySpaces: ["s2", "s1"], metadataScope: [["customer=b", "customer=a"]] })).toBe(id)
  for (const changed of [{ keyId: "key_2" }, { keySpaces: ["s1"] }, { metadataScope: [["customer=c"]] }, { requestSpaces: ["s2"] }]) {
    expect(plannerCredential({ ...base, ...changed })).not.toBe(id)
  }
  const { metadataScope: _scope, ...unscoped } = base
  expect(plannerCredential(unscoped)).not.toBe(id)
})

test("the cache key separates tenant, principal and versioned input, and the same input gives the same key", () => {
  const base = { task: "t", sources: ["knowledge"] as const, today: "2026-11-20", timeZone: "UTC", tenant: "a", principal: "p", credential: "k1", tier: "standard" as const, model: "m" }
  const key = plannerCacheKey(base)
  expect(plannerCacheKey({ ...base })).toBe(key)
  for (const changed of [{ tenant: "b" }, { principal: "q" }, { credential: "k2" }, { tier: "deep" as const }, { model: "n" }, { today: "2026-11-21" }, { task: "u" }, { sources: ["memory"] as const }]) {
    expect(plannerCacheKey({ ...base, ...changed })).not.toBe(key)
  }
})

test("the cache is bounded and expires, and invalid results expire sooner", () => {
  const cache = new PlannerCache(2, 1_000, 100)
  const plan = planned({ kind: "lookup", needs: [{ q: "x y" }] })
  cache.set("a", plan, 0)
  cache.set("b", plan, 0)
  cache.set("c", plan, 0)
  expect(cache.size).toBe(2)
  expect(cache.get("a", 1)).toBeUndefined()
  expect(cache.get("b", 999)).toEqual(plan)
  expect(cache.get("b", 1_000)).toBeUndefined()
  cache.set("bad", { invalid: "not_json" }, 0)
  expect(cache.get("bad", 99)).toEqual({ invalid: "not_json" })
  expect(cache.get("bad", 100)).toBeUndefined()
})
