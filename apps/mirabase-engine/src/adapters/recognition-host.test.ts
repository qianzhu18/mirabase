import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test, vi } from "vitest"

import { PermanentProcessingError, ProviderRateLimitError } from "../processing-contracts.js"
import { captureLogs } from "../observability/logger.js"
import { RECOGNITION_PERMANENT_FAILURE_EXIT_CODE, RECOGNITION_RATE_LIMITED_EXIT_CODE } from "../recognition/dashscope.js"
import { createParserAdaptersFromEnv, measureMediaDurationMs, probeMediaDurationMs, scaledAudioTimeoutMs, transcriptionReservationSeconds } from "./parsers.js"
import { skipWithoutMediaTools } from "../testing/optional-test-tools.js"

// Host recognition commands: upstream rate limiting returns to the job layer as a rate limit, provider concurrency is
// bounded, and the timeout for long audio scales with its duration.

const IMAGE = { filename: "shot.png", mime: "image/png", bytes: new TextEncoder().encode("图中的文字") }
const AUDIO = { filename: "talk.m4a", mime: "audio/mp4", bytes: new TextEncoder().encode("audio") }

let scratch: string | undefined

afterEach(() => {
  vi.unstubAllGlobals()
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

function visionUnavailable(): void {
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("fetch failed"))))
}

test("an OCR command reporting upstream rate limiting (exit code 75) yields ProviderRateLimitError with the suggested wait in seconds", async () => {
  visionUnavailable()
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_OCR_CMD: `: '{input}'; echo 'Mirabase recognition rate limited: retry_after_seconds=120' >&2; exit ${RECOGNITION_RATE_LIMITED_EXIT_CODE}`,
  })
  const error = await parsers.parseImage(IMAGE).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ProviderRateLimitError)
  expect((error as ProviderRateLimitError).retryAfterSeconds).toBe(120)
})

test("a rate-limited slice of a scanned PDF returns the whole document to the job to wait for quota instead of publishing with missing pages", async () => {
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_OCR_CMD: `: '{input}'; echo 'rate limited' >&2; exit ${RECOGNITION_RATE_LIMITED_EXIT_CODE}`,
  })
  // A scan without a text layer: unpdf reads the page count but no text.
  const error = await parsers
    .parsePdf({ filename: "scan.pdf", mime: "application/pdf", bytes: Buffer.from(minimalBlankPdf(), "latin1") })
    .then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ProviderRateLimitError)
})

test("an ASR command reporting upstream rate limiting yields ProviderRateLimitError", async () => {
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_WHISPER_CMD: `: '{input}'; echo 'rate limited' >&2; exit ${RECOGNITION_RATE_LIMITED_EXIT_CODE}`,
  })
  await expect(parsers.parseAudio(AUDIO)).rejects.toBeInstanceOf(ProviderRateLimitError)
})

test("recognition commands are bounded: with MIRABASE_RECOGNITION_CONCURRENCY=1 two calls do not overlap", async () => {
  visionUnavailable()
  scratch = mkdtempSync(join(tmpdir(), "mirabase-recognition-lock-"))
  const lock = join(scratch, "held")
  // Failing to take the lock directory means another call is still inside: exit code 9.
  const command = `mkdir '${lock}' || exit 9; sleep 0.3; rmdir '${lock}'; cat '{input}'`
  const limited = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: command, MIRABASE_RECOGNITION_CONCURRENCY: "1" })
  const results = await Promise.all([limited.parseImage(IMAGE), limited.parseImage(IMAGE)])
  expect(results.map((result) => result.content)).toEqual(["图中的文字", "图中的文字"])

  const unlimited = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: command, MIRABASE_RECOGNITION_CONCURRENCY: "2" })
  const racing = await Promise.allSettled([unlimited.parseImage(IMAGE), unlimited.parseImage(IMAGE)])
  expect(racing.some((result) => result.status === "rejected")).toBe(true)
})

test("the timeout for long audio scales with its duration", () => {
  const tenMinutes = 600_000
  expect(scaledAudioTimeoutMs(undefined)).toBe(tenMinutes)
  expect(scaledAudioTimeoutMs(60_000)).toBe(tenMinutes)
  const twoHours = 2 * 60 * 60 * 1000
  expect(scaledAudioTimeoutMs(twoHours)).toBeGreaterThanOrEqual(twoHours)
  // Bounded: a bogus huge duration must not let a job hold its lease for a day.
  expect(scaledAudioTimeoutMs(1000 * 60 * 60 * 1000)).toBeLessThanOrEqual(6 * 60 * 60 * 1000)
})

test("duration is measured with ffprobe on the input written to disk", async (ctx) => {
  skipWithoutMediaTools(ctx)
  scratch = mkdtempSync(join(tmpdir(), "mirabase-duration-"))
  const path = join(scratch, "tone.wav")
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", path])
  const duration = await probeMediaDurationMs(path)
  expect(duration).toBeGreaterThan(1_900)
  expect(duration).toBeLessThan(2_100)
  expect(await probeMediaDurationMs(join(scratch, "missing.wav"))).toBeUndefined()
  // The measured duration (from packet timestamps) matches the declared one; an unreadable file gives undefined.
  const measured = await measureMediaDurationMs(path)
  expect(measured).toBeGreaterThan(1_900)
  expect(measured).toBeLessThan(2_100)
  expect(await measureMediaDurationMs(join(scratch, "missing.wav"))).toBeUndefined()
})

test("the transcription reservation takes the larger of the declared and the measured duration", () => {
  const sixHours = 6 * 3600 * 1000
  expect(transcriptionReservationSeconds({ declaredMs: 60_000, measuredMs: sixHours, bytes: 21_000_000 })).toBe(6 * 3600)
  expect(transcriptionReservationSeconds({ declaredMs: undefined, measuredMs: sixHours, bytes: 1 })).toBe(6 * 3600)
  expect(transcriptionReservationSeconds({ declaredMs: sixHours, measuredMs: undefined, bytes: 1 })).toBe(6 * 3600)
  // Neither is available: derived from the byte count (16 kbit/s).
  expect(transcriptionReservationSeconds({ bytes: 20_000 })).toBe(10)
  expect(transcriptionReservationSeconds({ declaredMs: 0, measuredMs: Number.NaN, bytes: 0 })).toBe(1)
})

/** A minimal one-page PDF without any text object. */
function minimalBlankPdf(): string {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ]
  let body = "%PDF-1.4\n"
  const offsets: number[] = []
  objects.forEach((object, index) => {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return body
}

// Exit code 65 is distinct from a general command failure: a definite client error will not succeed on retry.
test.each(["asr", "ocr"] as const)("%s: the permanent recognition exit code maps to PermanentProcessingError", async (capability) => {
  const command = `: '{input}'; echo 'DashScope request failed (400 InvalidParameter: Unsupported audio format)' >&2; exit ${RECOGNITION_PERMANENT_FAILURE_EXIT_CODE}`
  const parsers = createParserAdaptersFromEnv(capability === "asr"
    ? { MIRABASE_WHISPER_CMD: command }
    : { MIRABASE_OCR_CMD: command })
  const caught = await (capability === "asr" ? parsers.parseAudio(AUDIO) : parsers.parseImage(IMAGE))
    .then(() => undefined, (error: unknown) => error)
  expect(caught).toBeInstanceOf(PermanentProcessingError)
  expect((caught as Error).message).toContain("400 InvalidParameter")
})

test("partial ASR: the successful text and the missing time ranges reach the document meta through the host command", async () => {
  const partial = {
    protocol: "mirabase.asr-partial.v1",
    asr: { segments: [
      { id: "s1", start_ms: 0, end_ms: 1000, text: "第一段", words: [] },
      { id: "s2", start_ms: 2000, end_ms: 3000, text: "第三段", words: [] },
    ] },
    failed_chunks: [{ start_ms: 1000, end_ms: 2000 }],
  }
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_WHISPER_CMD: `: '{input}'; printf '%s' '${JSON.stringify(partial)}'`,
  })
  const parsed = await parsers.parseAudio(AUDIO)
  expect(parsed.content).toBe("第一段\n第三段")
  expect(parsed.meta).toMatchObject({
    downgrades: ["asr_chunk_failed"], asr_partial: true,
    asr_failed_chunks: [{ start_ms: 1000, end_ms: 2000 }],
    audio_segments: { segments: [
      { start_ms: 0, end_ms: 1000 }, { start_ms: 2000, end_ms: 3000 },
    ] },
  })
})

test("a partial ASR envelope with an invalid timeline is rejected, not stored as JSON text", async () => {
  const partial = { protocol: "mirabase.asr-partial.v1", asr: { segments: [] }, failed_chunks: [{ start_ms: 1000, end_ms: 2000 }] }
  const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: `: '{input}'; printf '%s' '${JSON.stringify(partial)}'` })
  await expect(parsers.parseAudio(AUDIO)).rejects.toThrow("ASR partial transcript's timeline violates the contract")
})

test("empty stdout for a single very short recording still means no transcribable speech", async () => {
  const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: `: '{input}'` })
  expect(await parsers.parseAudio(AUDIO)).toMatchObject({ content: "", noRecallableContent: expect.stringContaining("no transcribable speech") })
})

test("successful sync fallback emits safe filetrans diagnostics in worker logs", async () => {
  const event = {
    event: "asr.filetrans_fallback", reason_code: "other", sub_reason: "subtask_failed",
    provider_code: "InvalidFile.DownloadFailed", transcript: "private transcript", url: "https://signed.example.test/?secret=key",
  }
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_WHISPER_CMD: `: '{input}'; printf '%s\\n' '${JSON.stringify(event)}' >> "$MIRABASE_PROVIDER_USAGE_FILE"; printf '%s' 'Retained sync transcript'`,
  })
  const captured = captureLogs()
  try {
    expect(await parsers.parseAudio(AUDIO)).toMatchObject({ content: "Retained sync transcript" })
    expect(captured.lines().filter(line => line["event"] === "asr.filetrans_fallback")).toEqual([
      expect.objectContaining({ reason_code: "other", sub_reason: "subtask_failed", provider_code: "InvalidFile.DownloadFailed" }),
    ])
    expect(captured.text()).not.toContain("private transcript")
    expect(captured.text()).not.toContain("signed.example.test")
    expect(captured.text()).not.toContain("Retained sync transcript")
  } finally { captured.restore() }
})
