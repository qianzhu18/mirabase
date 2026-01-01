import { expect, test } from "vitest"

import { answerStageLlmEnv, buildRequest, endpointsFromEnv } from "./llm-protocol.js"

// Answer-model defaults on the developer API: an answer that inherits `LLM_*` gets a thinking bound and an output
// cap; a dedicated `LLM_ANSWER_*` group, other deployment states and `inherit` are left exactly as configured.

const DASHSCOPE = { LLM_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_MODEL: "flash", LLM_API_KEY: "k" }
const OTHER = { LLM_BASE_URL: "https://llm.example.test/v1", LLM_MODEL: "m", LLM_API_KEY: "k" }

function answerBody(env: Readonly<Record<string, string | undefined>>): Record<string, unknown> {
  const [endpoint] = endpointsFromEnv(env, "answer")
  if (endpoint === undefined) throw new Error("no endpoint")
  return buildRequest(endpoint, [{ role: "user", content: "hi" }]).body as Record<string, unknown>
}

test("not the developer API: env is returned unchanged", () => {
  expect(answerStageLlmEnv(DASHSCOPE, { developer: false })).toBe(DASHSCOPE)
})

test("inherited DashScope endpoint: thinking on, budget 256, output cap 2048 by default", () => {
  const body = answerBody(answerStageLlmEnv(DASHSCOPE, { developer: true }))
  expect(body["enable_thinking"]).toBe(true)
  expect(body["thinking_budget"]).toBe(256)
  expect(body["max_tokens"]).toBe(2048)
  expect(body["model"]).toBe("flash")
})

test("the distill and default endpoints are untouched", () => {
  const env = answerStageLlmEnv(DASHSCOPE, { developer: true })
  const [shared] = endpointsFromEnv(env)
  if (shared === undefined) throw new Error("no endpoint")
  const body = buildRequest(shared, [{ role: "user", content: "hi" }]).body as Record<string, unknown>
  expect(body).not.toHaveProperty("enable_thinking")
  expect(body["max_tokens"]).toBe(8192)
})

test("thinking off drops the budget; a custom budget and cap are sent; unlimited sends no budget", () => {
  const off = answerBody(answerStageLlmEnv({ ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_THINKING: "off" }, { developer: true }))
  expect(off["enable_thinking"]).toBe(false)
  expect(off).not.toHaveProperty("thinking_budget")
  const custom = answerBody(answerStageLlmEnv({
    ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_THINKING_BUDGET: "128", MIRABASE_DEVELOPER_ANSWER_MAX_TOKENS: "1024",
  }, { developer: true }))
  expect(custom["thinking_budget"]).toBe(128)
  expect(custom["max_tokens"]).toBe(1024)
  const unlimited = answerBody(answerStageLlmEnv({ ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_THINKING_BUDGET: "unlimited" }, { developer: true }))
  expect(unlimited["enable_thinking"]).toBe(true)
  expect(unlimited).not.toHaveProperty("thinking_budget")
})

test("inherit keeps the old request; a dedicated answer group is left as configured", () => {
  const inherit = { ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_THINKING: "inherit" }
  expect(answerStageLlmEnv(inherit, { developer: true })).toBe(inherit)
  const dedicated = { ...DASHSCOPE, LLM_ANSWER_BASE_URL: DASHSCOPE.LLM_BASE_URL, LLM_ANSWER_MODEL: "other", LLM_ANSWER_API_KEY: "k" }
  expect(answerStageLlmEnv(dedicated, { developer: true })).toBe(dedicated)
})

test("an endpoint that does not document the thinking fields gets only the output cap", () => {
  const body = answerBody(answerStageLlmEnv(OTHER, { developer: true }))
  expect(body).not.toHaveProperty("enable_thinking")
  expect(body).not.toHaveProperty("thinking_budget")
  expect(body["max_tokens"]).toBe(2048)
})

test("the fallback endpoint is carried into the answer group", () => {
  const env = answerStageLlmEnv({ ...DASHSCOPE, LLM_FALLBACK_BASE_URL: OTHER.LLM_BASE_URL, LLM_FALLBACK_MODEL: "fb", LLM_FALLBACK_API_KEY: "k" }, { developer: true })
  const endpoints = endpointsFromEnv(env, "answer")
  expect(endpoints.map((endpoint) => endpoint.model)).toEqual(["flash", "fb"])
  expect(endpoints[1]?.enableThinking).toBeUndefined()
  expect(endpoints[1]?.maxTokens).toBe(2048)
})

test("invalid values fail", () => {
  expect(() => answerStageLlmEnv({ ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_THINKING: "maybe" }, { developer: true })).toThrow(/THINKING/)
  expect(() => answerStageLlmEnv({ ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_THINKING_BUDGET: "0" }, { developer: true })).toThrow(/BUDGET/)
  expect(() => answerStageLlmEnv({ ...DASHSCOPE, MIRABASE_DEVELOPER_ANSWER_MAX_TOKENS: "9" }, { developer: true })).toThrow(/MAX_TOKENS/)
})
