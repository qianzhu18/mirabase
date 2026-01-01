import { afterEach, expect, test, vi } from "vitest"

import { createAnswerProviderFromEnv, createFactExtractorFromEnv } from "./llm.js"

// Structured output switch (`{prefix}JSON_RESPONSE_FORMAT`).
//
// The switch needs two keys: the endpoint declares that it accepts the field, and the call site declares that this call
// wants JSON. This file pins three things: the default request is unchanged, only the intended call sites turn it on,
// and a misconfiguration fails immediately.

function sseResponse(content: string): Response {
  const payload = JSON.stringify({ choices: [{ delta: { content } }] })
  return new Response(`data: ${payload}\n\ndata: [DONE]\n\n`, { status: 200 })
}

const ENV = {
  LLM_BASE_URL: "https://cloud.example/v1",
  LLM_API_KEY: "cloud-key",
  LLM_MODEL: "deepseek/deepseek-v4-flash-0731",
}

function bodyOf(mock: ReturnType<typeof vi.fn>, call: number): Record<string, unknown> {
  const init = mock.mock.calls[call]?.[1] as RequestInit | undefined
  return JSON.parse(String(init?.body)) as Record<string, unknown>
}

afterEach(() => {
  vi.unstubAllGlobals()
})

// Without the variable the request body has no extra key. The whole key set is compared rather than
// `expect(body.response_format).toBeUndefined()`, which would miss any other added key.
test("without the variable the distillation request body has exactly the default key set", async () => {
  const fetchMock = vi.fn(async () => sseResponse('{"memoryFacts":[]}'))
  vi.stubGlobal("fetch", fetchMock)

  await createFactExtractorFromEnv(ENV).extractFacts("prompt")

  expect(Object.keys(bodyOf(fetchMock, 0)).sort()).toEqual(["max_tokens", "messages", "model", "stream"])
})

test("the distillation request body carries response_format only when json_object is set", async () => {
  const fetchMock = vi.fn(async () => sseResponse('{"memoryFacts":[]}'))
  vi.stubGlobal("fetch", fetchMock)

  await createFactExtractorFromEnv({ ...ENV, LLM_JSON_RESPONSE_FORMAT: "json_object" }).extractFacts("prompt")

  expect(bodyOf(fetchMock, 0).response_format).toEqual({ type: "json_object" })
})

// One endpoint serves both distillation and answers. With only an endpoint-level key, answers would get JSON mode too,
// and answers must be prose; this is why the call-site key exists.
test("with the variable set, the answer path still sends no response_format", async () => {
  const fetchMock = vi.fn(async () => sseResponse("普通散文答案"))
  vi.stubGlobal("fetch", fetchMock)

  const provider = createAnswerProviderFromEnv({ ...ENV, LLM_JSON_RESPONSE_FORMAT: "json_object" })
  await provider.generateAnswer("问题", [{ index: 1, title: "证据标题", text: "证据" }])

  expect("response_format" in bodyOf(fetchMock, 0)).toBe(false)
})

test.each([["off"], ["none"], [""], ["  "]])("an explicit off value %j equals unset", async (raw) => {
  const fetchMock = vi.fn(async () => sseResponse('{"memoryFacts":[]}'))
  vi.stubGlobal("fetch", fetchMock)

  await createFactExtractorFromEnv({ ...ENV, LLM_JSON_RESPONSE_FORMAT: raw }).extractFacts("prompt")

  expect("response_format" in bodyOf(fetchMock, 0)).toBe(false)
})

// An invalid value throws instead of falling back: a switch believed to be on but actually off is completely silent.
test("an invalid value fails at startup without a silent fallback", () => {
  expect(() => createFactExtractorFromEnv({ ...ENV, LLM_JSON_RESPONSE_FORMAT: "json_schema" })).toThrow(
    "LLM_JSON_RESPONSE_FORMAT",
  )
  expect(() => createFactExtractorFromEnv({ ...ENV, LLM_JSON_RESPONSE_FORMAT: "true" })).toThrow(
    "LLM_JSON_RESPONSE_FORMAT",
  )
})

// The anthropic and gemini builders have no equivalent field. Letting the switch silently do nothing would give the
// operator a false JSON guarantee.
test("setting the variable under a non-openai protocol fails at startup", () => {
  expect(() =>
    createFactExtractorFromEnv({
      ...ENV,
      LLM_PROTOCOL: "gemini",
      LLM_JSON_RESPONSE_FORMAT: "json_object",
    }),
  ).toThrow("is only supported with the openai protocol")
})

// The variable counts as intent to configure, like REASONING_EFFORT: setting only it without BASE_URL/MODEL must fail
// by name, not degrade silently to not_configured.
test("setting only the variable without BASE_URL/MODEL fails by name instead of counting as unconfigured", () => {
  expect(() => createFactExtractorFromEnv({ LLM_JSON_RESPONSE_FORMAT: "json_object" })).toThrow("LLM_BASE_URL")
})

test("the fallback endpoint is configured independently and the primary is unaffected", async () => {
  const fetchMock = vi.fn(async (url: unknown) =>
    String(url).startsWith("https://cloud.example")
      ? new Response("down", { status: 503 })
      : sseResponse('{"memoryFacts":[]}'),
  )
  vi.stubGlobal("fetch", fetchMock)

  await createFactExtractorFromEnv({
    ...ENV,
    LLM_FALLBACK_BASE_URL: "http://127.0.0.1:4020/v1",
    LLM_FALLBACK_MODEL: "ornith-1.0-9b",
    LLM_FALLBACK_JSON_RESPONSE_FORMAT: "json_object",
  }).extractFacts("prompt")

  expect("response_format" in bodyOf(fetchMock, 0)).toBe(false)
  expect(bodyOf(fetchMock, 1).response_format).toEqual({ type: "json_object" })
})
