import { asrHintsFromEnv } from "./asr-hints.js"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { extname, join } from "node:path"
import { tmpdir } from "node:os"

import {
  DashScopeRateLimitError,
  DashScopeRequestError,
  formatOcrOutput,
  RECOGNITION_RATE_LIMITED_EXIT_CODE,
  RECOGNITION_PERMANENT_FAILURE_EXIT_CODE,
  type OcrRecognition,
} from "./dashscope.js"
import {
  chunkCacheDir,
  mergeRenderedPages,
  recognizeImageFile,
  recognizeRenderedPage,
  runTool,
  transcribeChunks,
  type RenderedPageResult,
} from "./dashscope-media.js"
import { splitAudioChunks } from "./audio-chunks.js"
import { MEDIA_INPUT_RESTRICTIONS } from "./ffmpeg-input.js"
import { tryDiarizedTranscription } from "./asr-diarization.js"
import type { Diarization } from "./diarization-contract.js"

function positivePage(name: string): number | undefined {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === "") return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
  return value
}

async function recognizePdf(filePath: string): Promise<OcrRecognition> {
  const from = positivePage("OCR_PAGE_FROM")
  const to = positivePage("OCR_PAGE_TO")
  if (from !== undefined && to !== undefined && to < from) throw new Error("OCR page range is invalid")
  const directory = await mkdtemp(join(tmpdir(), "mirabase-dashscope-pdf-"))
  try {
    const prefix = join(directory, "page")
    const rangeArgs = [
      ...(from === undefined ? [] : ["-f", String(from)]),
      ...(to === undefined ? [] : ["-l", String(to)]),
    ]
    await runTool("pdftoppm", [...rangeArgs, "-r", "144", "-png", filePath, prefix])
    const names = (await readdir(directory))
      .filter((name) => name.endsWith(".png"))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    if (names.length === 0) throw new Error("PDF rendering produced no pages")
    const pages: RenderedPageResult[] = []
    for (const name of names) {
      const pagePath = join(directory, name)
      const match = /-(\d+)\.png$/u.exec(name)
      if (match?.[1] === undefined) throw new Error("PDF renderer returned an invalid page name")
      pages.push({ page: Number(match[1]), result: await recognizeRenderedPage(pagePath) })
    }
    return mergeRenderedPages(pages)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function ocr(filePath: string): Promise<void> {
  const result = extname(filePath).toLowerCase() === ".pdf"
    ? await recognizePdf(filePath)
    : await recognizeImageFile(filePath)
  process.stdout.write(`${formatOcrOutput(result, process.env["MIRABASE_OUTPUT_FORMAT"])}\n`)
}

async function hasAudioStream(filePath: string): Promise<boolean> {
  const raw = await runTool("ffprobe", [
    "-v", "error",
    ...MEDIA_INPUT_RESTRICTIONS,
    "-select_streams", "a:0",
    "-show_entries", "stream=index",
    "-of", "default=noprint_wrappers=1:nokey=1",
    filePath,
  ])
  return raw.trim() !== ""
}

async function asr(filePath: string): Promise<void> {
  const hints = asrHintsFromEnv(process.env)
  const hintOptions = hints === undefined ? {} : { asr_hints: hints }
  const directory = await mkdtemp(join(tmpdir(), "mirabase-dashscope-asr-"))
  try {
    // ffmpeg `-map 0:a:0` exits non-zero on a video with no audio track. That is a fact about the content, not a
    // retryable failure; success with empty stdout is the existing contract for no transcribable speech.
    if (!await hasAudioStream(filePath)) return
    // The host sends TERM to the whole process group on cancellation/lease loss.
    // Only intercept while the async attempt needs abortable polling and S3 cleanup;
    // the existing sync path retains its default process-group termination behavior.
    const cancellation = new AbortController()
    const cancel = (): void => cancellation.abort(new DOMException("Recognition cancelled", "AbortError"))
    process.once("SIGTERM", cancel)
    process.once("SIGINT", cancel)
    let diarization: Diarization
    try {
      const attempt = await tryDiarizedTranscription(filePath, directory, { signal: cancellation.signal, ...hintOptions })
      diarization = attempt.diarization
      cancellation.signal.throwIfAborted()
      const diarized = attempt.result
      if (diarized !== undefined) {
        if (diarized.segments.length > 0) process.stdout.write(`${JSON.stringify({ segments: diarized.segments, diarization })}\n`)
        return
      }
    } finally {
      process.removeListener("SIGTERM", cancel)
      process.removeListener("SIGINT", cancel)
    }
    const chunks = await splitAudioChunks(filePath, directory)
    const durations = new Map(chunks.map((chunk) => [chunk.path, chunk.durationMs]))
    // Chunks are transcribed one by one. Each request retries in place (`jsonRequest` in dashscope.ts) and finished
    // chunks are cached on disk, so a job retry resumes where it stopped.
    const result = await transcribeChunks(
      chunks.map((chunk) => chunk.path),
      { ...hintOptions, durationMs: async (path) => {
        const duration = durations.get(path)
        if (duration === undefined) throw new Error("Audio chunk duration is missing")
        return duration
      }, cacheDir: chunkCacheDir() },
    )
    if (result.segments.length === 0) return
    const output = result.failedChunks.length === 0
      ? { segments: result.segments, diarization }
      : { protocol: "mirabase.asr-partial.v1", asr: { segments: result.segments, diarization }, failed_chunks: result.failedChunks }
    process.stdout.write(`${JSON.stringify(output)}\n`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const [mode, filePath, ...extra] = process.argv.slice(2)
  if ((mode !== "ocr" && mode !== "asr") || filePath === undefined || extra.length !== 0) {
    throw new Error("usage: dashscope-cli <ocr|asr> <input-file>")
  }
  if (mode === "ocr") await ocr(filePath)
  else await asr(filePath)
}

main().catch((error: unknown) => {
  // Sustained upstream rate limiting is reported with exit code 75 (EX_TEMPFAIL): the engine hands it to the job
  // layer's rate-limit path instead of consuming attempts as an ordinary failure.
  if (error instanceof DashScopeRateLimitError) {
    const retryAfter = error.retryAfterSeconds === undefined ? "" : ` retry_after_seconds=${Math.ceil(error.retryAfterSeconds)}`
    process.stderr.write(`Mirabase recognition rate limited: ${error.message}${retryAfter}\n`)
    process.exitCode = RECOGNITION_RATE_LIMITED_EXIT_CODE
    return
  }
  const message = error instanceof Error ? error.message : "recognition failed"
  process.stderr.write(`Mirabase recognition failed: ${message}\n`)
  process.exitCode = error instanceof DashScopeRequestError && error.isPermanent
    ? RECOGNITION_PERMANENT_FAILURE_EXIT_CODE
    : 1
})
