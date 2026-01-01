import { describe, expect, test, vi } from "vitest"

import {
  assertSingaporeEndpoint,
  DashScopeRateLimitError,
  DashScopeRequestError,
  DEFAULT_ASR_MODEL,
  DEFAULT_OCR_MODEL,
  recognizeImage,
  isAsrSilenceError,
  resolveCompatBaseUrl,
  resolveNativeBaseUrl,
  transcribeAudio,
} from "./dashscope.js"

const KEY_ENV = { DASHSCOPE_API_KEY: "test-key" }
/** In-place retries do not wait: the tests pin counts and semantics, not seconds. */
const FAST_RETRY_ENV = { ...KEY_ENV, MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0" }

describe("DashScope recognition runtime", () => {
  test("pins the approved OCR and ASR models", () => {
    expect(DEFAULT_OCR_MODEL).toBe("qwen-vl-ocr-2025-11-20")
    expect(DEFAULT_ASR_MODEL).toBe("qwen-audio-3.0-asr-flash")
  })

  test("only permits the Singapore international or workspace endpoint", () => {
    expect(resolveCompatBaseUrl({})).toBe("https://dashscope-intl.aliyuncs.com/compatible-mode/v1")
    expect(resolveNativeBaseUrl({ DASHSCOPE_WORKSPACE_ID: "workspace-1" })).toBe(
      "https://workspace-1.ap-southeast-1.maas.aliyuncs.com/api/v1",
    )
    expect(() => assertSingaporeEndpoint("https://dashscope.aliyuncs.com/api/v1")).toThrow(/Singapore/)
    expect(() => assertSingaporeEndpoint("http://dashscope-intl.aliyuncs.com/api/v1")).toThrow(/HTTPS/)
  })

  test("OCR sends the pinned model and returns recognized text", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { model: string }
      expect(request.model).toBe(DEFAULT_OCR_MODEL)
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return new Response(JSON.stringify({ choices: [{ message: { content: "Mirabase 发票" } }] }))
    })

    await expect(recognizeImage({ filePath: "invoice.png", bytes: Buffer.from("png"), env: KEY_ENV, fetchImpl }))
      .resolves.toBe("Mirabase 发票")
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("dashscope-intl.aliyuncs.com")
  })

  test("ASR preserves sentence timestamps in the structured result", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { model: string }
      expect(request.model).toBe(DEFAULT_ASR_MODEL)
      return new Response(JSON.stringify({
        output: {
          text: "今天讨论 Mirabase",
          transcripts: [{ sentences: [{ begin_time: 120, end_time: 1480, text: "今天讨论 Mirabase" }] }],
        },
      }))
    })

    const result = await transcribeAudio({ filePath: "speech.wav", bytes: Buffer.from("wav"), env: KEY_ENV, fetchImpl })
    expect(result).toEqual({
      text: "今天讨论 Mirabase",
      segments: [{ id: "segment-1", start_ms: 120, end_ms: 1480, text: "今天讨论 Mirabase", words: [] }],
    })
  })

  test("ASR text without sentence timestamps comes back with an empty timeline instead of failing", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ output: { text: "只有文字没有时间戳" } })))
    await expect(transcribeAudio({ filePath: "speech.wav", bytes: Buffer.from("wav"), env: KEY_ENV, fetchImpl }))
      .resolves.toEqual({ text: "只有文字没有时间戳", segments: [] })
  })

  test("provider failures are bounded and do not expose the API key", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ message: "upstream rejected test-key" }), { status: 429 }))
    const error = await transcribeAudio({ filePath: "speech.wav", bytes: Buffer.from("wav"), env: FAST_RETRY_ENV, fetchImpl })
      .then(() => undefined, (caught: unknown) => caught)
    // A sustained 429 is reported as a rate limit (the CLI exits with 75), not as an ordinary failure.
    expect(error).toBeInstanceOf(DashScopeRateLimitError)
    expect((error as Error).message).toBe("DashScope request rate limited (429) upstream rejected [redacted]")
    expect((error as Error).message).not.toContain("test-key")
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    await expect(transcribeAudio({ filePath: "speech.wav", bytes: Buffer.from("wav"), env: {}, fetchImpl }))
      .rejects.toThrow("DASHSCOPE_API_KEY")
  })

  test("a transient 5xx is retried in place, so one hiccup does not fail a whole recording chunk", async () => {
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      return calls === 1
        ? new Response("busy", { status: 503 })
        : new Response(JSON.stringify({ choices: [{ message: { content: "第二次成功" } }] }))
    })
    await expect(recognizeImage({ filePath: "scan.png", bytes: Buffer.from("png"), env: FAST_RETRY_ENV, fetchImpl }))
      .resolves.toBe("第二次成功")
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  test("a client error is not retried and carries its status", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad", { status: 400 }))
    await expect(recognizeImage({ filePath: "scan.png", bytes: Buffer.from("png"), env: FAST_RETRY_ENV, fetchImpl }))
      .rejects.toThrow("DashScope request failed (400)")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test("the upstream Retry-After travels with the rate-limit error", async () => {
    const fetchImpl = vi.fn(async () => new Response("slow down", { status: 429, headers: { "retry-after": "0" } }))
    const error = await recognizeImage({ filePath: "scan.png", bytes: Buffer.from("png"), env: FAST_RETRY_ENV, fetchImpl })
      .then(() => undefined, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(DashScopeRateLimitError)
    expect((error as DashScopeRateLimitError).retryAfterSeconds).toBe(0)
  })

  test.each([
    { code: "InvalidParameter", message: "The audio is empty. Cause: The input audio is too short, resulting in insufficient sampling points" },
    { error: { code: "InvalidParameter", message: "No speech detected." } },
  ])("retains native and compatible provider diagnostics in a typed permanent error", async (body) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status: 400 }))
    const error = await transcribeAudio({ filePath: "speech.wav", bytes: Buffer.from("wav"), env: FAST_RETRY_ENV, fetchImpl })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DashScopeRequestError)
    expect(error).toMatchObject({ status: 400, code: "InvalidParameter", isPermanent: true })
    expect((error as Error).message).toContain("(400) InvalidParameter:")
    expect((error as DashScopeRequestError).providerMessage).toBe("error" in body ? body.error.message : body.message)
    expect(isAsrSilenceError(error)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test.each([400, 401, 403, 404, 409, 413, 415, 422])("HTTP %i is permanent", (status) => {
    expect(new DashScopeRequestError(status).isPermanent).toBe(true)
  })

  test.each([408, 425, 429, 500, 502, 503, 504])("HTTP %i remains retryable", (status) => {
    expect(new DashScopeRequestError(status).isPermanent).toBe(false)
  })

  test.each([400, 413, 415, 422])("HTTP %i rejects only the chunk input", (status) => {
    expect(new DashScopeRequestError(status).isInputRejection).toBe(true)
  })

  test.each([401, 403, 404, 408, 409, 410, 418, 425, 429, 500, 503])("HTTP %i must not become a chunk gap", (status) => {
    expect(new DashScopeRequestError(status).isInputRejection).toBe(false)
  })

  test.each([
    new DashScopeRequestError(400, "InvalidParameter", "The audio format is invalid"),
    new DashScopeRequestError(400, "InvalidParameter", "The sampling rate is too short"),
    new DashScopeRequestError(400, "InvalidParameter", "Unsupported audio codec; no speech detected."),
    new DashScopeRequestError(401, "NoSpeech", "The audio is empty"),
    new DashScopeRequestError(500, "InvalidParameter", "The audio is empty"),
    new Error("The audio is empty"),
  ])("does not mistake a format/auth/server/untyped failure for silence", (error) => {
    expect(isAsrSilenceError(error)).toBe(false)
  })

  test.each(["AudioTooShort", "EmptyAudio", "InvalidParameter.AudioEmpty", "NoSpeechDetected"])("recognizes explicit no-speech code %s", (code) => {
    expect(isAsrSilenceError(new DashScopeRequestError(400, code))).toBe(true)
  })

  test("diagnostics remove API keys, authorization, request bodies and audio echoes", async () => {
    const audio = Buffer.from("private recording contents")
    const encoded = audio.toString("base64")
    const fetchImpl = vi.fn(async (_input: string | URL, init?: RequestInit) => new Response(JSON.stringify({
      code: "InvalidParameter",
      message: `Rejected test-key Bearer second-token sk-other-secret data:audio/wav;base64,${encoded} ${encoded} request=${String(init?.body)}`,
      api_key: "test-key",
      request: JSON.parse(String(init?.body)),
    }), { status: 400 }))
    const error = await transcribeAudio({ filePath: "speech.wav", bytes: audio, env: FAST_RETRY_ENV, fetchImpl })
      .catch((caught: unknown) => caught)
    const diagnostic = JSON.stringify({ ...(error as DashScopeRequestError), message: (error as Error).message })
    for (const secret of ["test-key", "second-token", "sk-other-secret", encoded, "private recording contents", "input_audio", "sample_rate"]) {
      expect(diagnostic).not.toContain(secret)
    }
    expect((error as Error).message).toContain("(400) InvalidParameter")
    expect((error as Error).message).toContain("[redacted")
  })

  test("caps the error stream and cancels it instead of reading an unbounded response", async () => {
    let pulls = 0
    let cancelled = false
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new TextEncoder().encode("x".repeat(1024)))
      },
      cancel() { cancelled = true },
    }), { status: 400 }))
    await expect(transcribeAudio({ filePath: "speech.wav", bytes: Buffer.from("wav"), env: FAST_RETRY_ENV, fetchImpl }))
      .rejects.toThrow("DashScope request failed (400)")
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThanOrEqual(17)
  })

  test("caps diagnostic fields and tolerates broken response streams", async () => {
    const error = await transcribeAudio({
      filePath: "speech.wav", bytes: Buffer.from("wav"), env: FAST_RETRY_ENV,
      fetchImpl: async () => new Response(JSON.stringify({ code: "c".repeat(300), message: "message ".repeat(200) }), { status: 400 }),
    }).catch((caught: unknown) => caught)
    expect((error as DashScopeRequestError).code?.length).toBeLessThanOrEqual(128)
    expect((error as DashScopeRequestError).providerMessage?.length).toBe(512)
    await expect(transcribeAudio({
      filePath: "speech.wav", bytes: Buffer.from("wav"), env: FAST_RETRY_ENV,
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.error(new Error("upstream read failed")) },
      }), { status: 400 }),
    })).rejects.toThrow("DashScope request failed (400)")
  })
})
