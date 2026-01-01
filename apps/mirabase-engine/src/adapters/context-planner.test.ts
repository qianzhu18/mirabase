import { afterEach, expect, test, vi } from "vitest"

import { unconfirmedUsage, type ProviderCall, type ProviderCallEstimate, type ProviderCallRecorder } from "../observability/provider-calls.js"
import { runContextPlanner } from "../recall/context-router/planner-run.js"
import { ModelQuotaExceededError } from "../processing-contracts.js"
import { createContextPlannerFromEnv, plannerEndpoint, plannerJsonText, plannerTimeoutMs } from "./context-planner.js"
import { plannerEndpointFromEnv } from "./llm-protocol.js"
import { BalanceInsufficientError } from "../processing-contracts/balance-insufficient.js"

afterEach(() => {
  vi.unstubAllGlobals()
})

const DASHSCOPE = { LLM_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_API_KEY: "k", LLM_MODEL: "qwen3.7-flash" }
/** A deployment with planning enabled (`deep`); planning is off by default. */
const PLANNING = { ...DASHSCOPE, MIRABASE_CONTEXT_PLANNER: "deep" }
const INPUT = { task: "fix the login failure", sources: ["knowledge"] as const, today: "2026-11-20", timeZone: "UTC" }

function sse(frames: readonly unknown[]): Response {
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200 })
}

test("without configuration it borrows the distillation endpoint (or `LLM_*`), and on DashScope disables thinking, enables JSON mode and caps output at 400", () => {
  const found = plannerEndpointFromEnv(DASHSCOPE)
  expect(found?.explicit).toBe(false)
  const endpoint = found === undefined ? undefined : plannerEndpoint(found)
  expect(endpoint).toMatchObject({ model: "qwen3.7-flash", enableThinking: false, jsonResponseFormat: "json_object", maxTokens: 400 })
  expect(plannerEndpointFromEnv({ ...DASHSCOPE, LLM_DISTILL_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_DISTILL_MODEL: "qwen-flash" })?.endpoint.model).toBe("qwen-flash")
  // A reasoning budget on the borrowed endpoint goes with the thinking it bounded: planning turns thinking off, so the
  // budget is not sent. A dedicated planning endpoint keeps its own.
  const budgeted = plannerEndpointFromEnv({ ...DASHSCOPE, LLM_THINKING_BUDGET: "512" })
  expect(budgeted?.endpoint.thinkingBudget).toBe(512)
  expect(budgeted === undefined ? undefined : plannerEndpoint(budgeted)).not.toHaveProperty("thinkingBudget")
  const own = plannerEndpointFromEnv({ ...DASHSCOPE, LLM_PLAN_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_PLAN_MODEL: "qwen-flash", LLM_PLAN_THINKING_BUDGET: "128" })
  expect(own === undefined ? undefined : plannerEndpoint(own).thinkingBudget).toBe(128)
})

test("an unknown OpenAI-compatible endpoint gets no extra fields, and a dedicated `LLM_PLAN_*` endpoint is used as is", () => {
  const other = plannerEndpointFromEnv({ LLM_BASE_URL: "https://llm.example.com/v1", LLM_MODEL: "m" })
  const endpoint = other === undefined ? undefined : plannerEndpoint(other)
  expect(endpoint?.enableThinking).toBeUndefined()
  expect(endpoint?.jsonResponseFormat).toBeUndefined()
  const own = plannerEndpointFromEnv({ ...DASHSCOPE, LLM_PLAN_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_PLAN_MODEL: "qwen-flash", LLM_PLAN_ENABLE_THINKING: "on" })
  expect(own?.explicit).toBe(true)
  expect(own === undefined ? undefined : plannerEndpoint(own)).toMatchObject({ model: "qwen-flash", enableThinking: true, maxTokens: 400 })
  // A dedicated endpoint with a larger cap and thinking on is still capped at 400, so the requested and reserved limits
  // are equal.
  const big = plannerEndpointFromEnv({ ...DASHSCOPE, LLM_PLAN_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_PLAN_MODEL: "qwen-flash", LLM_PLAN_ENABLE_THINKING: "on", LLM_PLAN_MAX_TOKENS: "4000" })
  expect(big === undefined ? undefined : plannerEndpoint(big).maxTokens).toBe(400)
})

test("an invalid switch or timeout fails at startup; `off` and a missing endpoint give a no-op planner", () => {
  expect(() => createContextPlannerFromEnv({ ...DASHSCOPE, MIRABASE_CONTEXT_PLANNER: "yes" }, {})).toThrow(/MIRABASE_CONTEXT_PLANNER/u)
  expect(() => plannerTimeoutMs({ MIRABASE_CONTEXT_PLANNER_TIMEOUT_MS: "50" })).toThrow(/from 200 to 5000/u)
  expect(plannerTimeoutMs({})).toBe(1_500)
  expect(createContextPlannerFromEnv({ ...DASHSCOPE, MIRABASE_CONTEXT_PLANNER: "off" }, {}).configured).toBe(false)
  expect(createContextPlannerFromEnv({}, {}).configured).toBe(false)
  expect([...createContextPlannerFromEnv({ ...DASHSCOPE, MIRABASE_CONTEXT_PLANNER: "deep" }, {}).tiers]).toEqual(["deep"])
  // Planning is off by default; `on` plans for both tiers.
  expect(createContextPlannerFromEnv(DASHSCOPE, {}).configured).toBe(false)
  expect(createContextPlannerFromEnv({ ...DASHSCOPE, MIRABASE_CONTEXT_PLANNER: "" }, {}).configured).toBe(false)
  expect([...createContextPlannerFromEnv({ ...DASHSCOPE, MIRABASE_CONTEXT_PLANNER: "on" }, {}).tiers]).toEqual(["standard", "deep"])
})

test("extracts JSON from a fenced reply", () => {
  expect(plannerJsonText("```json\n{\"kind\":\"lookup\"}\n```")).toBe("{\"kind\":\"lookup\"}")
})

/**
 * Reservation and ledger: the free-plan gate reserves by the request's output cap before sending and settles with the
 * recorded row afterwards.
 */
function ledger(refuse: boolean | Error = false): ProviderCallRecorder & { estimates: ProviderCallEstimate[]; calls: ProviderCall[]; released: (readonly ProviderCall[])[] } {
  const state = { estimates: [] as ProviderCallEstimate[], calls: [] as ProviderCall[], released: [] as (readonly ProviderCall[])[] }
  return {
    ...state,
    record: (call) => { state.calls.push(call) },
    admit: async (estimate) => {
      state.estimates.push(await estimate())
      if (refuse instanceof Error) throw refuse
      if (refuse) throw new ModelQuotaExceededError("model_tokens", "2026-12-01T00:00:00Z")
      return { release: (recorded) => { state.released.push(recorded) } }
    },
  }
}

test("one plan makes one reservation (stage `context_plan`, output reserved at 400), one ledger row settled with the same row, and a request with thinking off", async () => {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return sse([{ choices: [{ delta: { content: "{\"kind\":\"lookup\",\"needs\":[{\"q\":\"x y\"}]}" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 } }])
  }))
  const recorder = ledger()
  const planner = createContextPlannerFromEnv(PLANNING, { recorder })
  const result = await planner.plan(INPUT, new AbortController().signal)
  expect(result).toEqual({ kind: "generated", json: "{\"kind\":\"lookup\",\"needs\":[{\"q\":\"x y\"}]}" })
  expect(recorder.estimates).toHaveLength(1)
  expect(recorder.estimates[0]).toMatchObject({ stage: "context_plan", provider: "dashscope", model: "qwen3.7-flash", outputTokens: 400 })
  expect(recorder.calls).toHaveLength(1)
  expect(recorder.calls[0]).toMatchObject({ stage: "context_plan", outcome: "ok", inputTokens: 300, outputTokens: 20 })
  expect(recorder.released).toEqual([recorder.calls])
  expect(bodies[0]).toMatchObject({ enable_thinking: false, max_tokens: 400, response_format: { type: "json_object" } })
})

test("sends no request when the quota is exhausted and falls back with reason quota", async () => {
  const fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
  const planner = createContextPlannerFromEnv(PLANNING, { recorder: ledger(true) })
  expect(await planner.plan(INPUT, new AbortController().signal)).toEqual({ kind: "failed", reason: "quota" })
  expect(fetchSpy).not.toHaveBeenCalled()
})

// With prepaid tokens on, the gate refuses with `BalanceInsufficientError` (402: empty balance, a key's
// token limit, the monthly budget), not the free plan's quota error. The fallback reason must say quota, not error.
test.each([
  ["balance", new BalanceInsufficientError("context_planning")],
  ["key limit", new BalanceInsufficientError("context_planning", "key_limit")],
  ["budget", new BalanceInsufficientError("context_planning", "budget")],
] as const)("sends no request when prepaid billing refuses (%s) and falls back with reason quota", async (_name, refusal) => {
  const fetchSpy = vi.fn()
  vi.stubGlobal("fetch", fetchSpy)
  const planner = createContextPlannerFromEnv(PLANNING, { recorder: ledger(refusal) })
  expect(await planner.plan(INPUT, new AbortController().signal)).toEqual({ kind: "failed", reason: "quota" })
  expect(fetchSpy).not.toHaveBeenCalled()
})

test("an aborted call that was already sent is still recorded and settled, with result timeout", async () => {
  vi.stubGlobal("fetch", vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
  })))
  const recorder = ledger()
  const planner = createContextPlannerFromEnv(PLANNING, { recorder })
  const controller = new AbortController()
  setTimeout(() => controller.abort(new DOMException("context planner timed out", "TimeoutError")), 20)
  expect(await planner.plan(INPUT, controller.signal)).toEqual({ kind: "failed", reason: "timeout" })
  expect(recorder.calls).toHaveLength(1)
  expect(recorder.calls[0]).toMatchObject({ outcome: "error" })
  expect(recorder.released).toEqual([recorder.calls])
})

test("a planner timeout that fires while the reservation is queued sends no request, bills nothing and leaves no unhandled rejection", async () => {
  let sent = 0
  vi.stubGlobal("fetch", vi.fn(() => { sent += 1; return new Promise<Response>(() => undefined) }))
  const state = { estimates: [] as ProviderCallEstimate[], calls: [] as ProviderCall[], released: [] as (readonly ProviderCall[])[] }
  const recorder: ProviderCallRecorder = {
    record: (call) => { state.calls.push(call) },
    admit: async (estimate) => {
      state.estimates.push(await estimate())
      await new Promise((resolve) => setTimeout(resolve, 400))
      return { release: (recorded) => { state.released.push(recorded) } }
    },
  }
  const planner = createContextPlannerFromEnv({ ...PLANNING, MIRABASE_CONTEXT_PLANNER_TIMEOUT_MS: "200" }, { recorder })
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on("unhandledRejection", onUnhandled)
  try {
    const outcome = await runContextPlanner({ planner, input: INPUT, tier: "deep", tenant: "t", principal: "p", credential: "k" })
    expect(outcome).toMatchObject({ status: "fallback", reason: "timeout" })
    await new Promise((resolve) => setTimeout(resolve, 600))
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
  expect(unhandled).toEqual([])
  expect(sent).toBe(0)
  expect(state.calls).toEqual([])
  const estimate = state.estimates[0]
  expect(state.released).toHaveLength(1)
  expect(estimate === undefined ? "missing" : unconfirmedUsage(estimate, state.released[0] ?? [])).toBeUndefined()
})
