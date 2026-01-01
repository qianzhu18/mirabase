import { expect, test, vi } from "vitest"

import { FACT_EXTRACTION_SYSTEM_PROMPT } from "../adapters/fact-extraction-prompt.js"
import { createFactExtractorFromEnv, type ExtractionResult, type FactExtractor } from "../adapters/llm.js"
import { distillEntry, type EntryDistillationInput, type ProviderCallUsage } from "./entry-distillation.js"

// Every call sent to the provider is metered: an endpoint fallback and a retry of the whole chain are each a billed
// call, and the partial output of a call that fails mid-generation is billed too.

const INPUT: EntryDistillationInput = {
  event: { id: "ent_usage", capturedAt: "2026-10-03T08:00:00.000Z", content: { text: "明天下午三点评审预算。" } },
  attribution: undefined,
  memoryConfirmed: true,
  timezone: "Asia/Shanghai",
}
const PROMPT = "PROMPT"
const PER_CALL_PROMPT = FACT_EXTRACTION_SYSTEM_PROMPT.length + PROMPT.length
const JSON_OK = JSON.stringify({ memoryFacts: [], episodeRelations: [] })

function extractor(result: ExtractionResult & { readonly calls?: readonly ProviderCallUsage[] }): FactExtractor {
  return { extractFacts: async () => result }
}

test("a call that fails mid-generation before the fallback is metered too: two calls, two prompts, two outputs", async () => {
  const attempt = await distillEntry(
    extractor({ kind: "generated", json: JSON_OK, calls: [{ completionChars: 120 }, { completionChars: JSON_OK.length }] }),
    "ent_usage",
    INPUT,
    PROMPT,
  )
  expect(attempt.kind).toBe("extracted")
  expect(attempt.kind === "extracted" ? attempt.usage : undefined).toEqual({
    modelCalls: 2,
    promptChars: PER_CALL_PROMPT * 2,
    completionChars: 120 + JSON_OK.length,
    estimatedTokens: Math.ceil((PER_CALL_PROMPT * 2 + 120 + JSON_OK.length) / 2),
  })
})

test("usage is recorded when every attempt fails after reaching the provider", async () => {
  const attempt = await distillEntry(
    extractor({ kind: "failed", reason: "upstream finish_reason=error", calls: [{ completionChars: 40 }, { completionChars: 0 }, { completionChars: 10 }] }),
    "ent_usage",
    INPUT,
    PROMPT,
  )
  expect(attempt).toMatchObject({
    kind: "failed",
    usage: { modelCalls: 3, promptChars: PER_CALL_PROMPT * 3, completionChars: 50 },
  })
})

test("an extractor without per-call usage records one call on success and none on failure", async () => {
  const ok = await distillEntry(extractor({ kind: "generated", json: JSON_OK }), "ent_usage", INPUT, PROMPT)
  expect(ok.kind === "extracted" ? ok.usage : undefined).toMatchObject({ modelCalls: 1, completionChars: JSON_OK.length })
  const failed = await distillEntry(extractor({ kind: "failed", reason: "llm status 500" }), "ent_usage", INPUT, PROMPT)
  expect(failed).toEqual({ kind: "failed", reason: "llm status 500" })
})

test("a job cancelled after the provider started streaming still records the call already spent", async () => {
  let streamStalled: (() => void) | undefined
  const stalled = new Promise<void>((resolve) => {
    streamStalled = resolve
  })
  const encoder = new TextEncoder()
  vi.stubGlobal("fetch", vi.fn(async () => {
    let pulls = 0
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        if (pulls === 1) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "{\"memoryFacts\":[" } }] })}\n\n`))
          return Promise.resolve()
        }
        // The first frame has been read; the stream stalls until the caller cancels.
        streamStalled?.()
        return new Promise<void>(() => undefined)
      },
    }), { status: 200 })
  }))
  const controller = new AbortController()
  const extractorFromEnv = createFactExtractorFromEnv({ LLM_BASE_URL: "https://api.moonshot.cn/v1", LLM_MODEL: "kimi" })

  const pending = distillEntry(extractorFromEnv, "ent_usage", INPUT, PROMPT, controller.signal)
  await stalled
  controller.abort(new Error("job cancelled"))
  const attempt = await pending

  expect(attempt).toMatchObject({
    kind: "failed",
    usage: { modelCalls: 1, completionChars: "{\"memoryFacts\":[".length },
  })
  vi.unstubAllGlobals()
})
