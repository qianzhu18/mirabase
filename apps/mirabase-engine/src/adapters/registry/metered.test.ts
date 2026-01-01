import { afterAll, describe, expect, test } from "vitest"

import { createEmbedderFromEnv } from "../embedding.js"
import { createAnswerProviderFromEnv, createEventClassifierFromEnv, createFactExtractorFromEnv } from "../llm.js"
import { createRerankerFromEnv, type Reranker } from "../rerank.js"
import { createWebSearchProviderFromEnv } from "../../recall/websearch.js"
import { ModelQuotaExceededError } from "../../processing-contracts/quota-exceeded.js"
import type { ProviderCall, ProviderCallEstimate, ProviderCallRecorder } from "../../observability/provider-calls.js"
import { meterPluginCall } from "./metered.js"
import { registerProviderPlugin } from "./plugins.js"
import { providerRegistries } from "./ports.js"

// Built-in adapters reserve the free plan's model quota before every external call (`admitProviderCall`). The registry
// wraps every plugin instance in the same metering.

type Spy = { readonly recorder: ProviderCallRecorder; readonly admitted: ProviderCallEstimate[]; readonly recorded: ProviderCall[]; released: number }

function spy(options: { readonly refuse?: boolean } = {}): Spy {
  const state: Spy = {
    admitted: [], recorded: [], released: 0,
    recorder: {
      record: (call) => { state.recorded.push(call) },
      admit: async (estimate) => {
        state.admitted.push(await estimate())
        if (options.refuse === true) throw new ModelQuotaExceededError("model_spend_micro_usd", "2026-12-01T00:00:00Z")
        return { release: () => { state.released += 1 } }
      },
    },
  }
  return state
}

let recordedByPlugin = false

registerProviderPlugin({
  name: "metering-test",
  register(api) {
    api.rerank.register("meter-rerank", ({ recorder }): Reranker => ({
      model: "acme:rerank",
      async rerank(_query, candidates, topN) {
        // A plugin may record its own call, with the upstream's real usage; then nothing is estimated for it.
        if (recordedByPlugin) recorder?.record({ stage: "rerank", provider: "other", model: "acme:rerank", totalTokens: 7, estimated: false, outcome: "ok", latencyMs: 1 })
        return candidates.slice(0, topN).map((candidate) => ({ index: candidate.index, score: 0.5 }))
      },
    }))
    api.embedding.register("meter-embed", () => ({
      model: "acme:embed",
      dimensions: 8,
      async embed(texts) { return texts.map(() => [1, 0, 0, 0, 0, 0, 0, 0]) },
    }))
    api.answer.register("meter-answer", () => ({
      async generateAnswer() { return { kind: "not_configured" as const } },
    }))
    api.distill.register("meter-distill", () => ({ configured: true, async extractFacts() { return { kind: "not_configured" as const } } }))
    api.classify.register("meter-classify", () => ({ async classifyEvents() { return { kind: "not_configured" as const } } }))
    api.webSearch.register("meter-search", () => ({ async search() { return [{ title: "t", url: "https://example.test/", content: "c" }] } }))
  },
})

afterAll(() => {
  for (const registry of Object.values(providerRegistries)) registry.clear()
})

describe("plugin providers reserve the free-plan budget like built-in ones", () => {
  test("a reranker: one reservation per call, an estimated ledger row when the plugin records nothing, released after", async () => {
    const meter = spy()
    const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "meter-rerank" }, { recorder: meter.recorder })
    expect(reranker.model).toBe("acme:rerank")
    await reranker.rerank("query", [{ index: 0, text: "abcd" }, { index: 1, text: "ef" }], 1)
    expect(meter.admitted).toEqual([{ stage: "rerank", provider: "other", model: "acme:rerank", totalTokens: 8 }])
    expect(meter.recorded).toEqual([expect.objectContaining({ stage: "rerank", provider: "other", model: "acme:rerank", totalTokens: 8, estimated: true, outcome: "ok" })])
    expect(meter.released).toBe(1)
  })

  test("a plugin that records its own call is not counted twice", async () => {
    const meter = spy()
    recordedByPlugin = true
    try {
      await createRerankerFromEnv({ MIRABASE_RERANK: "meter-rerank" }, { recorder: meter.recorder }).rerank("q", [{ index: 0, text: "a" }], 1)
    } finally {
      recordedByPlugin = false
    }
    expect(meter.admitted).toHaveLength(1)
    expect(meter.recorded).toEqual([expect.objectContaining({ totalTokens: 7, estimated: false })])
  })

  test("over the quota the call is not made", async () => {
    const meter = spy({ refuse: true })
    const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "meter-rerank" }, { recorder: meter.recorder })
    await expect(reranker.rerank("q", [{ index: 0, text: "a" }], 1)).rejects.toBeInstanceOf(ModelQuotaExceededError)
    expect(meter.recorded).toEqual([])
    // Web search, like the built-in one, returns nothing instead of failing the answer.
    expect(await createWebSearchProviderFromEnv({ MIRABASE_WEB_SEARCH: "meter-search" }, { recorder: meter.recorder }).search("q")).toEqual([])
  })

  test("an embedder keeps its dimensions, gets the dimension in its label and reserves per call", async () => {
    const meter = spy()
    const embedder = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "meter-embed", MIRABASE_EMBED_DIM: "8" }, { recorder: meter.recorder })
    expect([embedder.model, embedder.dimensions]).toEqual(["acme:embed@8", 8])
    await embedder.embed(["abcdef"], "query")
    expect(meter.admitted).toEqual([{ stage: "embed_query", provider: "other", model: "acme:embed", inputTokens: 3 }])
  })

  test("answer, distill, classify and web search plugins reserve too, and keep their configured flag", async () => {
    const meter = spy()
    await createAnswerProviderFromEnv({ MIRABASE_LLM_ANSWER: "meter-answer" }, { recorder: meter.recorder }).generateAnswer("why?", [])
    const extractor = createFactExtractorFromEnv({ MIRABASE_LLM_DISTILL: "meter-distill" }, { recorder: meter.recorder })
    expect(extractor.configured).toBe(true)
    await extractor.extractFacts("text")
    await createEventClassifierFromEnv({ MIRABASE_LLM_CLASSIFY: "meter-classify" }, { recorder: meter.recorder }).classifyEvents("text")
    expect(await createWebSearchProviderFromEnv({ MIRABASE_WEB_SEARCH: "meter-search" }, { recorder: meter.recorder }).search("q")).toHaveLength(1)
    expect(meter.admitted.map((estimate) => [estimate.stage, estimate.model])).toEqual([
      ["answer", "plugin:meter-answer"],
      ["distill", "plugin:meter-distill"],
      ["classify", "plugin:meter-classify"],
      ["web_search", "plugin:meter-search"],
    ])
    expect(meter.recorded).toHaveLength(4)
    expect(meter.released).toBe(4)
  })

  test("without a ledger nothing is wrapped", () => {
    const plain = createRerankerFromEnv({ MIRABASE_RERANK: "meter-rerank" })
    expect(plain.model).toBe("acme:rerank")
  })

  test("a transcription reservation keeps its long TTL and the estimate is computed once", async () => {
    const meter = spy()
    let estimates = 0
    const ttl: (number | undefined)[] = []
    const recorder: ProviderCallRecorder = {
      record: meter.recorder.record,
      admit: async (estimate, options) => { ttl.push(options?.ttlSeconds); await estimate(); await estimate(); return { release() {} } },
    }
    await meterPluginCall(recorder, async () => {
      estimates += 1
      return { stage: "asr", provider: "other", model: "plugin:asr", units: 60, unit: "seconds" }
    }, async () => "ok", { ttlSeconds: 22_500 })
    expect([estimates, ttl]).toEqual([1, [22_500]])
    expect(meter.recorded).toEqual([expect.objectContaining({ units: 60, unit: "seconds", estimated: true })])
  })
})
