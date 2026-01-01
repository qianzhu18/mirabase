import { expect, test } from "vitest"

import { runInTenantScope } from "@mirabase/database"
import { Hono } from "hono"

import { currentContext, newSpanId, newTraceId, runWithContext } from "./context.js"
import { requestObservability } from "./http.js"
import {
  captureProviderCallContext,
  elapsedMs,
  estimateTokensFromChars,
  jobAttributionColumns,
  noteRequestAttribution,
  runWithRequestAttribution,
  type RequestAttribution,
  parseClientHeader,
  providerOfUrl,
  refusedByProvider,
  resolveProviderStage,
  runWithProviderStage,
  safeRecord,
  unconfirmedUsage,
} from "./provider-calls.js"

test("X-Mirabase-Client accepts only known platforms and safe version strings; anything else is treated as absent", () => {
  expect(parseClientHeader("mac")).toBe("mac")
  expect(parseClientHeader("iOS/2.3.1")).toBe("ios/2.3.1")
  expect(parseClientHeader(" android/1.0.0-beta+7 ")).toBe("android/1.0.0-beta+7")
  for (const platform of ["web", "extension", "mcp", "background", "unknown"]) {
    expect(parseClientHeader(`${platform}/1`)).toBe(`${platform}/1`)
  }
  expect(parseClientHeader(undefined)).toBeUndefined()
  expect(parseClientHeader("")).toBeUndefined()
  expect(parseClientHeader("windows/1.0")).toBeUndefined()
  expect(parseClientHeader("mac/")).toBeUndefined()
  expect(parseClientHeader("mac/1.0 beta")).toBeUndefined()
  expect(parseClientHeader("mac/1.0\nX-Injected: 1")).toBeUndefined()
  expect(parseClientHeader(`mac/${"1".repeat(33)}`)).toBeUndefined()
  expect(parseClientHeader("mac/1/2")).toBeUndefined()
})

test("the request middleware puts a validated client into the context and omits an unrecognized one", async () => {
  const seen: (string | undefined)[] = []
  const app = new Hono()
  app.use("*", requestObservability("tenant-local"))
  app.get("/probe", (context) => {
    seen.push(currentContext()?.client)
    return context.text("ok")
  })
  await app.request("/probe", { headers: { "x-mirabase-client": "web/3.1.0" } })
  await app.request("/probe", { headers: { "x-mirabase-client": "<script>" } })
  await app.request("/probe")
  expect(seen).toEqual(["web/3.1.0", undefined, undefined])
})

test("record context: a request uses the client and request id from its headers; a job or no context is background", () => {
  const request = runWithContext(
    { trace_id: newTraceId(), span_id: newSpanId(), request_id: "req_1", tenant: "tenant-process", client: "ios/2.0" },
    () => runInTenantScope("tenant-a", () => captureProviderCallContext()),
  )
  expect(request).toEqual({ tenant: "tenant-a", client: "ios/2.0", requestId: "req_1", jobId: null, ...NO_ATTRIBUTION })

  const withoutHeader = runWithContext(
    { trace_id: newTraceId(), span_id: newSpanId(), request_id: "req_2", tenant: "tenant-process" },
    () => captureProviderCallContext(),
  )
  // Without a narrowed database scope (single-tenant deployment), the process tenant from the log context is used.
  expect(withoutHeader).toEqual({ tenant: "tenant-process", client: null, requestId: "req_2", jobId: null, ...NO_ATTRIBUTION })

  const job = runWithContext(
    { trace_id: newTraceId(), span_id: newSpanId(), request_id: "req_origin", tenant: "tenant-b", job_id: "job_9", client: "mac/1" },
    () => runInTenantScope("tenant-b", () => captureProviderCallContext()),
  )
  expect(job).toEqual({ tenant: "tenant-b", client: "background", requestId: "req_origin", jobId: "job_9", ...NO_ATTRIBUTION })

  expect(captureProviderCallContext()).toEqual({ tenant: null, client: "background", requestId: null, jobId: null, ...NO_ATTRIBUTION })
})

const NO_ATTRIBUTION = { apiKeyId: null, principalId: null, route: null } as const

test("cost attribution: a request opens a slot that auth fills with key, principal and route; malformed values are skipped; a job uses its three row columns", async () => {
  const slot: RequestAttribution = {}
  const inRequest = await runWithRequestAttribution(slot, async () => {
    await Promise.resolve()
    noteRequestAttribution({ tenant: "tenant-a", apiKeyId: "key_1", principalId: "prn_1", route: "POST /v2/files/:file_id", metered: true })
    await Promise.resolve()
    return { context: captureProviderCallContext(), columns: jobAttributionColumns() }
  })
  expect(inRequest.context).toMatchObject({ apiKeyId: "key_1", principalId: "prn_1", route: "POST /v2/files/:file_id" })
  expect(inRequest.columns).toEqual(["key_1", "prn_1", "POST /v2/files/:file_id"])
  expect(slot).toEqual({ tenant: "tenant-a", apiKeyId: "key_1", principalId: "prn_1", route: "POST /v2/files/:file_id", metered: true })

  const hostile: RequestAttribution = {}
  runWithRequestAttribution(hostile, () => noteRequestAttribution({ apiKeyId: "key 1; drop", route: "/v2/no-method", principalId: "x".repeat(200) }))
  expect(hostile).toEqual({})

  // Outside any slot (startup probe, operator command): nothing is recorded and nothing throws.
  noteRequestAttribution({ apiKeyId: "key_2" })
  expect(captureProviderCallContext()).toMatchObject(NO_ATTRIBUTION)
  expect(jobAttributionColumns()).toEqual([null, null, null])

  const [a, b] = await Promise.all(["key_a", "key_b"].map((key) => runWithRequestAttribution({}, async () => {
    noteRequestAttribution({ apiKeyId: key })
    await new Promise((resolve) => setTimeout(resolve, 5))
    return captureProviderCallContext().apiKeyId
  })))
  expect([a, b]).toEqual(["key_a", "key_b"])
})

test("elapsed time is rounded to whole milliseconds and never negative", () => {
  expect(elapsedMs(performance.now() - 12.6)).toBeGreaterThanOrEqual(12)
  expect(elapsedMs(performance.now() + 1_000)).toBe(0)
})

test("stage: the one pinned by the call site wins, otherwise the adapter default", async () => {
  expect(resolveProviderStage("embed_index")).toBe("embed_index")
  expect(runWithProviderStage("embed_reembed", () => resolveProviderStage("embed_index"))).toBe("embed_reembed")
  await runWithProviderStage("distill", async () => {
    await Promise.resolve()
    expect(resolveProviderStage("consolidation")).toBe("distill")
  })
})

test("the provider is recognized by endpoint host, otherwise the caller's fallback is used", () => {
  expect(providerOfUrl("https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "openai_compatible")).toBe("dashscope")
  expect(providerOfUrl("https://ws-1.ap-southeast-1.maas.aliyuncs.com/api/v1", "other")).toBe("dashscope")
  expect(providerOfUrl("https://api.jina.ai/v1/rerank", "other")).toBe("jina")
  expect(providerOfUrl("https://api.search.tinyfish.ai?query=x", "other")).toBe("tinyfish")
  expect(providerOfUrl("https://api.anthropic.com/v1/messages", "openai_compatible")).toBe("anthropic")
  expect(providerOfUrl("https://generativelanguage.googleapis.com/v1beta", "openai_compatible")).toBe("gemini")
  expect(providerOfUrl("https://api.moonshot.cn/v1", "openai_compatible")).toBe("openai_compatible")
  expect(providerOfUrl("http://127.0.0.1:11434", "other")).toBe("other")
  expect(providerOfUrl("not a url", "other")).toBe("other")
})

test("estimates about 2 characters per token; safeRecord swallows recorder exceptions", () => {
  expect(estimateTokensFromChars(0)).toBe(0)
  expect(estimateTokensFromChars(5)).toBe(3)
  expect(estimateTokensFromChars(Number.NaN)).toBe(0)
  expect(() => safeRecord({ record() { throw new Error("boom") } }, {
    stage: "answer", provider: "dashscope", model: "m", estimated: false, outcome: "ok",
  })).not.toThrow()
})

test("reservation settlement: usage is known only when every row has usage or is confirmed unbilled; otherwise the reservation minus recorded usage of the same kind is recorded", () => {
  const llm = { stage: "answer" as const, provider: "dashscope" as const, model: "qwen-flash", inputTokens: 1_000, outputTokens: 8_192 }
  const call = { stage: "answer" as const, provider: "dashscope" as const, model: "qwen-flash", estimated: false, outcome: "error" as const }
  // Accepted, with usage estimated from characters: known.
  expect(unconfirmedUsage(llm, [{ ...call, inputTokens: 1_000, outputTokens: 40, estimated: true }])).toBeUndefined()
  // The provider returned 429: confirmed unbilled.
  expect(unconfirmedUsage(llm, [{ ...call, unbilled: true }])).toBeUndefined()
  // Unreachable or canceled with no response: the full reservation counts. The same holds when no row was recorded.
  expect(unconfirmedUsage(llm, [call])).toEqual({ stage: "answer", provider: "dashscope", model: "qwen-flash", inputTokens: 1_000, outputTokens: 8_192 })
  expect(unconfirmedUsage(llm, [])).toEqual(unconfirmedUsage(llm, [call]))
  // Partly recorded: only the difference is added, and only the same unit is subtracted.
  const asr = { stage: "asr" as const, provider: "dashscope" as const, model: "m", units: 8_000, unit: "seconds" as const }
  expect(unconfirmedUsage(asr, [{ ...call, stage: "asr", units: 600, unit: "seconds" }, { ...call, stage: "asr" }]))
    .toEqual({ stage: "asr", provider: "dashscope", model: "m", units: 7_400, unit: "seconds" })
  expect(unconfirmedUsage(asr, [{ ...call, stage: "asr", units: 9_000, unit: "seconds" }, { ...call, stage: "asr" }])).toBeUndefined()
})

test("a provider refusal is any non-2xx except a gateway timeout; no response is not a refusal", () => {
  expect([200, 204, 400, 401, 402, 413, 429, 500, 502, 503, 504, 524].map((status) => refusedByProvider(status)))
    .toEqual([false, false, true, true, true, true, true, true, true, true, false, false])
  expect(refusedByProvider(undefined)).toBe(false)
})
