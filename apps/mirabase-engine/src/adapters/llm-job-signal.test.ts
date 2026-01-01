import { afterEach, expect, test, vi } from "vitest"

import { createEventClassifierFromEnv, createFactExtractorFromEnv, createInsightProviderFromEnv } from "./llm.js"

// Cancel, delete and lease loss must stop billed calls: the job's abort signal reaches the summary, classification and
// distillation model calls, so a canceled job does not run the whole endpoint chain with its retries.

const ENV = {
  LLM_BASE_URL: "https://cloud.example/v1",
  LLM_API_KEY: "cloud-key",
  LLM_MODEL: "deepseek/deepseek-v4-flash-0731",
}

/**
 * An upstream that never responds and disconnects only when the request's own signal aborts, like a real dropped
 * connection.
 */
function hangingFetch(): ReturnType<typeof vi.fn> {
  const mock = vi.fn((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    }))
  vi.stubGlobal("fetch", mock)
  return mock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test.each([
  ["提炼", (signal: AbortSignal) => createFactExtractorFromEnv(ENV).extractFacts("prompt", signal)],
  ["分类", (signal: AbortSignal) => createEventClassifierFromEnv(ENV).classifyEvents("prompt", signal)],
  ["概要", (signal: AbortSignal) => createInsightProviderFromEnv(ENV).generateInsight("prompt", signal)],
])("%s: an in-flight request aborts with the job signal and skips the endpoint chain and retries", async (_name, call) => {
  const fetchMock = hangingFetch()
  const controller = new AbortController()
  const pending = call(controller.signal)
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

  controller.abort(new Error("cancel_requested"))

  await expect(pending).rejects.toThrow("cancel_requested")
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

test.each([
  ["提炼", (signal: AbortSignal) => createFactExtractorFromEnv(ENV).extractFacts("prompt", signal)],
  ["分类", (signal: AbortSignal) => createEventClassifierFromEnv(ENV).classifyEvents("prompt", signal)],
  ["概要", (signal: AbortSignal) => createInsightProviderFromEnv(ENV).generateInsight("prompt", signal)],
])("%s: no request is sent when the signal is already aborted", async (_name, call) => {
  const fetchMock = hangingFetch()
  const controller = new AbortController()
  controller.abort(new Error("cancel_requested"))

  await expect(call(controller.signal)).rejects.toThrow("cancel_requested")
  expect(fetchMock).not.toHaveBeenCalled()
})
