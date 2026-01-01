import { expect, test } from "vitest"

import { renderPrometheus } from "../../observability/metrics.js"
import { PlannerCache, type ContextPlanner, type PlannerCallResult } from "./planner.js"
import { plannerRule, runContextPlanner } from "./planner-run.js"

const INPUT = { task: "fix the login failure", sources: ["knowledge", "files"] as const, today: "2026-11-20", timeZone: "UTC" }
const GOOD = JSON.stringify({ kind: "debugging", needs: [{ q: "login handler", src: ["files"] }, { q: "auth session config", implicit: true }] })

function planner(plan: (signal: AbortSignal) => Promise<PlannerCallResult>, timeoutMs = 200): ContextPlanner & { calls: number } {
  const stub = {
    configured: true, tiers: new Set(["standard", "deep"] as const), timeoutMs, model: "stub", cache: new PlannerCache(), calls: 0,
    plan: (_input: unknown, signal: AbortSignal) => {
      stub.calls += 1
      return plan(signal)
    },
  }
  return stub
}

const run = (stub: ContextPlanner, tenant = "t1", credential = "key-1") => runContextPlanner({ planner: stub, input: INPUT, tier: "standard", tenant, principal: "p1", credential })

test("a successful plan is cached, and the same caller asking the same task again does not call the model", async () => {
  const stub = planner(async () => ({ kind: "generated", json: GOOD }))
  const first = await run(stub)
  expect(first.status).toBe("planned")
  expect(plannerRule(first)).toBe("planner:planned")
  const second = await run(stub)
  expect(plannerRule(second)).toBe("planner:cache_hit")
  expect(stub.calls).toBe(1)
  // Another tenant asking the same task does not hit: a hit is fast, so a shared cache would reveal what others have
  // asked.
  expect(plannerRule(await run(stub, "t2"))).toBe("planner:planned")
  expect(stub.calls).toBe(2)
  // Another key of the same principal (or the same key with a different scope) does not hit either: a scoped key must
  // not learn what another key has asked.
  expect(plannerRule(await run(stub, "t1", "key-2"))).toBe("planner:planned")
  expect(stub.calls).toBe(3)
})

test("concurrent calls with the same cache key call the model once and share the plan", async () => {
  let release: (() => void) | undefined
  const stub = planner(() => new Promise((resolve) => { release = () => resolve({ kind: "generated", json: GOOD }) }), 1_000)
  const first = run(stub)
  const second = run(stub)
  await new Promise((resolve) => setTimeout(resolve, 10))
  release?.()
  const [a, b] = await Promise.all([first, second])
  expect(stub.calls).toBe(1)
  expect(plannerRule(a)).toBe("planner:planned")
  expect(plannerRule(b)).toBe("planner:cache_hit")
  // The same task under another key is not coalesced.
  const other = planner(async () => ({ kind: "generated", json: GOOD }))
  await Promise.all([run(other, "t1", "key-a"), run(other, "t1", "key-b")])
  expect(other.calls).toBe(2)
})

test("timeout: the abort signal fires and the call falls back at the deadline, and an implementation that ignores abort still ends within the grace period", async () => {
  let aborted = false
  const stub = planner((signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { aborted = true; resolve({ kind: "failed", reason: "aborted" }) })
  }), 100)
  const outcome = await run(stub)
  expect(plannerRule(outcome)).toBe("planner:fallback:timeout")
  expect(aborted).toBe(true)
  const deaf = planner(() => new Promise(() => undefined), 100)
  const started = performance.now()
  expect(plannerRule(await run(deaf))).toBe("planner:fallback:timeout")
  expect(performance.now() - started).toBeLessThan(1_000)
})

test("errors, exhausted quota and invalid output all fall back with a fixed reason, and invalid output is remembered briefly", async () => {
  expect(plannerRule(await run(planner(() => Promise.reject(new Error("boom")))))).toBe("planner:fallback:error")
  expect(plannerRule(await run(planner(async () => ({ kind: "failed", reason: "quota" })))) ).toBe("planner:fallback:quota")
  const bad = planner(async () => ({ kind: "generated", json: "{\"kind\":\"lookup\"" }))
  expect(plannerRule(await run(bad))).toBe("planner:fallback:invalid_json")
  // A remembered invalid output keeps its original reason.
  expect(plannerRule(await run(bad))).toBe("planner:fallback:invalid_json")
  expect(bad.calls).toBe(1)
})

test("metrics: outcomes and latency are recorded with closed-set labels", async () => {
  await run(planner(async () => ({ kind: "generated", json: GOOD })), "metrics-tenant")
  const text = renderPrometheus()
  expect(text).toContain("mirabase_context_planner_total{tier=\"standard\",outcome=\"planned\",reason=\"none\"}")
  expect(text).toContain("mirabase_context_planner_seconds_bucket{outcome=\"planned\"")
  expect(text).not.toContain("login")
})
