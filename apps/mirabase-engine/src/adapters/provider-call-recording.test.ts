import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test, vi } from "vitest"

import type { ProviderCall, ProviderCallRecorder } from "../observability/provider-calls.js"
import { runWithProviderStage } from "../observability/provider-calls.js"
import { createWebSearchProviderFromEnv } from "../recall/websearch.js"
import { createDashscopeEmbedder, createOpenAIEmbedder } from "./embedding.js"
import {
  createAnswerProviderFromEnv,
  createEventClassifierFromEnv,
  createInsightProviderFromEnv,
} from "./llm.js"
import { createParserAdaptersFromEnv } from "./parsers.js"
import { createJinaReranker } from "./rerank.js"

// External model call ledger (migration 0071): every HTTP call of every adapter is one line. Retries and fallback
// endpoints each count, and failures are recorded too. Usage comes from the provider response when available; otherwise
// it is estimated from the text and marked estimated.

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * Every recorded line must carry a latency (migration 0119). It is captured separately; the other fields are compared
 * exactly.
 */
function capture(): ProviderCallRecorder & { readonly calls: ProviderCall[]; readonly latencies: number[] } {
  const calls: ProviderCall[] = []
  const latencies: number[] = []
  return {
    calls,
    latencies,
    record: (call) => {
      const { latencyMs, ...rest } = call
      expect(typeof latencyMs === "number" && Number.isInteger(latencyMs) && latencyMs >= 0, "latencyMs").toBe(true)
      latencies.push(latencyMs ?? -1)
      calls.push(rest)
    },
  }
}

function sse(frames: readonly unknown[], done = true): Response {
  const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "")
  return new Response(body, { status: 200 })
}

const DASHSCOPE_LLM = {
  LLM_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  LLM_API_KEY: "k",
  LLM_MODEL: "qwen-flash",
}

test("DashScope answer: the request carries stream_options.include_usage and the usage of the last frame is recorded as is", async () => {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return sse([
      { choices: [{ delta: { content: "答案" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 321, completion_tokens: 12, total_tokens: 333 } },
    ])
  }))
  const recorder = capture()

  const result = await createAnswerProviderFromEnv(DASHSCOPE_LLM, { recorder }).generateAnswer("问", [])

  expect(result).toEqual({ kind: "generated", answer: "答案" })
  expect(bodies[0]?.["stream_options"]).toEqual({ include_usage: true })
  expect(recorder.calls).toEqual([{
    stage: "answer",
    provider: "dashscope",
    model: "qwen-flash",
    inputTokens: 321,
    outputTokens: 12,
    totalTokens: 333,
    estimated: false,
    outcome: "ok",
  }])
})

test("other OpenAI-compatible endpoints send no stream_options; without usage in the stream it is estimated with the context tokenizer and marked estimated", async () => {
  const bodies: Record<string, unknown>[] = []
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    return sse([{ choices: [{ delta: { content: "abcd" }, finish_reason: "stop" }] }])
  }))
  const recorder = capture()

  await createInsightProviderFromEnv(
    { LLM_BASE_URL: "https://api.moonshot.cn/v1", LLM_MODEL: "kimi-k2.6" },
    { recorder },
  ).generateInsight("一二三四五六")

  expect(Object.hasOwn(bodies[0] ?? {}, "stream_options")).toBe(false)
  expect(recorder.calls).toEqual([{
    stage: "briefing",
    provider: "openai_compatible",
    model: "kimi-k2.6",
    inputTokens: 7,
    outputTokens: 1,
    totalTokens: 8,
    estimated: true,
    outcome: "ok",
  }])
})

test("every answer retry and fallback endpoint call is recorded: unaccepted calls carry no usage, the final success does", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    if (String(url).startsWith("https://dashscope-intl")) return new Response("busy", { status: 503 })
    return sse([{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }])
  }))
  const recorder = capture()

  const result = await createAnswerProviderFromEnv({
    ...DASHSCOPE_LLM,
    LLM_FALLBACK_BASE_URL: "http://127.0.0.1:4020/v1",
    LLM_FALLBACK_MODEL: "local-9b",
  }, { recorder }).generateAnswer("问", [])

  expect(result.kind).toBe("generated")
  expect(recorder.calls.map((call) => [call.provider, call.model, call.outcome, call.outputTokens, call.estimated])).toEqual([
    ["dashscope", "qwen-flash", "error", undefined, false],
    ["dashscope", "qwen-flash", "error", undefined, false],
    // A local compatible endpoint gives no streaming usage: it is estimated from the prompt and the text "ok".
    ["openai_compatible", "local-9b", "ok", 1, true],
  ])
  expect(recorder.calls[2]?.inputTokens).toBeGreaterThan(0)
})

test("a failure after acceptance (finish_reason=error) is outcome=error with usage estimated from the generated text", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => sse([
    { choices: [{ delta: { content: "{\"tags\":[" } }] },
    { choices: [{ delta: {}, finish_reason: "error" }] },
  ], false)))
  const recorder = capture()

  const result = await runWithProviderStage("consolidation", () =>
    createEventClassifierFromEnv({ LLM_BASE_URL: "https://api.moonshot.cn/v1", LLM_MODEL: "kimi" }, { recorder })
      .classifyEvents("prompt"))

  expect(result.kind).toBe("failed")
  // A JSON session retried three times as a whole: three HTTP calls, three lines, with the stage pinned to
  // consolidation by the call site.
  expect(recorder.calls).toHaveLength(3)
  expect(recorder.calls.every((call) => call.stage === "consolidation" && call.outcome === "error")).toBe(true)
  expect(recorder.calls[0]).toMatchObject({ estimated: true, outputTokens: 3 })
}, 20_000)

test("a truncated answer (finish_reason=length) fails for the user and is recorded as error in the ledger", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => sse([
    { choices: [{ delta: { content: "半截回答" } }] },
    { choices: [{ delta: {}, finish_reason: "length" }] },
    { choices: [], usage: { prompt_tokens: 50, completion_tokens: 4, total_tokens: 54 } },
  ])))
  const recorder = capture()

  const result = await createAnswerProviderFromEnv(DASHSCOPE_LLM, { recorder }).generateAnswer("问", [])

  expect(result.kind).toBe("failed")
  expect(recorder.calls.length).toBeGreaterThan(0)
  expect(recorder.calls.every((call) => call.outcome === "error" && call.totalTokens === 54)).toBe(true)
})

test("the classifier's default stage is classify; streaming usage is read for both Anthropic and Gemini", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
    if (String(url).includes("anthropic")) {
      return sse([
        { type: "message_start", message: { usage: { input_tokens: 40, output_tokens: 1 } } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "{}" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      ], false)
    }
    return sse([
      { candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 } },
    ], false)
  }))
  const anthropic = capture()
  await createEventClassifierFromEnv(
    { LLM_BASE_URL: "https://api.anthropic.com", LLM_MODEL: "claude-x", LLM_PROTOCOL: "anthropic", LLM_API_KEY: "k" },
    { recorder: anthropic },
  ).classifyEvents("p")
  expect(anthropic.calls).toEqual([{
    stage: "classify", provider: "anthropic", model: "claude-x",
    inputTokens: 40, outputTokens: 9, totalTokens: 49, estimated: false, outcome: "ok",
  }])

  const gemini = capture()
  await createInsightProviderFromEnv(
    { LLM_BASE_URL: "https://generativelanguage.googleapis.com", LLM_MODEL: "gemini-2.5-flash", LLM_PROTOCOL: "gemini" },
    { recorder: gemini, stage: "summarize" },
  ).generateInsight("p")
  expect(gemini.calls).toEqual([{
    stage: "summarize", provider: "gemini", model: "gemini-2.5-flash",
    inputTokens: 7, outputTokens: 2, totalTokens: 9, estimated: false, outcome: "ok",
  }])
})

function embeddingResponse(count: number, usage?: unknown): Response {
  return new Response(JSON.stringify({
    data: Array.from({ length: count }, (_, index) => ({ index, embedding: Array.from({ length: 1024 }, () => 0.1) })),
    ...(usage === undefined ? {} : { usage }),
  }))
}

test("DashScope embeddings: one line per batch with usage.total_tokens as is; query and index differ by kind, and the call site can pin re-embedding", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const input = (JSON.parse(String(init?.body)) as { input: string[] }).input
    return embeddingResponse(input.length, { prompt_tokens: input.length * 4, total_tokens: input.length * 4 })
  }))
  const recorder = capture()
  const embedder = createDashscopeEmbedder("k", undefined, undefined, { recorder })

  await embedder.embed(Array.from({ length: 11 }, (_, index) => `t${index}`), "document")
  await embedder.embed(["查询"], "query")
  await runWithProviderStage("embed_reembed", () => embedder.embed(["旧"], "document"))

  expect(recorder.calls.map((call) => [call.stage, call.inputTokens, call.totalTokens, call.estimated])).toEqual([
    ["embed_index", 40, 40, false],
    ["embed_index", 4, 4, false],
    ["embed_query", 4, 4, false],
    ["embed_reembed", 4, 4, false],
  ])
  expect(recorder.calls.every((call) => call.provider === "dashscope" && call.model === "text-embedding-v4")).toBe(true)
})

test("embedding usage is estimated from the text when absent; an upstream 500 is recorded as error with no usage", async () => {
  let fail = false
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (fail) return new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 })
    const body = JSON.parse(String(init?.body)) as { input?: string[] }
    return embeddingResponse(body.input?.length ?? 0)
  }))
  const recorder = capture()
  await createDashscopeEmbedder("k", undefined, undefined, { recorder }).embed(["abcdef"], "document")
  await createOpenAIEmbedder("http://127.0.0.1:1234/v1", "bge-m3", "", { recorder }).embed(["abcd"], "query")
  fail = true
  await expect(createDashscopeEmbedder("k", undefined, undefined, { recorder }).embed(["x"], "document")).rejects.toThrow()

  expect(recorder.calls).toEqual([
    { stage: "embed_index", provider: "dashscope", model: "text-embedding-v4", inputTokens: 3, outputTokens: undefined, totalTokens: 3, estimated: true, outcome: "ok" },
    { stage: "embed_query", provider: "openai_compatible", model: "bge-m3", inputTokens: 2, outputTokens: undefined, totalTokens: 2, estimated: true, outcome: "ok" },
    // The upstream returned 500, confirming the call did not complete: it is marked `unbilled` and the reservation is
    // not charged by estimate.
    { stage: "embed_index", provider: "dashscope", model: "text-embedding-v4", inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, estimated: false, outcome: "error", unbilled: true },
  ])
})

test("Jina rerank: usage.total_tokens is recorded as is, estimated when absent, and a 402 is recorded as error", async () => {
  const responses = [
    new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }], usage: { total_tokens: 77 } })),
    new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] })),
    new Response(JSON.stringify({ detail: "余额不足" }), { status: 402 }),
  ]
  vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!))
  const recorder = capture()
  const reranker = createJinaReranker("k", undefined, { recorder })
  const candidates = [{ index: 0, text: "一二三四" }]

  await reranker.rerank("问题", candidates, 1)
  await reranker.rerank("问题", candidates, 1)
  await expect(reranker.rerank("问题", candidates, 1)).rejects.toThrow(/402/)

  expect(recorder.calls).toEqual([
    { stage: "rerank", provider: "jina", model: "jina-reranker-v3.5", totalTokens: 77, estimated: false, outcome: "ok" },
    { stage: "rerank", provider: "jina", model: "jina-reranker-v3.5", totalTokens: 3, estimated: true, outcome: "ok" },
    { stage: "rerank", provider: "jina", model: "jina-reranker-v3.5", totalTokens: undefined, estimated: false, outcome: "error", unbilled: true },
  ])
})

test("a 2xx whose response body cannot be read is recorded as error with usage estimated from the text sent", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"results\": [", { status: 200 })))
  const recorder = capture()

  await expect(createJinaReranker("k", undefined, { recorder })
    .rerank("问题", [{ index: 0, text: "一二三四" }], 1)).rejects.toThrow()
  await expect(createDashscopeEmbedder("k", undefined, undefined, { recorder })
    .embed(["abcdef"], "document")).rejects.toThrow()

  expect(recorder.calls).toEqual([
    { stage: "rerank", provider: "jina", model: "jina-reranker-v3.5", totalTokens: 3, estimated: true, outcome: "error" },
    { stage: "embed_index", provider: "dashscope", model: "text-embedding-v4", inputTokens: 3, outputTokens: undefined, totalTokens: 3, estimated: true, outcome: "error" },
  ])
})

test("web search is recorded per call: one line each for success and failure, units = 1", async () => {
  const responses = [
    new Response(JSON.stringify({ results: [{ title: "t", url: "https://a.example", snippet: "s" }] })),
    new Response("nope", { status: 500 }),
  ]
  vi.stubGlobal("fetch", vi.fn(async () => responses.shift()!))
  const recorder = capture()
  const provider = createWebSearchProviderFromEnv({ TINYFISH_API_KEY: "k" }, { recorder })

  await provider.search("q")
  await provider.search("q")

  expect(recorder.calls).toEqual([
    { stage: "web_search", provider: "tinyfish", model: "tinyfish-search", units: 1, unit: "calls", estimated: false, outcome: "ok" },
    { stage: "web_search", provider: "tinyfish", model: "tinyfish-search", units: 1, unit: "calls", estimated: false, outcome: "error" },
  ])
})

test("without a recorder the adapters work normally and record nothing", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => sse([{ choices: [{ delta: { content: "x" }, finish_reason: "stop" }] }])))
  await expect(createAnswerProviderFromEnv(DASHSCOPE_LLM).generateAnswer("问", [])).resolves.toMatchObject({ kind: "generated" })
})

test("calls reported by a recognition command are recorded line by line on the engine side", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirabase-usage-cmd-"))
  try {
    const script = join(dir, "fake-asr.sh")
    const line = JSON.stringify({
      stage: "asr", provider: "dashscope", model: "qwen-audio-3.0-asr-flash",
      outputTokens: 12, units: 180, unit: "seconds", estimated: false, outcome: "ok", latencyMs: 900,
    })
    // Two requests (one failed in-place retry and one success) plus one malformed line, which is skipped.
    writeFileSync(script, [
      "#!/bin/sh",
      `printf '%s\\n' '${JSON.stringify({ stage: "asr", provider: "dashscope", model: "qwen-audio-3.0-asr-flash", estimated: false, outcome: "error", latencyMs: 15 })}' >> "$MIRABASE_PROVIDER_USAGE_FILE"`,
      `printf '%s\\n' '${line}' >> "$MIRABASE_PROVIDER_USAGE_FILE"`,
      `printf '%s\\n' 'not json' >> "$MIRABASE_PROVIDER_USAGE_FILE"`,
      "exit 0",
      "",
    ].join("\n"))
    chmodSync(script, 0o755)
    const recorder = capture()

    const parsed = await createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: script }, { recorder }).parseAudio({
      filename: "voice.wav",
      bytes: Uint8Array.from(Buffer.from("RIFF$\u0000\u0000\u0000WAVEfmt ")),
      mime: "audio/wav",
    })

    expect(parsed.noRecallableContent).toBeDefined()
    expect(recorder.calls).toEqual([
      { stage: "asr", provider: "dashscope", model: "qwen-audio-3.0-asr-flash", inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, estimated: false, outcome: "error" },
      { stage: "asr", provider: "dashscope", model: "qwen-audio-3.0-asr-flash", inputTokens: undefined, outputTokens: 12, totalTokens: undefined, units: 180, unit: "seconds", estimated: false, outcome: "ok" },
    ])
    // The latency measured by the subprocess goes into the ledger unchanged.
    expect(recorder.latencies).toEqual([15, 900])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
