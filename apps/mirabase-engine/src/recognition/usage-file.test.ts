import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { DEFAULT_ASR_MODEL, DEFAULT_OCR_MODEL, recognizeImageSpatial, transcribeAudio } from "./dashscope.js"
import { appendRecognitionFallback, appendRecognitionUsage, PROVIDER_USAGE_FILE_ENV, readRecognitionFallbackEvents, readRecognitionFallbacks, readRecognitionUsage } from "./usage-file.js"
import { DiarizationError } from "./diarization-contract.js"

// The recognition command is a separate subprocess: each request, in-place retries included, appends a line to a file
// the engine provides, and the engine reads it back into the usage ledger.

let dir: string
let usageFile: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mirabase-usage-file-"))
  usageFile = join(dir, "calls.jsonl")
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const ENV = () => ({
  DASHSCOPE_API_KEY: "k",
  MIRABASE_DASHSCOPE_RETRY_BASE_MS: "0",
  [PROVIDER_USAGE_FILE_ENV]: usageFile,
})

test("fallback diagnostics reach the worker channel without changing the public reason or billing", async () => {
  const error = new DiarizationError("other", "safe message", false, "subtask_failed", "InvalidFile.DownloadFailed")
  appendRecognitionFallback(ENV(), error.reason, error.diagnostic)
  appendRecognitionFallback(ENV(), "timeout", { sub_reason: "audio_upload" })
  appendRecognitionFallback(ENV(), "other") // Earlier child versions are still readable.
  expect(await readRecognitionFallbackEvents(usageFile)).toEqual([
    { reason_code: "other", sub_reason: "subtask_failed", provider_code: "InvalidFile.DownloadFailed" },
    { reason_code: "timeout", sub_reason: "audio_upload" },
    { reason_code: "other" },
  ])
  expect(await readRecognitionFallbacks(usageFile)).toEqual(["other", "timeout", "other"])
  expect(await readRecognitionUsage(usageFile)).toEqual([])
})

test.each(["https://signed.example.test/?secret=key", "private transcript", "InvalidFile\nsecret", "A".repeat(97), { message: "secret" }])("provider codes outside machine-code syntax are discarded: %j", async (code) => {
  const error = new DiarizationError("other", "safe message", false, "subtask_failed", code)
  expect(error.diagnostic).toEqual({ sub_reason: "subtask_failed" })
  appendRecognitionFallback(ENV(), "other", error.diagnostic)
  expect(await readRecognitionFallbackEvents(usageFile)).toEqual([{ reason_code: "other", sub_reason: "subtask_failed" }])
})

test("worker reads only allowlisted diagnostic fields from the child channel", async () => {
  writeFileSync(usageFile, [
    { event: "asr.filetrans_fallback", reason_code: "other", sub_reason: "audio_presign", url: "https://secret", transcript: "private text" },
    { event: "asr.filetrans_fallback", reason_code: "other", sub_reason: "private text" },
    { event: "asr.filetrans_fallback", reason_code: "other", sub_reason: "subtask_failed", provider_code: "https://secret" },
    { event: "asr.filetrans_fallback", reason_code: "private text", sub_reason: "audio_upload" },
  ].map(value => JSON.stringify(value)).join("\n"))
  expect(await readRecognitionFallbackEvents(usageFile)).toEqual([
    { reason_code: "other", sub_reason: "audio_presign" }, { reason_code: "other" }, { reason_code: "other" },
  ])
})

test("OCR with positions: each in-place retry reports a row; the successful one carries native usage and per-page billing", async () => {
  const fetchImpl = vi.fn()
    .mockResolvedValueOnce(new Response("busy", { status: 503 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      output: { choices: [{ message: { content: [{ ocr_result: { words_info: [] } }] } }] },
      usage: { input_tokens: 1200, output_tokens: 30, image_tokens: 1180 },
    })))

  await recognizeImageSpatial({ filePath: "p.png", bytes: Buffer.from("png"), width: 10, height: 10, unit: "pages", env: ENV(), fetchImpl })

  // A 503 is a refusal by the provider: not billed, marked `unbilled`, and the reservation is not settled by estimate.
  expect(await readRecognitionUsage(usageFile)).toEqual([
    { stage: "ocr", provider: "dashscope", model: DEFAULT_OCR_MODEL, inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, estimated: false, outcome: "error", latencyMs: expect.any(Number), unbilled: true },
    { stage: "ocr", provider: "dashscope", model: DEFAULT_OCR_MODEL, inputTokens: 1200, outputTokens: 30, totalTokens: undefined, unit: "pages", units: 1, estimated: false, outcome: "ok", latencyMs: expect.any(Number) },
  ])
})

test("ASR: seconds come from usage.seconds in the response, or from the measured chunk duration when absent", async () => {
  const fetchImpl = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ output: { text: "" }, usage: { seconds: 179.2, output_tokens: 3 } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ output: { text: "" } })))

  await transcribeAudio({ filePath: "a.wav", bytes: Buffer.from("wav"), durationMs: 180_000, env: ENV(), fetchImpl })
  await transcribeAudio({ filePath: "b.wav", bytes: Buffer.from("wav"), durationMs: 42_500, env: ENV(), fetchImpl })

  const calls = await readRecognitionUsage(usageFile)
  expect(calls.map((call) => [call.stage, call.model, call.units, call.unit, call.outputTokens])).toEqual([
    ["asr", DEFAULT_ASR_MODEL, 179.2, "seconds", 3],
    ["asr", DEFAULT_ASR_MODEL, 42.5, "seconds", undefined],
  ])
})

test("writes nothing without a usage file; malformed lines and out-of-range values are skipped", async () => {
  appendRecognitionUsage({}, { stage: "ocr", provider: "dashscope", model: "m", estimated: false, outcome: "ok" })
  expect(await readRecognitionUsage(usageFile)).toEqual([])

  writeFileSync(usageFile, [
    "garbage",
    JSON.stringify({ stage: "hack", provider: "dashscope", model: "m", estimated: false, outcome: "ok" }),
    JSON.stringify({ stage: "ocr", provider: "dashscope", model: "m", inputTokens: -3, units: -1, unit: "images", estimated: false, outcome: "ok", latencyMs: -5 }),
    JSON.stringify({ stage: "asr", provider: "dashscope", model: "m", estimated: false, outcome: "ok", latencyMs: 812 }),
    "",
  ].join("\n"))
  expect(await readRecognitionUsage(usageFile)).toEqual([
    { stage: "ocr", provider: "dashscope", model: "m", inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, estimated: false, outcome: "ok" },
    // The latency reported by the subprocess is carried into the ledger as is (migration 0119); a negative value counts
    // as absent.
    { stage: "asr", provider: "dashscope", model: "m", inputTokens: undefined, outputTokens: undefined, totalTokens: undefined, estimated: false, outcome: "ok", latencyMs: 812 },
  ])
  expect(await readRecognitionUsage(join(dir, "missing.jsonl"))).toEqual([])
})

test("a connection failure with no response is not marked `unbilled`: the provider may have received it, so the reservation settles by estimate", async () => {
  const fetchImpl = vi.fn()
    .mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      output: { choices: [{ message: { content: [{ ocr_result: { words_info: [] } }] } }] },
      usage: { input_tokens: 1200, output_tokens: 30, image_tokens: 1180 },
    })))
  await recognizeImageSpatial({ filePath: "p.png", bytes: Buffer.from("png"), width: 10, height: 10, unit: "pages", env: ENV(), fetchImpl })
  const [failed] = await readRecognitionUsage(usageFile)
  expect(failed?.outcome).toBe("error")
  expect(failed?.unbilled).toBeUndefined()
})
