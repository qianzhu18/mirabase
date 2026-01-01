import { expect, test } from "vitest"

import { buildRequest, endpointsFromEnv, sideStageLlmEnv } from "./llm-protocol.js"

// Thinking switch and output cap for the three side stages: sent only when set; unset leaves request bodies unchanged,
// and answers are never affected.

const BASE = { LLM_BASE_URL: "https://llm.example.test/v1", LLM_MODEL: "m", LLM_API_KEY: "k" }

function body(env: Readonly<Record<string, string | undefined>>): Record<string, unknown> {
  const [endpoint] = endpointsFromEnv(env)
  if (endpoint === undefined) throw new Error("no endpoint")
  return buildRequest(endpoint, [{ role: "user", content: "hi" }]).body as Record<string, unknown>
}

test("unset: `sideStageLlmEnv` returns its input, and the request body has no enable_thinking and max_tokens 8192", () => {
  expect(sideStageLlmEnv(BASE)).toBe(BASE)
  const plain = body(BASE)
  expect(plain).not.toHaveProperty("enable_thinking")
  expect(plain["max_tokens"]).toBe(8192)
})

test("with MIRABASE_SIDE_LLM_ENABLE_THINKING=off and a cap, the side-stage configuration sends enable_thinking:false and the new cap while the answer configuration is unchanged", () => {
  const env = { ...BASE, MIRABASE_SIDE_LLM_ENABLE_THINKING: "off", MIRABASE_SIDE_LLM_MAX_TOKENS: "2048" }
  expect(body(sideStageLlmEnv(env))).toMatchObject({ enable_thinking: false, max_tokens: 2048 })
  expect(body(env)).not.toHaveProperty("enable_thinking")
})

test("an invalid value fails at startup instead of counting as unset", () => {
  expect(() => endpointsFromEnv({ ...BASE, LLM_ENABLE_THINKING: "maybe" })).toThrow(/ENABLE_THINKING/u)
  expect(() => endpointsFromEnv({ ...BASE, LLM_MAX_TOKENS: "10" })).toThrow(/MAX_TOKENS/u)
})

test("both switches also reach dedicated distillation and classification endpoints (with fallbacks), and the dedicated answer endpoint is untouched", () => {
  const roles = {
    ...BASE,
    LLM_DISTILL_BASE_URL: "https://distill.example.test/v1", LLM_DISTILL_MODEL: "d",
    LLM_DISTILL_FALLBACK_BASE_URL: "https://distill-2.example.test/v1", LLM_DISTILL_FALLBACK_MODEL: "d2",
    LLM_CLASSIFY_BASE_URL: "https://classify.example.test/v1", LLM_CLASSIFY_MODEL: "c",
    LLM_ANSWER_BASE_URL: "https://answer.example.test/v1", LLM_ANSWER_MODEL: "a",
  }
  const side = sideStageLlmEnv({ ...roles, MIRABASE_SIDE_LLM_ENABLE_THINKING: "off", MIRABASE_SIDE_LLM_MAX_TOKENS: "2048" })
  for (const role of ["distill", "classify"] as const) {
    for (const endpoint of endpointsFromEnv(side, role)) {
      expect(buildRequest(endpoint, [{ role: "user", content: "hi" }]).body, `${role} ${endpoint.model}`).toMatchObject({ enable_thinking: false, max_tokens: 2048 })
    }
  }
  expect(endpointsFromEnv(side, "distill").map((endpoint) => endpoint.model)).toEqual(["d", "d2"])
  const [answer] = endpointsFromEnv(side, "answer")
  expect(answer === undefined ? {} : buildRequest(answer, [{ role: "user", content: "hi" }]).body).not.toHaveProperty("enable_thinking")
  // No role endpoint configured: the same keys as before.
  expect(Object.keys(sideStageLlmEnv({ ...BASE, MIRABASE_SIDE_LLM_MAX_TOKENS: "2048" })).filter((key) => key.endsWith("MAX_TOKENS"))).toEqual(["MIRABASE_SIDE_LLM_MAX_TOKENS", "LLM_MAX_TOKENS"])
})

// `ENABLE_THINKING` is accepted only by the openai protocol, and `engine.ts` reads this configuration when it builds
// the engine, so writing the switch to an anthropic or gemini endpoint would stop the engine from starting.
test("the thinking switch is written only to openai-protocol endpoints: a mixed-protocol configuration still starts and other endpoints are unchanged", () => {
  const mixed = {
    ...BASE,
    LLM_FALLBACK_BASE_URL: "https://gemini.example.test", LLM_FALLBACK_MODEL: "g", LLM_FALLBACK_PROTOCOL: "gemini",
    LLM_DISTILL_BASE_URL: "https://claude.example.test", LLM_DISTILL_MODEL: "c", LLM_DISTILL_PROTOCOL: "anthropic",
    LLM_DISTILL_FALLBACK_BASE_URL: "https://distill-2.example.test/v1", LLM_DISTILL_FALLBACK_MODEL: "d2",
    LLM_CLASSIFY_BASE_URL: "https://classify.example.test/v1", LLM_CLASSIFY_MODEL: "k", LLM_CLASSIFY_PROTOCOL: " OpenAI ",
  }
  // Without the switch this configuration is valid.
  expect(endpointsFromEnv(mixed, "distill").map((endpoint) => endpoint.protocol)).toEqual(["anthropic", "openai"])
  for (const value of ["off", "on"]) {
    const side = sideStageLlmEnv({ ...mixed, MIRABASE_SIDE_LLM_ENABLE_THINKING: value, MIRABASE_SIDE_LLM_MAX_TOKENS: "2048" })
    const thinking = value === "on"
    const sent = (role?: "distill" | "classify") => endpointsFromEnv(side, role).map((endpoint) => [endpoint.protocol, endpoint.enableThinking, endpoint.maxTokens])
    // Every role starts: openai endpoints carry the switch, others do not, and every endpoint has the output cap.
    expect(sent()).toEqual([["openai", thinking, 2048], ["gemini", undefined, 2048]])
    expect(sent("distill")).toEqual([["anthropic", undefined, 2048], ["openai", thinking, 2048]])
    expect(sent("classify")).toEqual([["openai", thinking, 2048]])
    expect(Object.keys(side).filter((key) => key.endsWith("ENABLE_THINKING")).sort()).toEqual([
      "LLM_CLASSIFY_ENABLE_THINKING", "LLM_DISTILL_FALLBACK_ENABLE_THINKING", "LLM_ENABLE_THINKING", "MIRABASE_SIDE_LLM_ENABLE_THINKING",
    ])
  }
})

test("a non-openai primary endpoint does not get the switch and the engine still starts; an invalid switch value still fails at startup", () => {
  const claude = { LLM_BASE_URL: "https://claude.example.test", LLM_MODEL: "c", LLM_PROTOCOL: "anthropic" }
  const side = sideStageLlmEnv({ ...claude, MIRABASE_SIDE_LLM_ENABLE_THINKING: "off" })
  expect(side).not.toHaveProperty("LLM_ENABLE_THINKING")
  expect(endpointsFromEnv(side).map((endpoint) => [endpoint.protocol, endpoint.enableThinking])).toEqual([["anthropic", undefined]])
  // An invalid value must not pass even when no endpoint takes the switch.
  expect(() => sideStageLlmEnv({ ...claude, MIRABASE_SIDE_LLM_ENABLE_THINKING: "maybe" })).toThrow(/MIRABASE_SIDE_LLM_ENABLE_THINKING=maybe/u)
  expect(() => sideStageLlmEnv({ ...BASE, MIRABASE_SIDE_LLM_ENABLE_THINKING: "Maybe" })).toThrow(/MIRABASE_SIDE_LLM_ENABLE_THINKING=maybe/u)
  // `ENABLE_THINKING` set directly on an endpoint is still accepted only by the openai protocol.
  expect(() => endpointsFromEnv({ ...claude, LLM_ENABLE_THINKING: "off" })).toThrow(/ENABLE_THINKING is only supported with the openai protocol/u)
})
