import { afterEach, expect, test, vi } from "vitest"

import { createAnswerProviderFromEnv } from "./llm.js"

// Completeness of the answer stream: a stream that breaks without a finish reason or hits max_tokens is not a complete
// answer; a last frame without a trailing newline is not lost; and generation stops when the client is gone (`onDelta`
// throws).

const ENV = { LLM_BASE_URL: "http://127.0.0.1:9/v1", LLM_MODEL: "fake-model", LLM_API_KEY: "test" }
const FALLBACK_ENV = {
  ...ENV,
  LLM_FALLBACK_BASE_URL: "http://127.0.0.1:10/v1",
  LLM_FALLBACK_MODEL: "fallback-model",
}
const CONTEXTS = [{ index: 1, title: "t", text: "x" }]
const encoder = new TextEncoder()
const frame = (content: string, finish?: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, ...(finish === undefined ? {} : { finish_reason: finish }) }] })}\n\n`

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Stub that emits SSE in chunks; `pulls` counts upstream reads. */
function streamOf(parts: readonly string[]): { readonly response: () => Response; readonly pulls: () => number } {
  let pulled = 0
  return {
    pulls: () => pulled,
    response: () => {
      let index = 0
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1
          const part = parts[index]
          index += 1
          if (part === undefined) controller.close()
          else controller.enqueue(encoder.encode(part))
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } })
    },
  }
}

test("a stream that breaks with neither a finish reason nor [DONE] is not a complete answer", async () => {
  const stream = streamOf([frame("预算两百万，"), frame("其中一百二十万已经")])
  vi.stubGlobal("fetch", vi.fn(async () => stream.response()))
  const result = await createAnswerProviderFromEnv(ENV).generateAnswer("预算?", CONTEXTS)
  expect(result.kind).toBe("failed")
})

test("finish_reason=length (output cap reached) is not a complete answer", async () => {
  const stream = streamOf([frame("结论是："), frame("第一，", "length")])
  vi.stubGlobal("fetch", vi.fn(async () => stream.response()))
  const result = await createAnswerProviderFromEnv(ENV).generateAnswer("q", CONTEXTS)
  expect(result).toMatchObject({ kind: "failed", reason: expect.stringContaining("length") })
})

test("a last frame without a trailing newline is still read into the answer", async () => {
  const last = `data: ${JSON.stringify({ choices: [{ delta: { content: "第二句[1]。" }, finish_reason: "stop" }] })}`
  const stream = streamOf([frame("第一句。"), last])
  vi.stubGlobal("fetch", vi.fn(async () => stream.response()))
  const result = await createAnswerProviderFromEnv(ENV).generateAnswer("q", CONTEXTS)
  expect(result).toEqual({ kind: "generated", answer: "第一句。第二句[1]。" })
})

test("a compatible endpoint that sends only [DONE] without a finish reason is complete", async () => {
  const stream = streamOf([frame("好的[1]。"), "data: [DONE]\n\n"])
  vi.stubGlobal("fetch", vi.fn(async () => stream.response()))
  const result = await createAnswerProviderFromEnv(ENV).generateAnswer("q", CONTEXTS)
  expect(result).toEqual({ kind: "generated", answer: "好的[1]。" })
})

test("an incomplete stream retries on the fallback endpoint when no delta was emitted yet", async () => {
  const broken = streamOf([frame("半截")])
  const whole = streamOf([frame("完整答案[1]。", "stop")])
  vi.stubGlobal("fetch", vi.fn(async (url: unknown) =>
    String(url).startsWith("http://127.0.0.1:10") ? whole.response() : broken.response()))
  const result = await createAnswerProviderFromEnv(FALLBACK_ENV).generateAnswer("q", CONTEXTS)
  expect(result).toEqual({ kind: "generated", answer: "完整答案[1]。" })
})

test("a client disconnect (onDelta throws) stops reading upstream instead of finishing the generation", async () => {
  const stream = streamOf([...Array.from({ length: 50 }, (_u, index) => frame(`片段${index}；`)), frame("", "stop")])
  vi.stubGlobal("fetch", vi.fn(async () => stream.response()))
  let deliveries = 0
  const result = await createAnswerProviderFromEnv(ENV).generateAnswer("q", CONTEXTS, () => {
    deliveries += 1
    throw new TypeError("Invalid state: Controller is already closed")
  })
  expect(result.kind).toBe("failed")
  expect(deliveries).toBe(1)
  expect(stream.pulls()).toBeLessThan(10)
})
