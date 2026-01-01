import { afterEach, expect, test, vi } from "vitest"

import { captureLogs } from "../observability/logger.js"
import { createAnswerProviderFromEnv } from "./llm.js"

// Runs from the adapter to the line actually written and asserts that neither the key nor user content from a provider
// exception is in the log, while the stable prefix remains.

const ENV = {
  LLM_BASE_URL: "https://llm.example.com/v1",
  LLM_API_KEY: "cloud-key",
  LLM_MODEL: "qwen-flash",
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("keys and user content in a provider exception stay out of the log and the stable prefix is kept", async () => {
  const providerError =
    "upstream connection reset: Authorization: Bearer sk-live-abcdefghijklmnop0123 input=我的私人笔记：明天去医院复查"
  vi.stubGlobal("fetch", vi.fn(async () => {
    throw new Error(providerError)
  }))
  const captured = captureLogs()
  let result
  try {
    result = await createAnswerProviderFromEnv(ENV).generateAnswer("我明天要做什么？", [
      { index: 1, title: "笔记", text: "明天去医院复查" },
    ])
  } finally {
    captured.restore()
  }

  expect(result).toMatchObject({ kind: "failed" })
  const failures = captured.lines().filter((line) => line["event"] === "llm.answer_endpoint_failed")
  expect(failures.length).toBeGreaterThan(0)
  for (const line of failures) {
    expect(line["reason"]).toBe("upstream connection reset")
    expect(typeof line["reason_digest"]).toBe("string")
  }
  const text = captured.text()
  expect(text).not.toContain("sk-live-abcdefghijklmnop0123")
  expect(text).not.toContain("私人笔记")
  expect(text).not.toContain("医院")
})
