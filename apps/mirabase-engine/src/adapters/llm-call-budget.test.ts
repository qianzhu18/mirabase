import { expect, test } from "vitest"

import { createCallBudget, extractorWithBudget, resolveLlmBackgroundRpm } from "./llm-call-budget.js"

// Per-minute budget for background model calls: a first-come token bucket, immediate give-up on cancel, and unlimited
// when unset.

test("unset or invalid means unlimited; a valid value is used as is", () => {
  expect(resolveLlmBackgroundRpm({})).toBeUndefined()
  expect(resolveLlmBackgroundRpm({ MIRABASE_LLM_BACKGROUND_RPM: "" })).toBeUndefined()
  expect(resolveLlmBackgroundRpm({ MIRABASE_LLM_BACKGROUND_RPM: "0" })).toBeUndefined()
  expect(resolveLlmBackgroundRpm({ MIRABASE_LLM_BACKGROUND_RPM: "abc" })).toBeUndefined()
  expect(resolveLlmBackgroundRpm({ MIRABASE_LLM_BACKGROUND_RPM: "600" })).toBe(600)
})

test("after the stored tokens are used, calls are released at the rate in arrival order", async () => {
  const budget = createCallBudget(240)
  // 240 per minute: capacity 6, then one every 250 ms.
  const started = Date.now()
  const order: number[] = []
  await Promise.all(Array.from({ length: 8 }, (_, index) => budget.acquire().then(() => order.push(index))))
  const elapsed = Date.now() - started
  expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
  // The first 6 are immediate; the last 2 each wait about 250 ms.
  expect(elapsed).toBeGreaterThanOrEqual(400)
  expect(elapsed).toBeLessThan(2_000)
})

test("a job canceled while waiting gives up at once and frees its place", async () => {
  const budget = createCallBudget(60)
  for (let index = 0; index < 4; index += 1) await budget.acquire()
  const controller = new AbortController()
  const waiting = budget.acquire(controller.signal)
  controller.abort(new Error("job cancelled"))
  await expect(waiting).rejects.toThrow("job cancelled")
})

test("an extractor wrapped with the budget forwards arguments and results unchanged and keeps `configured`", async () => {
  const calls: string[] = []
  const inner = {
    configured: true,
    extractFacts: (prompt: string, _signal?: AbortSignal, system?: string) => {
      calls.push(`${prompt}|${system ?? ""}`)
      return Promise.resolve({ kind: "generated" as const, json: "{}" })
    },
  }
  const wrapped = extractorWithBudget(inner, createCallBudget(600))
  expect(wrapped.configured).toBe(true)
  expect(await wrapped.extractFacts("p", undefined, "s")).toEqual({ kind: "generated", json: "{}" })
  expect(calls).toEqual(["p|s"])
})
