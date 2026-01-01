import { describe, expect, test } from "vitest"
import { dreamPromptTokens } from "../dreaming/d4-prompt.js"
import { countContextTokens } from "./context-tokenizer.js"

import { createDreamJudge, createDreamJudgeFromEnv } from "./dream-judge.js"
import { ProviderCallsAbortedError, type FactExtractor } from "./llm.js"

// No requests are sent here: an unconfigured endpoint gives a no-op judge, and the rest use injected doubles.

function extractor(run: FactExtractor["extractFacts"]): FactExtractor {
  return { extractFacts: run, configured: true }
}

const signal = new AbortController().signal

describe("createDreamJudge", () => {
  test("a Chinese reply is metered with `countContextTokens`, not characters / 2", async () => {
    const json = "{" + "这是一段中文内容，".repeat(40) + "}"
    const judge = createDreamJudge(extractor(() => Promise.resolve({ kind: "generated", json })), "m1")
    const result = await judge.judge("提示词中文内容", signal)
    if (result.kind !== "generated") throw new Error("unreachable")
    expect(result.usage.estimatedTokens).toBe(dreamPromptTokens("提示词中文内容") + countContextTokens(json))
    // For a Chinese reply `countContextTokens` is clearly more than characters / 2.
    expect(countContextTokens(json)).toBeGreaterThan(json.length / 2)
  })

  test("generated: carries usage (call count, characters, estimated tokens)", async () => {
    const judge = createDreamJudge(extractor(() => Promise.resolve({ kind: "generated", json: "{}", calls: [{ completionChars: 2 }, { completionChars: 4 }] })), "m1")
    expect(judge.configured).toBe(true)
    expect(judge.model).toBe("m1")
    const result = await judge.judge("hello", signal)
    expect(result.kind).toBe("generated")
    if (result.kind !== "generated") throw new Error("unreachable")
    expect(result.usage.modelCalls).toBe(2)
    expect(result.usage.completionChars).toBe(6)
    // The unit is `countContextTokens`: the prompt counts once per call, a reply with known text is tokenized, and
    // other replies count one token per character (6 − 2 = 4).
    expect(result.usage.estimatedTokens).toBe(dreamPromptTokens("hello") * 2 + countContextTokens("{}") + 4)
  })

  test("failed: carries usage, and the reason code contains no content", async () => {
    const judge = createDreamJudge(extractor(() => Promise.resolve({ kind: "failed", reason: "llm status 503", calls: [{ completionChars: 0 }] })))
    expect(await judge.judge("hello", signal)).toMatchObject({ kind: "failed", reason: "llm status 503", usage: { modelCalls: 1 } })
  })

  test("abort: billed calls of a `ProviderCallsAbortedError` are returned as usage", async () => {
    const judge = createDreamJudge(extractor(() => Promise.reject(new ProviderCallsAbortedError(new Error("aborted"), [{ completionChars: 7 }]))))
    expect(await judge.judge("hello", signal)).toMatchObject({ kind: "failed", reason: "aborted", usage: { modelCalls: 1, completionChars: 7 } })
  })

  test("other errors record zero usage when the signal is already aborted; the rest propagate unchanged", async () => {
    const aborted = new AbortController()
    aborted.abort()
    const abortedJudge = createDreamJudge(extractor(() => Promise.reject(new Error("aborted"))))
    expect(await abortedJudge.judge("hello", aborted.signal)).toMatchObject({ kind: "failed", reason: "aborted", usage: { modelCalls: 0 } })
    const failing = createDreamJudge(extractor(() => Promise.reject(new Error("bug"))))
    await expect(failing.judge("hello", signal)).rejects.toThrow("bug")
  })
})

test("`createDreamJudgeFromEnv` returns a no-op judge without creating a session when no endpoint is configured", () => {
  expect(createDreamJudgeFromEnv({}, {}).configured).toBe(false)
})
