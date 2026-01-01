import { afterEach, expect, test, vi } from "vitest"
import { isPostPublishRequestError } from "../jobs/failure-policy.js"
import { sideStageProviderFailure } from "../ingest/side-stage-policy.js"
import { captureLogs } from "../observability/logger.js"
import { createInsightProviderFromEnv } from "./llm.js"
import { llmHttpFailureReason } from "./llm-http-error.js"

const ENV = { LLM_BASE_URL: "https://llm.example/v1", LLM_API_KEY: "private-key-fixture", LLM_MODEL: "qwen-flash" }
afterEach(() => { vi.unstubAllGlobals() })

test.each([
  [400, "data_inspection_failed", true],
  [400, "invalid_parameter_error", false],
  [401, "invalid_api_key", false],
  [403, "access_denied", false],
  [404, "model_not_found", false],
  [404, "model_not_supported", false],
] as const)("HTTP %s with %s from a compatible endpoint keeps only the machine code; content moderation is terminal=%s", async (status, code, terminal) => {
  const response = new Response(JSON.stringify({ error: {
    code, type: "invalid_request_error", param: null, message: "private-key-fixture 私人正文",
  } }), { status })
  const reason = await llmHttpFailureReason(response, ENV.LLM_API_KEY)
  expect(reason).toBe(`llm status ${status} code=${code}`)
  expect(response.bodyUsed).toBe(true)
  for (const stage of ["summarize", "classify", "relate"] as const) {
    const error = stage === "relate" ? new Error(reason) : sideStageProviderFailure(stage, reason, 0)
    expect(isPostPublishRequestError(stage, error)).toBe(terminal)
  }
})

test.each(["DataInspectionFailed", "Arrearage", "InvalidApiKey", "ModelNotFound", "InvalidParameter"])(
  "the %s code of an HTTP 400 passes the LLM and side-stage boundaries, and neither content nor key is logged",
  async (code) => {
    for (const nested of [false, true]) {
      const response = new Response(JSON.stringify(nested
        ? { error: { code, message: "private-key-fixture 私人正文" } }
        : { code, message: "private-key-fixture 私人正文" }), { status: 400 })
      vi.stubGlobal("fetch", vi.fn(async () => response))
      const captured = captureLogs()
      try {
        const result = await createInsightProviderFromEnv(ENV).generateInsight("私人正文")
        expect(result).toEqual({ kind: "failed", reason: `llm status 400 code=${code}` })
        expect(response.bodyUsed).toBe(true)
        if (result.kind !== "failed") throw new Error("expected provider failure")
        const error = sideStageProviderFailure("summarize", result.reason, 0)
        expect(isPostPublishRequestError("summarize", error)).toBe(code === "DataInspectionFailed")
        expect(captured.text()).not.toContain("private-key-fixture")
        expect(captured.text()).not.toContain("私人正文")
      } finally { captured.restore() }
    }
  },
)

test.each([
  "not JSON",
  JSON.stringify({ error: { code: "private-key-fixture", message: "私人正文" } }),
  JSON.stringify({ code: "unrecognized-provider-code" }),
  JSON.stringify({ error: { code: "DataInspectionFailed_extra" } }),
  JSON.stringify({ code: "DataInspectionFailed", message: "x".repeat(32_768) }),
])("an unknown, malformed or oversized error body keeps only the status code %#", async (body) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 400 })))
  expect(await createInsightProviderFromEnv(ENV).generateInsight("私人正文"))
    .toEqual({ kind: "failed", reason: "llm status 400" })
})

test("a structured moderation code does not make 429 / 5xx terminal, and a similar code is not treated as moderation", () => {
  for (const [status, code] of [[429, "DataInspectionFailed"], [500, "DataInspectionFailed"], [400, "DataInspectionFailed_extra"]] as const) {
    expect(isPostPublishRequestError("summarize", Object.assign(new Error("rejected"), { status, code }))).toBe(false)
  }
  expect(isPostPublishRequestError("summarize", Object.assign(new Error("rejected"), { status: 400, code: "DataInspectionFailed" }))).toBe(true)
})

test.each(["DataInspectionFailed", "data_inspection_failed"])("moderation code %s may be followed by punctuation but does not match the prefix of a longer code", (code) => {
  for (const suffix of [", provider rejected", ")", "; retry", "：审核拒绝"]) {
    expect(isPostPublishRequestError("summarize", new Error(`llm status 400 code=${code}${suffix}`))).toBe(true)
  }
  for (const suffix of ["_extra", ".Unknown", "-extra", "Extra", "0"]) {
    expect(isPostPublishRequestError("summarize", new Error(`llm status 400 code=${code}${suffix},`))).toBe(false)
  }
})
