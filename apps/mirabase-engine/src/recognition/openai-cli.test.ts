import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "vitest"

import { DashScopeRateLimitError, DashScopeRequestError } from "./dashscope.js"
import { createTranscriber, createVisionRecognizer, recognitionEndpoint, segmentsOf } from "./openai-cli.js"
import { PROVIDER_USAGE_FILE_ENV, readRecognitionUsage } from "./usage-file.js"

type Call = { readonly url: string; readonly headers: Record<string, string>; readonly body: unknown }

function fakeFetch(responses: readonly Response[]): { readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>; readonly calls: Call[] } {
  const calls: Call[] = []
  let next = 0
  return {
    calls,
    fetch: async (input, init) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string>, body: init?.body })
      const response = responses[next]
      next += 1
      if (response === undefined) throw new Error("unexpected request")
      return response
    },
  }
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } })

const endpoint = { baseUrl: "https://vision.example/v1", model: "vision-model", apiKey: "key-1" }

describe("recognitionEndpoint", () => {
  test("falls back to the LLM endpoint for OCR and to whisper-1 for the transcription model", () => {
    const env = { LLM_BASE_URL: "https://llm.example/v1/", LLM_MODEL: "chat-model", LLM_API_KEY: "llm-key" }

    expect(recognitionEndpoint(env, "OCR")).toEqual({ baseUrl: "https://llm.example/v1", model: "chat-model", apiKey: "llm-key" })
    expect(recognitionEndpoint(env, "ASR")).toEqual({ baseUrl: "https://llm.example/v1", model: "whisper-1", apiKey: "llm-key" })
  })

  test("prefers the slot's own variables", () => {
    const env = { LLM_BASE_URL: "https://llm.example/v1", LLM_MODEL: "chat-model", MIRABASE_OCR_BASE_URL: "https://ocr.example/v1", MIRABASE_OCR_MODEL: "ocr-model", MIRABASE_OCR_API_KEY: "ocr-key" }

    expect(recognitionEndpoint(env, "OCR")).toEqual({ baseUrl: "https://ocr.example/v1", model: "ocr-model", apiKey: "ocr-key" })
  })

  test("names the missing variables", () => {
    expect(() => recognitionEndpoint({}, "OCR")).toThrow("MIRABASE_OCR_BASE_URL and MIRABASE_OCR_MODEL")
  })

  test("refuses to send a key over plain http to a public host", () => {
    const withKey = (url: string) => () => recognitionEndpoint({ LLM_BASE_URL: url, LLM_MODEL: "m", LLM_API_KEY: "sk-real" }, "OCR")
    expect(withKey("http://api.example.com/v1")).toThrow("plain http")
    expect(withKey("http://8.8.8.8:8000/v1")).toThrow("plain http")
    expect(withKey("http://172.32.0.1/v1")).toThrow("plain http")
    for (const local of ["http://host.docker.internal:11434/v1", "http://vision:8000/v1", "http://127.0.0.1:8000/v1", "http://172.17.0.1:11434/v1", "http://192.168.1.20/v1", "http://gpu.lan:8000/v1", "http://[::1]:8000/v1", "https://api.example.com/v1"]) {
      expect(withKey(local)).not.toThrow()
    }
  })

  test("allows plain http to any host when no key is sent", () => {
    expect(recognitionEndpoint({ LLM_BASE_URL: "http://api.example.com/v1", LLM_MODEL: "m", LLM_API_KEY: "local" }, "OCR").apiKey).toBe("local")
    expect(recognitionEndpoint({ LLM_BASE_URL: "http://api.example.com/v1", LLM_MODEL: "m" }, "ASR").apiKey).toBe("")
  })
})

describe("createVisionRecognizer", () => {
  test("sends the image as a data URL and returns the text without positions", async () => {
    const { fetch, calls } = fakeFetch([json({ choices: [{ message: { content: " Invoice 42\nTotal 10 EUR \n" } }] })])

    const result = await createVisionRecognizer(endpoint, fetch)({ filePath: "/tmp/normalized.png", bytes: new Uint8Array([1, 2, 3]), width: 10, height: 10 })

    expect(result).toEqual({ protocol: "mirabase.ocr-text.v1", text: "Invoice 42\nTotal 10 EUR", reason: "missing_or_invalid_coordinates" })
    expect(calls[0]?.url).toBe("https://vision.example/v1/chat/completions")
    expect(calls[0]?.headers["authorization"]).toBe("Bearer key-1")
    const sent = JSON.parse(String(calls[0]?.body)) as { model: string; messages: { content: { type: string; image_url?: { url: string } }[] }[] }
    expect(sent.model).toBe("vision-model")
    expect(sent.messages[0]?.content[1]?.image_url?.url).toBe("data:image/png;base64,AQID")
  })

  test("returns empty text when the model says the image has none", async () => {
    const { fetch } = fakeFetch([json({ choices: [{ message: { content: "NO_TEXT" } }] })])

    const result = await createVisionRecognizer(endpoint, fetch)({ filePath: "/tmp/normalized.jpg", bytes: new Uint8Array([1]), width: 1, height: 1 })

    expect(result).toMatchObject({ text: "" })
  })

  test("turns 429 into the rate-limit error and a refusal into a permanent request error", async () => {
    const limited = fakeFetch([json({ error: { code: "rate_limit_exceeded", message: "slow down" } }, 429, { "retry-after": "7" })])
    const refused = fakeFetch([json({ error: { code: "invalid_api_key", message: "bad key" } }, 401)])
    const image = { filePath: "/tmp/a.png", bytes: new Uint8Array([1]), width: 1, height: 1 }

    await expect(createVisionRecognizer(endpoint, limited.fetch)(image)).rejects.toMatchObject({ retryAfterSeconds: 7 } satisfies Partial<DashScopeRateLimitError>)
    const error = await createVisionRecognizer(endpoint, refused.fetch)(image).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DashScopeRequestError)
    expect((error as DashScopeRequestError).isPermanent).toBe(true)
  })
})

describe("createTranscriber", () => {
  const chunk = { filePath: "/tmp/chunk-00000.wav", bytes: new Uint8Array([1, 2]), durationMs: 5000 }

  test("maps verbose_json segments to milliseconds", async () => {
    const { fetch, calls } = fakeFetch([json({ text: "Hello there. General.", segments: [{ start: 0, end: 1.5, text: " Hello there." }, { start: 1.5, end: 2.25, text: " General." }] })])

    const result = await createTranscriber({ ...endpoint, model: "whisper-1" }, fetch)(chunk)

    expect(result.segments).toEqual([
      { id: "segment-1", start_ms: 0, end_ms: 1500, text: "Hello there.", words: [] },
      { id: "segment-2", start_ms: 1500, end_ms: 2250, text: "General.", words: [] },
    ])
    expect(calls[0]?.url).toBe("https://vision.example/v1/audio/transcriptions")
    expect((calls[0]?.body as FormData).get("response_format")).toBe("verbose_json")
  })

  test("asks again for plain JSON when the model refuses verbose_json, and returns text without segments", async () => {
    const { fetch, calls } = fakeFetch([
      json({ error: { message: "response_format 'verbose_json' is not compatible with this model" } }, 400),
      json({ text: "Only text." }),
    ])

    const result = await createTranscriber(endpoint, fetch)(chunk)

    expect(result).toEqual({ text: "Only text.", segments: [] })
    expect((calls[1]?.body as FormData).get("response_format")).toBe("json")
  })
})

describe("usage file", () => {
  // The engine records these rows in the provider call ledger and settles the reservation it made before the command
  // started (`adapters/parsers.ts`); without them a self-hosted or hosted deployment would not see this spend.
  async function withUsageFile(run: (env: Record<string, string>) => Promise<void>) {
    const directory = await mkdtemp(join(tmpdir(), "mirabase-openai-usage-"))
    try {
      const path = join(directory, "usage.jsonl")
      await run({ [PROVIDER_USAGE_FILE_ENV]: path })
      return await readRecognitionUsage(path)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  test("OCR writes one row per request: units and tokens when accepted, unbilled when refused", async () => {
    const image = { filePath: "/tmp/a.png", bytes: new Uint8Array([1]), width: 1, height: 1, unit: "pages" as const }
    const rows = await withUsageFile(async (env) => {
      const accepted = fakeFetch([json({ choices: [{ message: { content: "Text" } }], usage: { prompt_tokens: 900, completion_tokens: 12, total_tokens: 912 } })])
      await createVisionRecognizer(endpoint, accepted.fetch, env)(image)
      const refused = fakeFetch([json({ error: { code: "invalid_api_key" } }, 401)])
      await createVisionRecognizer(endpoint, refused.fetch, env)(image).catch(() => undefined)
    })

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ stage: "ocr", provider: "openai_compatible", model: "vision-model", unit: "pages", units: 1, inputTokens: 900, outputTokens: 12, outcome: "ok" })
    expect(rows[0]?.latencyMs).toBeGreaterThanOrEqual(0)
    expect(rows[1]).toMatchObject({ stage: "ocr", outcome: "error", unbilled: true })
    expect(rows[1]?.units).toBeUndefined()
  })

  test("transcription records the provider's seconds, otherwise the chunk's duration, for each attempt", async () => {
    const chunk = { filePath: "/tmp/chunk-00000.wav", bytes: new Uint8Array([1, 2]), durationMs: 5000 }
    const rows = await withUsageFile(async (env) => {
      const billed = fakeFetch([json({ text: "Hi.", usage: { type: "duration", seconds: 4 } })])
      await createTranscriber(endpoint, billed.fetch, env)(chunk)
      const retried = fakeFetch([json({ error: { message: "verbose_json not supported" } }, 400), json({ text: "Only text." })])
      await createTranscriber(endpoint, retried.fetch, env)(chunk)
    })

    expect(rows.map((row) => [row.outcome, row.unit, row.units, row.unbilled])).toEqual([
      ["ok", "seconds", 4, undefined],
      ["error", undefined, undefined, true],
      ["ok", "seconds", 5, undefined],
    ])
  })

  test("writes nothing without a usage file", async () => {
    const { fetch } = fakeFetch([json({ choices: [{ message: { content: "Text" } }] })])
    await expect(createVisionRecognizer(endpoint, fetch, {})({ filePath: "/tmp/a.png", bytes: new Uint8Array([1]), width: 1, height: 1 })).resolves.toMatchObject({ text: "Text" })
  })
})

describe("segmentsOf", () => {
  test("drops empty and unusable segments and never lets one start before the previous ended", () => {
    expect(segmentsOf([
      { start: 0, end: 2, text: "one" },
      { start: 1.5, end: 3, text: "two" },
      { start: 3, end: 3, text: "zero length" },
      { start: 4, end: 5, text: "  " },
      { start: "x", end: 6, text: "bad start" },
    ])).toEqual([
      { id: "segment-1", start_ms: 0, end_ms: 2000, text: "one", words: [] },
      { id: "segment-2", start_ms: 2000, end_ms: 3000, text: "two", words: [] },
    ])
  })
})
