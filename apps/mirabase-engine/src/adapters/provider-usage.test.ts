import { expect, test } from "vitest"

import {
  extractSseUsage,
  mergeUsage,
  parseDashscopeNativeUsage,
  parseJinaUsage,
  parseOpenAiUsage,
  withTotal,
} from "./provider-usage.js"

test("OpenAI-compatible usage: all three fields are read; embeddings have only prompt and total; a missing or malformed shape is undefined", () => {
  expect(parseOpenAiUsage({ usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }))
    .toEqual({ inputTokens: 12, outputTokens: 3, totalTokens: 15 })
  expect(parseOpenAiUsage({ usage: { prompt_tokens: 40, total_tokens: 40 } })).toEqual({ inputTokens: 40, totalTokens: 40 })
  expect(parseOpenAiUsage({ choices: [] })).toBeUndefined()
  expect(parseOpenAiUsage({ usage: null })).toBeUndefined()
  expect(parseOpenAiUsage({ usage: { prompt_tokens: -1, total_tokens: "9" } })).toBeUndefined()
  expect(parseOpenAiUsage("garbage")).toBeUndefined()
})

test("DashScope native usage: tokens and ASR seconds are read separately", () => {
  expect(parseDashscopeNativeUsage({ usage: { input_tokens: 800, output_tokens: 40, image_tokens: 760 } }))
    .toEqual({ tokens: { inputTokens: 800, outputTokens: 40 }, seconds: undefined })
  expect(parseDashscopeNativeUsage({ usage: { output_tokens: 20, seconds: 179.5 } }))
    .toEqual({ tokens: { outputTokens: 20 }, seconds: 179.5 })
  expect(parseDashscopeNativeUsage({ output: {} })).toEqual({ tokens: undefined, seconds: undefined })
})

test("Jina rerank usage has only a total", () => {
  expect(parseJinaUsage({ usage: { total_tokens: 2048 }, results: [] })).toEqual({ totalTokens: 2048 })
  expect(parseJinaUsage({ results: [] })).toBeUndefined()
})

test("stream frames: openai in the last frame, anthropic across two frames, gemini with later frames overriding earlier ones", () => {
  expect(extractSseUsage("openai", { choices: [{ delta: { content: "hi" } }] })).toBeUndefined()
  expect(extractSseUsage("openai", { choices: [], usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } }))
    .toEqual({ inputTokens: 9, outputTokens: 2, totalTokens: 11 })

  const start = extractSseUsage("anthropic", { type: "message_start", message: { usage: { input_tokens: 30, output_tokens: 1 } } })
  const delta = extractSseUsage("anthropic", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 44 } })
  expect(withTotal(mergeUsage(start, delta))).toEqual({ inputTokens: 30, outputTokens: 44, totalTokens: 74 })
  expect(extractSseUsage("anthropic", { type: "content_block_delta" })).toBeUndefined()

  const early = extractSseUsage("gemini", { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } })
  const late = extractSseUsage("gemini", { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 20, totalTokenCount: 25 } })
  expect(mergeUsage(early, late)).toEqual({ inputTokens: 5, outputTokens: 20, totalTokens: 25 })
})

test("withTotal adds the total only when both input and output are present", () => {
  expect(withTotal({ inputTokens: 3 })).toEqual({ inputTokens: 3 })
  expect(withTotal(undefined)).toBeUndefined()
  expect(withTotal({ inputTokens: 3, outputTokens: 4, totalTokens: 9 })).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 9 })
})

test("gemini thinking tokens count as output", () => {
  expect(extractSseUsage("gemini", {
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, thoughtsTokenCount: 100, totalTokenCount: 111 },
  })).toEqual({ inputTokens: 10, outputTokens: 101, totalTokens: 111 })
})

test("OpenAI-compatible usage: cached input tokens are read when the provider reports them, and survive a merge", () => {
  const usage = parseOpenAiUsage({ usage: { prompt_tokens: 3000, completion_tokens: 80, total_tokens: 3080, prompt_tokens_details: { cached_tokens: 2048 } } })
  expect(usage).toEqual({ inputTokens: 3000, outputTokens: 80, totalTokens: 3080, cachedInputTokens: 2048 })
  expect(mergeUsage(usage, { outputTokens: 90 })).toEqual({ inputTokens: 3000, outputTokens: 90, totalTokens: 3080, cachedInputTokens: 2048 })
  expect(parseOpenAiUsage({ usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: "many" } } })).toEqual({ inputTokens: 10 })
})
