import { expect, test } from "vitest"

import {
  DeferredRetryError,
  isTransientProviderFailure,
  ProviderRateLimitError,
  ProviderUnavailableError,
  resolveRateLimitBackoffSeconds,
} from "../processing-contracts.js"
import { sideStageProviderFailure } from "./side-stage-policy.js"

test("a Retry-After above the 900-second cap is clamped to the cap instead of falling back to the 65-second floor", () => {
  expect(resolveRateLimitBackoffSeconds(new ProviderRateLimitError("429", 3600))).toBe(900)
  expect(resolveRateLimitBackoffSeconds(new ProviderRateLimitError("429", 86_400))).toBe(900)
  expect(resolveRateLimitBackoffSeconds(new ProviderRateLimitError("429", 300))).toBe(300)
  expect(resolveRateLimitBackoffSeconds(new ProviderRateLimitError("429", 30))).toBe(65)
  expect(resolveRateLimitBackoffSeconds(new ProviderRateLimitError("429", Number.NaN))).toBe(65)
  expect(resolveRateLimitBackoffSeconds(new ProviderRateLimitError("429", undefined))).toBe(65)
})

test("a side stage failure reason that merely contains 429 is not a rate limit; only a 429 status code is", () => {
  for (const reason of ["model returned 429 tokens then stopped", "HTTP 500 upstream error (trace 429)", "context length 4290 exceeded"]) {
    expect(sideStageProviderFailure("summarize", reason, 0)).toBeInstanceOf(DeferredRetryError)
  }
  for (const reason of ["llm status 429", "status 429 Too Many Requests", "HTTP 429", "rate limit exceeded"]) {
    expect(sideStageProviderFailure("classify", reason, 0)).toBeInstanceOf(ProviderRateLimitError)
  }
})

test("upstream is temporarily unavailable on a typed error or a recognition command reporting 5xx, network failure or timeout", () => {
  expect(isTransientProviderFailure(new ProviderUnavailableError("dashscope embed failed (503)"))).toBe(true)
  expect(isTransientProviderFailure(new Error("whisper failed (exit code 1): Mirabase recognition failed: DashScope request failed (503)"))).toBe(true)
  expect(isTransientProviderFailure(new Error("native text recognition failed (exit code none): Command timed out after 120000ms"))).toBe(true)
  expect(isTransientProviderFailure(new Error("DashScope request failed (network)"))).toBe(true)
  expect(isTransientProviderFailure(new Error("DashScope request failed (400)"))).toBe(false)
  expect(isTransientProviderFailure(new Error("parse produced empty content"))).toBe(false)
})
