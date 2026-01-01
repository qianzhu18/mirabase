import { describe, expect, test } from "vitest"

import { engineConfigEnv } from "../engine.js"
import { planContext } from "../recall/context-router/plan.js"
import { contextDefaultRender, developerAnswerPrompt, DeveloperApiConfigurationError, resolveDeveloperApiConfig } from "./config.js"

// The two deployment switches of 2026-11-25: which prompt the developer answer sends, and what a context request
// without `render` gets. Their defaults are the new behavior; each has one value that restores the old one.

const DEVELOPER_ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "k".repeat(32) } as const

describe("MIRABASE_DEVELOPER_ANSWER_PROMPT", () => {
  test.each([undefined, "", "  ", "developer"])("%j is the developer prompt", (value) => {
    expect(developerAnswerPrompt({ MIRABASE_DEVELOPER_ANSWER_PROMPT: value })).toBe("developer")
  })

  test("shared is accepted but no longer brings the App prompt back to /v2; anything else fails at startup naming only the variable", () => {
    expect(developerAnswerPrompt({ MIRABASE_DEVELOPER_ANSWER_PROMPT: " shared " })).toBe("developer")
    const resolve = () => resolveDeveloperApiConfig({ ...DEVELOPER_ENV, MIRABASE_DEVELOPER_ANSWER_PROMPT: "short" })
    expect(resolve).toThrow(DeveloperApiConfigurationError)
    expect(resolve).toThrow("MIRABASE_DEVELOPER_ANSWER_PROMPT must be developer or shared")
  })
})

describe("MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER", () => {
  test.each([undefined, "", "compact"])("%j is compact", (value) => {
    expect(contextDefaultRender({ MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER: value })).toBe("compact")
  })

  test("json keeps the earlier default; anything else fails at startup naming only the variable", () => {
    expect(contextDefaultRender({ MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER: "json" })).toBe("json")
    const resolve = () => resolveDeveloperApiConfig({ ...DEVELOPER_ENV, MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER: "text" })
    expect(resolve).toThrow(DeveloperApiConfigurationError)
    expect(resolve).toThrow("MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER must be compact or json")
  })
})

test("neither is read when the developer API is off, and both reach engine.env, where requests read them", () => {
  expect(resolveDeveloperApiConfig({ MIRABASE_DEVELOPER_ANSWER_PROMPT: "garbage", MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER: "garbage" })).toBeUndefined()
  expect(engineConfigEnv({ MIRABASE_DEVELOPER_ANSWER_PROMPT: "shared", MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER: "json", LLM_API_KEY: "secret" }))
    .toEqual({ MIRABASE_DEVELOPER_ANSWER_PROMPT: "shared", MIRABASE_DEVELOPER_CONTEXT_DEFAULT_RENDER: "json" })
})

test("the default budget is 2,500 under compact metering and 4,000 under JSON metering; both consider 60 candidates", () => {
  const base = { task: "plan the release", allowedSpaces: ["spc_1"], capabilities: { agentCaller: false } }
  const json = planContext(base)
  const compact = planContext({ ...base, metering: "compact" })
  expect([json.budgetTokens, json.candidateCount]).toEqual([4_000, 60])
  expect([compact.budgetTokens, compact.candidateCount]).toEqual([2_500, 60])
  // The candidate count follows the budget relative to the default of its metering.
  expect(planContext({ ...base, budgetTokens: 2_000 }).candidateCount).toBe(30)
  expect(planContext({ ...base, metering: "compact", budgetTokens: 2_000 }).candidateCount).toBe(48)
  expect(planContext({ ...base, metering: "compact", budgetTokens: 16_000 }).candidateCount).toBe(200)
})
