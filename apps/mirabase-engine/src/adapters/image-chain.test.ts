import { afterEach, expect, test, vi } from "vitest"

import { JobNotConfiguredError } from "../jobs/types.js"
import { PermanentProcessingError } from "../processing-contracts.js"
import { classifyFile, createParserAdaptersFromEnv } from "./parsers.js"

// The host recognition command keeps the meaning of its success, empty-text, failure and unconfigured states; a retired
// configuration must not trigger network requests.

const SCREENSHOT = {
  filename: "screenshot.png",
  mime: "image/png",
  bytes: new TextEncoder().encode("图中的文字"),
}

function visionAnswers(content: string): ReturnType<typeof vi.fn> {
  const mock = vi.fn(() => Promise.resolve(Response.json({ message: { content } })))
  vi.stubGlobal("fetch", mock)
  return mock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("text recognized at the first stage is ingested directly without asking a vision model", async () => {
  const vision = visionAnswers("不该被用到的描述")
  const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: "cat '{input}'" })

  const parsed = await parsers.parseImage(SCREENSHOT)

  expect(parsed.content).toBe("图中的文字")
  expect(parsed.meta?.["extractor"]).toBe("native-ocr")
  expect(parsed.noRecallableContent).toBeUndefined()
  expect(vision).not.toHaveBeenCalled()
})

test("empty recognition without a model is no recallable content, not a failure", async () => {
  visionAnswers("不该请求")
  const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: "true '{input}'" })

  const parsed = await parsers.parseImage(SCREENSHOT)

  expect(parsed.content).toBe("")
  expect(parsed.meta?.["outcome"]).toBe("no_recallable_content")
  expect(parsed.noRecallableContent).toContain("native text recognition found no text in the image")
  expect(parsed.noRecallableContent).toContain("vision model unavailable")
})

test("an old model configuration cannot turn empty OCR text into a model description and sends no image", async () => {
  const upstream = visionAnswers("一只趴在窗台上的猫")
  const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: "true '{input}'" })

  const parsed = await parsers.parseImage(SCREENSHOT)

  expect(parsed.noRecallableContent).toBeDefined()
  expect(upstream).not.toHaveBeenCalled()
})

test("a non-zero exit of the recognition command with no other source is a retryable failure, with exit code and stderr in the error", async () => {
  // A command that failed this time does not mean the image has no text, so the result must stay retryable instead of
  // becoming no recallable content.
  visionAnswers("不该请求")
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_OCR_CMD: "cat '{input}' >/dev/null; echo 图片损坏 >&2; exit 3",
  })

  const error = await parsers.parseImage(SCREENSHOT).then(() => undefined, (caught: unknown) => caught)

  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(PermanentProcessingError)
  expect((error as Error).message).toContain("exit code 3")
  expect((error as Error).message).toContain("图片损坏")
})

test("a missing recognition command still reports a retryable failure", async () => {
  const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: "mirabase-no-such-ocr-cmd '{input}'" })
  await expect(parsers.parseImage(SCREENSHOT)).rejects.toThrow("image text recognition failed")
})

test.each([
  {},
  { MIRABASE_OLLAMA_URL: "http://vision.internal:11434", MIRABASE_VISION_MODEL: "retired-model" },
])("without OCR an old vision configuration has no effect: returns unconfigured and sends no image %j", async (env) => {
  const upstream = visionAnswers("不应接受的描述")
  const error = await createParserAdaptersFromEnv(env).parseImage(SCREENSHOT)
    .then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(JobNotConfiguredError)
  expect((error as JobNotConfiguredError).slot).toBe("ocr")
  expect(upstream).not.toHaveBeenCalled()
})

test("the uploaded file name never reaches the shell: the temporary name takes only an allowlisted extension", async () => {
  visionAnswers("不该请求")
  const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: "basename '{input}'" })

  const parsed = await parsers.parseImage({
    filename: "a'; echo 注入 #.png",
    mime: "image/png",
    bytes: new TextEncoder().encode("x"),
  })

  expect(parsed.content).toBe("input.png")
})

test("SVG is text, not a bitmap, and skips the recognition chain", () => {
  expect(classifyFile("chart.svg", "image/svg+xml")).toBe("text")
  expect(classifyFile("chart.svg", "")).toBe("text")
  expect(classifyFile("photo.png", "image/png")).toBe("image")
})
