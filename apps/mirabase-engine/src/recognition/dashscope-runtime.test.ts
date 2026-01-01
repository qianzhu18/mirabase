import { describe, expect, test, vi } from "vitest"

import {
  DEFAULT_ASR_MODEL,
  DEFAULT_OCR_MODEL,
  DashScopeRateLimitError,
  formatOcrOutput,
  recognizeImage,
  recognizeImageSpatial,
  resolveNativeBaseUrl,
  transcribeAudio,
} from "./dashscope.js"

const KEY_ENV = { DASHSCOPE_API_KEY: "runtime-test-key" }

describe("DashScope production recognition adapter", () => {
  test("fails closed when a model override changes either approved model", async () => {
    await expect(recognizeImage({
      filePath: "scan.png",
      bytes: Buffer.from("png"),
      env: { ...KEY_ENV, MIRABASE_DASHSCOPE_OCR_MODEL: "latest" },
    })).rejects.toThrow(`MIRABASE_DASHSCOPE_OCR_MODEL must remain pinned to ${DEFAULT_OCR_MODEL}`)
    await expect(transcribeAudio({
      filePath: "speech.wav",
      bytes: Buffer.from("wav"),
      env: { ...KEY_ENV, MIRABASE_DASHSCOPE_ASR_MODEL: "latest" },
    })).rejects.toThrow(`MIRABASE_DASHSCOPE_ASR_MODEL must remain pinned to ${DEFAULT_ASR_MODEL}`)
  })

  test("derives the native endpoint from the Singapore compatible workspace endpoint", () => {
    expect(resolveNativeBaseUrl({
      DASHSCOPE_COMPAT_BASE_URL: "https://workspace-2.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    })).toBe("https://workspace-2.ap-southeast-1.maas.aliyuncs.com/api/v1")
  })

  test("maps the documented non-streaming ASR response including word timestamps", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      output: {
        text: "Hello Mirabase.",
        sentence: {
          begin_time: 120,
          end_time: 920,
          text: "Hello Mirabase.",
          words: [
            { begin_time: 120, end_time: 400, text: "Hello", punctuation: "" },
            { begin_time: 400, end_time: 920, text: " Mirabase", punctuation: "." },
          ],
        },
      },
    })))
    await expect(transcribeAudio({
      filePath: "speech.wav",
      bytes: Buffer.from("wav"),
      env: KEY_ENV,
      fetchImpl,
    })).resolves.toEqual({
      text: "Hello Mirabase.",
      segments: [{
        id: "segment-1",
        start_ms: 120,
        end_ms: 920,
        text: "Hello Mirabase.",
        words: [
          { start_ms: 120, end_ms: 400, text: "Hello" },
          { start_ms: 400, end_ms: 920, text: "Mirabase." },
        ],
      }],
    })
  })

  test("maps an explicit empty ASR transcript to an empty result instead of a retryable provider failure", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ output: { text: "", sentence: [] } })))

    await expect(transcribeAudio({
      filePath: "silence.wav",
      bytes: Buffer.from("wav"),
      env: KEY_ENV,
      fetchImpl,
    })).resolves.toEqual({ text: "", segments: [] })
  })

  test("maps native high-precision OCR coordinates into normalized line regions", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as {
        model: string
        input: { messages: Array<{ content: Array<{ enable_rotate: boolean }> }> }
        parameters: { ocr_options: { task: string } }
      }
      expect(request.model).toBe(DEFAULT_OCR_MODEL)
      expect(request.input.messages[0]?.content[0]?.enable_rotate).toBe(false)
      expect(request.parameters.ocr_options.task).toBe("advanced_recognition")
      expect(new Headers(init?.headers).get("x-dashscope-sse")).toBe("disable")
      return new Response(JSON.stringify({
        output: {
          choices: [{
            message: {
              content: [{
                ocr_result: {
                  words_info: [
                    { text: "Mirabase", location: [100, 20, 500, 20, 500, 70, 100, 70], rotate_rect: [300, 45, 400, 50, 0] },
                    { text: "知识库", location: [600, 80, 700, 80, 700, 120, 600, 120], rotate_rect: [650, 100, 100, 40, -90] },
                  ],
                },
              }],
            },
          }],
        },
      }))
    })

    const result = await recognizeImageSpatial({
      filePath: "scan.png",
      bytes: Buffer.from("png"),
      width: 1000,
      height: 200,
      env: KEY_ENV,
      fetchImpl,
    })
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("/api/v1/services/aigc/multimodal-generation/generation")
    expect(result).toEqual({
      lines: [
        { text: "Mirabase", order: 0, rotation_degrees: 0, box: { x: 0.1, y: 0.1, width: 0.4, height: 0.25 } },
        { text: "知识库", order: 1, rotation_degrees: 0, box: { x: 0.6, y: 0.4, width: 0.1, height: 0.2 } },
      ],
    })
    expect(JSON.parse(formatOcrOutput(result, "json"))).toEqual(result)
    expect(formatOcrOutput(result, undefined)).toBe("Mirabase\n知识库")
  })

  test("derives orientation from the location polygon when rotate_rect flips for the same horizontal line", async () => {
    let attempt = 0
    const fetchImpl = vi.fn(async () => {
      const providerAngle = attempt++ === 0 ? 0 : 90
      return new Response(JSON.stringify({
        output: {
          choices: [{ message: { content: [{ ocr_result: { words_info: [
            {
              text: "Mirabase",
              location: [301, 39, 853, 38, 853, 105, 301, 105],
              rotate_rect: [577, 72, 552, 67, providerAngle],
            },
          ] } }] } }],
        },
      }))
    })

    const run = () => recognizeImageSpatial({
      filePath: "scan.png",
      bytes: Buffer.from("png"),
      width: 1100,
      height: 260,
      env: KEY_ENV,
      fetchImpl,
    })
    await expect(run()).resolves.toMatchObject({ lines: [{ rotation_degrees: 0 }] })
    await expect(run()).resolves.toMatchObject({ lines: [{ rotation_degrees: 0 }] })
  })

  test.each([
    ["quarter turn", [20, 20, 20, 80, 10, 80, 10, 20], 90],
    ["half turn", [80, 80, 20, 80, 20, 70, 80, 70], 180],
    ["three-quarter turn", [80, 80, 80, 20, 90, 20, 90, 80], 270],
    ["small cardinal jitter", [10, 10, 110, 13, 110, 23, 10, 20], 0],
    ["genuine diagonal", [10, 10, 60, 60, 50, 70, 0, 20], 45],
  ] as const)("maps %s from the ordered location vertices", async (_name, location, expected) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      output: {
        choices: [{ message: { content: [{ ocr_result: { words_info: [
          { text: "Mirabase", location, rotate_rect: [50, 50, 50, 10, 0] },
        ] } }] } }],
      },
    })))
    await expect(recognizeImageSpatial({
      filePath: "scan.png",
      bytes: Buffer.from("png"),
      width: 120,
      height: 100,
      env: KEY_ENV,
      fetchImpl,
    })).resolves.toMatchObject({ lines: [{ rotation_degrees: expected }] })
  })

  test("keeps the text without regions when the location reading edge has zero length", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      output: {
        choices: [{ message: { content: [{ ocr_result: { words_info: [
          {
            text: "invalid",
            location: [10, 10, 10, 10, 20, 20, 5, 20],
            rotate_rect: [10, 10, 10, 10, 0],
          },
        ] } }] } }],
      },
    })))
    await expect(recognizeImageSpatial({
      filePath: "scan.png",
      bytes: Buffer.from("png"),
      width: 100,
      height: 100,
      env: KEY_ENV,
      fetchImpl,
    })).resolves.toEqual({ protocol: "mirabase.ocr-text.v1", text: "invalid", reason: "missing_or_invalid_coordinates" })
  })

  test("keeps the text without regions when coordinates fall outside the original image", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      output: {
        choices: [{ message: { content: [{ ocr_result: { words_info: [
          { text: "outside", location: [0, 0, 101, 0, 101, 20, 0, 20], rotate_rect: [50, 10, 101, 20, 0] },
        ] } }] } }],
      },
    })))
    await expect(recognizeImageSpatial({
      filePath: "scan.png",
      bytes: Buffer.from("png"),
      width: 100,
      height: 100,
      env: KEY_ENV,
      fetchImpl,
    })).resolves.toEqual({ protocol: "mirabase.ocr-text.v1", text: "outside", reason: "missing_or_invalid_coordinates" })
  })
})

// Complete text with missing or invalid coordinates is downgraded to text only: all text is kept in order and no
// regions are fabricated. Missing or malformed responses, auth, rate-limit and network errors, and explicit truncation
// still fail.
describe("DashScope OCR text-only downgrade", () => {
  const spatialWord = { text: "前文", location: [0, 0, 50, 0, 50, 20, 0, 20] }
  const nativeOcr = (ocrResult: unknown, finishReason?: unknown) => recognizeImageSpatial({
    filePath: "scan.png",
    bytes: Buffer.from("png"),
    width: 100,
    height: 100,
    env: { ...KEY_ENV, MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0" },
    fetchImpl: async () => new Response(JSON.stringify({ output: { choices: [{
      ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
      message: { content: [{ text: "untrusted layout JSON", ocr_result: ocrResult }] },
    }] } })),
  })

  test.each([
    ["missing", undefined],
    ["null", null],
    ["empty", []],
    ["short", [0, 0]],
    ["non-numeric", [0, 0, "50", 0, 50, 20, 0, 20]],
    ["outside the image", [0, 0, 150, 0, 150, 20, 0, 20]],
  ])("%s geometry keeps every word in order and fabricates no region", async (_name, location) => {
    const result = await nativeOcr({ words_info: [
      spatialWord,
      { text: "中😀", location, rotate_rect: [5, 5, 10, 10, 0] },
      { ...spatialWord, text: "末文" },
    ] }, "stop")
    expect(result).toEqual({ protocol: "mirabase.ocr-text.v1", text: "前文\n中😀\n末文", reason: "missing_or_invalid_coordinates" })
    expect(JSON.parse(formatOcrOutput(result, "json"))).toEqual(result)
    expect(formatOcrOutput(result, undefined)).toBe("前文\n中😀\n末文")
  })

  test("a missing finish_reason stays compatible with the positional result", async () => {
    await expect(nativeOcr({ words_info: [spatialWord] })).resolves.toEqual({
      lines: [{ text: "前文", order: 0, rotation_degrees: 0, box: { x: 0, y: 0, width: 0.5, height: 0.2 } }],
    })
  })

  test.each([
    ["no ocr_result", undefined],
    ["null ocr_result", null],
    ["ocr_result without words_info", {}],
    ["null words_info", { words_info: null }],
    ["object words_info", { words_info: {} }],
    ["a non-object word", { words_info: [spatialWord, "前文"] }],
    ["a non-string word text", { words_info: [{ text: "缺坐标" }, { text: 123 }] }],
    ["an empty word text", { words_info: [{ text: "" }] }],
  ])("malformed recognition data never becomes a text success: %s", async (_name, payload) => {
    await expect(nativeOcr(payload, "stop")).rejects.toThrow(/DashScope OCR/)
  })

  test.each(["content_filter", "error", null])("an incomplete image (%j) keeps only recognized text, without coordinates", async (reason) => {
    const downgrade = reason === "content_filter" ? "content_filter" : "incomplete_result"
    await expect(nativeOcr({ words_info: [{ text: "partial" }] }, reason)).resolves.toEqual({ protocol: "mirabase.ocr-text.v1", text: "partial", reason: downgrade })
    await expect(nativeOcr({ words_info: [spatialWord] }, reason)).resolves.toEqual({ protocol: "mirabase.ocr-text.v1", text: "前文", reason: downgrade })
  })

  test("only explicit content filtering can return an empty incomplete image", async () => {
    await expect(nativeOcr({ words_info: [] }, "content_filter")).resolves.toEqual({
      protocol: "mirabase.ocr-text.v1", text: "", reason: "content_filter",
    })
  })

  test.each(["error", null, "length"])("empty incomplete OCR (%j) is a failure even when positional data is absent", async (reason) => {
    for (const payload of [undefined, {}, { words_info: [] }]) {
      await expect(nativeOcr(payload, reason)).rejects.toThrow(/DashScope OCR/)
    }
  })

  test("an explicit empty words array remains an honest empty result", async () => {
    const result = await nativeOcr({ words_info: [] }, "stop")
    expect(result).toEqual({ lines: [] })
    expect(formatOcrOutput(result, undefined)).toBe("")
  })

  test.each([401, 403, 429, 500])("HTTP %i remains an error, never a coordinate downgrade", async (status) => {
    await expect(recognizeImageSpatial({
      filePath: "scan.png", bytes: Buffer.from("png"), width: 100, height: 100,
      env: { ...KEY_ENV, MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0" },
      fetchImpl: async () => new Response("provider error", { status }),
    })).rejects.toThrow(status === 429 ? "rate limited" : `(${status})`)
  })

  test("network failures and corrupt bodies remain errors", async () => {
    const options = { filePath: "scan.png", bytes: Buffer.from("png"), width: 100, height: 100, env: { ...KEY_ENV, MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0" } }
    await expect(recognizeImageSpatial({ ...options, fetchImpl: async () => { throw new TypeError("fetch failed") } }))
      .rejects.toThrow("network")
    await expect(recognizeImageSpatial({ ...options, fetchImpl: async () => new Response("{not json") }))
      .rejects.toThrow("malformed JSON")
    await expect(recognizeImageSpatial({ ...options, fetchImpl: async () => new Response(JSON.stringify({ output: {} })) }))
      .rejects.toThrow("no choices")
  })
})

// A page with dense text: the request with coordinates is truncated at max output (finish_reason=length). For a PDF,
// only a complete (stop) text-only retry counts; an image may return partial text explicitly marked incomplete.
describe("DashScope OCR dense-page text fallback", () => {
  const spatialTruncated = { output: { choices: [{
    finish_reason: "length",
    message: { content: [{ ocr_result: { words_info: [{ text: "前半", location: [0, 0, 50, 0, 50, 20, 0, 20] }] } }] },
  }] } }
  const plain = (text: string, finishReason: string) =>
    ({ choices: [{ finish_reason: finishReason, message: { content: text } }] })
  const dense = (fallback: unknown, unit: "images" | "pages" = "pages") => {
    const urls: string[] = []
    const result = recognizeImageSpatial({
      filePath: "page-3.png",
      bytes: Buffer.from("png"),
      width: 100,
      height: 100,
      unit,
      env: { ...KEY_ENV, MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0" },
      fetchImpl: async (input: string | URL) => {
        urls.push(String(input))
        if (String(input).includes("/chat/completions")) {
          if (fallback instanceof Error) throw fallback
          if (fallback instanceof Response) return fallback.clone()
        }
        return new Response(JSON.stringify(String(input).includes("/chat/completions") ? fallback : spatialTruncated))
      },
    })
    return { result, urls }
  }

  test("a length-truncated positional page is re-read as complete plain text", async () => {
    const { result, urls } = dense(plain("前半\n后半", "stop"))
    await expect(result).resolves.toEqual({ protocol: "mirabase.ocr-text.v1", text: "前半\n后半", reason: "missing_or_invalid_coordinates" })
    expect(urls).toHaveLength(2)
    expect(urls[1]).toContain("/chat/completions")
  })

  test("an image whose text fallback is also truncated keeps that partial text", async () => {
    await expect(dense(plain("前半及更多文字", "length"), "images").result).resolves.toEqual({
      protocol: "mirabase.ocr-text.v1", text: "前半及更多文字", reason: "incomplete_result",
    })
  })

  test("a fallback that is truncated too still fails instead of keeping partial text", async () => {
    await expect(dense(plain("前半", "length")).result).rejects.toThrow(/DashScope OCR .*incomplete/)
  })

  test.each([
    ["network", new Error("fetch failed")],
    ["HTTP 400", new Response("invalid request", { status: 400 })],
    ["HTTP 429", new Response("limited", { status: 429 })],
    ["HTTP 503", new Response("unavailable", { status: 503 })],
    ["bad JSON", new Response("not JSON")],
    ["empty stop", plain("", "stop")],
    ["missing content", { choices: [{ finish_reason: "length", message: {} }] }],
  ])("failed supplementary OCR (%s) propagates for images and PDF", async (_label, fallback) => {
    await expect(dense(fallback, "images").result).rejects.toThrow()
    await expect(dense(fallback, "pages").result).rejects.toThrow()
  })

  test.each(["length", "content_filter"])("a successful but empty incomplete fallback (%s) keeps initial text only", async (reason) => {
    await expect(dense(plain("", reason), "images").result).resolves.toEqual({
      protocol: "mirabase.ocr-text.v1", text: "前半", reason: "incomplete_result",
    })
    await expect(dense(plain("", reason), "pages").result).rejects.toThrow(/incomplete/)
  })

  test("supplementary OCR preserves the rate-limit error type", async () => {
    await expect(dense(new Response("limited", { status: 429 }), "images").result)
      .rejects.toBeInstanceOf(DashScopeRateLimitError)
  })
})

