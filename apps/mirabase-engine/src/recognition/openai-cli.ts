/**
 * Recognition command for OpenAI-compatible providers: text in images and scanned PDF pages through a vision chat
 * model, speech through `/audio/transcriptions`. It follows the host command contract of `adapters/parsers.ts`, so a
 * deployment needs no command of its own:
 *
 *   MIRABASE_OCR_CMD="node /app/dist/recognition/openai-cli.js ocr {input}"
 *   MIRABASE_WHISPER_CMD="node /app/dist/recognition/openai-cli.js asr {input}"
 *
 * Endpoints. OCR uses `MIRABASE_OCR_BASE_URL`, `MIRABASE_OCR_MODEL` and `MIRABASE_OCR_API_KEY`; each falls back to its
 * `LLM_*` counterpart, so an answer model that reads images needs nothing more. Transcription uses
 * `MIRABASE_ASR_BASE_URL` and `MIRABASE_ASR_API_KEY` (same fallback) and `MIRABASE_ASR_MODEL` (`whisper-1` by
 * default). Both speak the OpenAI wire format only, whatever `LLM_PROTOCOL` says: give an Anthropic or Gemini
 * deployment the provider's OpenAI-compatible base URL here.
 *
 * Output. A vision model returns text without positions, so OCR prints the text-only envelope (`ocrText`): the text is
 * searchable and citations point at the file, not at a region of the image. Transcription prints segments with
 * timestamps when the endpoint returns them (`verbose_json`), otherwise one segment per three-minute chunk.
 *
 * Exit codes are those of `dashscope-cli`: 75 for a rate limit, 65 for a request the provider refuses for good.
 */

import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { parseOpenAiUsage } from "../adapters/provider-usage.js"
import { elapsedMs, unbilledMark, type ProviderCallUnit } from "../observability/provider-calls.js"
import { splitAudioChunks } from "./audio-chunks.js"
import {
  DashScopeRateLimitError,
  DashScopeRequestError,
  formatOcrOutput,
  ocrText,
  RECOGNITION_PERMANENT_FAILURE_EXIT_CODE,
  RECOGNITION_RATE_LIMITED_EXIT_CODE,
  type AsrResult,
  type AsrSegment,
  type OcrRecognition,
} from "./dashscope.js"
import {
  chunkCacheDir,
  mergeRenderedPages,
  recognizeImageFile,
  recognizeRenderedPage,
  runTool,
  transcribeChunks,
  type ChunkTranscriber,
  type ImageRecognizer,
  type RenderedPageResult,
} from "./dashscope-media.js"
import { appendRecognitionUsage } from "./usage-file.js"

type EnvMap = Readonly<Record<string, string | undefined>>
type FetchImpl = (input: string | URL, init?: RequestInit) => Promise<Response>

export type RecognitionEndpoint = { readonly baseUrl: string; readonly model: string; readonly apiKey: string }

const OCR_TIMEOUT_MS = 120_000
const ASR_TIMEOUT_MS = 600_000
const DEFAULT_ASR_MODEL = "whisper-1"
/** What the model answers for an image without text; the command then prints nothing (no recallable content). */
const NO_TEXT = "NO_TEXT"
const OCR_PROMPT =
  "Transcribe all text in this image exactly as written, in reading order. Keep the original language and line breaks; "
  + "write tables row by row. Output only the transcribed text, with no comments and no code fence. "
  + `If the image contains no text, output exactly ${NO_TEXT}.`

function setting(env: EnvMap, name: string, fallback: string): string | undefined {
  const own = env[name]?.trim()
  if (own !== undefined && own !== "") return own
  const shared = env[fallback]?.trim()
  return shared === undefined || shared === "" ? undefined : shared
}

/** Spelled out, not built from the slot, so the environment reference (`scripts/quality/env-reference.mjs`) finds them. */
const ENDPOINT_VARIABLES = {
  OCR: { baseUrl: "MIRABASE_OCR_BASE_URL", apiKey: "MIRABASE_OCR_API_KEY" },
  ASR: { baseUrl: "MIRABASE_ASR_BASE_URL", apiKey: "MIRABASE_ASR_API_KEY" },
} as const

/** Trailing slashes off, by a loop: an end-anchored regex for it is a quadratic chain to the ReDoS gate. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url[end - 1] === "/") end -= 1
  return url.slice(0, end)
}

/** Reads `MIRABASE_<slot>_*` with the `LLM_*` fallback; throws naming the variables when the endpoint is incomplete. */
export function recognitionEndpoint(env: EnvMap, slot: "OCR" | "ASR"): RecognitionEndpoint {
  const variables = ENDPOINT_VARIABLES[slot]
  const baseUrl = setting(env, variables.baseUrl, "LLM_BASE_URL")
  const model = slot === "ASR"
    ? env["MIRABASE_ASR_MODEL"]?.trim() || DEFAULT_ASR_MODEL
    : setting(env, "MIRABASE_OCR_MODEL", "LLM_MODEL")
  if (baseUrl === undefined || model === undefined) {
    throw new Error(`MIRABASE_${slot}_BASE_URL and MIRABASE_${slot}_MODEL (or LLM_BASE_URL and LLM_MODEL) are required`)
  }
  const apiKey = setting(env, variables.apiKey, "LLM_API_KEY") ?? ""
  if (apiKey !== "" && apiKey !== "local" && sendsInClear(baseUrl)) {
    throw new Error(`the ${slot} base URL is plain http to a host outside this machine and its private network: the API key would travel unencrypted. Use https`)
  }
  return { baseUrl: withoutTrailingSlashes(baseUrl), model, apiKey }
}

const LOCAL_NAME = /^(localhost|host\.docker\.internal|[^.]+|.+\.(localhost|internal|local|lan|home\.arpa))$/u
const PRIVATE_IPV4 = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u

/**
 * Whether a key sent to this base URL would cross a public network unencrypted. Plain http is normal for a model
 * server on this machine, in the same Compose network or on the local network (Ollama, vLLM), and nowhere else.
 */
function sendsInClear(baseUrl: string): boolean {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return false
  }
  if (url.protocol !== "http:") return false
  const host = url.hostname
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host)) return !PRIVATE_IPV4.test(host)
  if (host.startsWith("[")) return !/^\[(::1|f[cd][0-9a-f]{2}:|fe80:)/iu.test(host)
  return !LOCAL_NAME.test(host)
}

function retryAfterSeconds(headers: Headers): number | undefined {
  const seconds = Number(headers.get("retry-after")?.trim() ?? "")
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
}

/**
 * How one request is reported to the usage file (`recognition/usage-file.ts`), which the engine records in the provider
 * call ledger and settles against the reservation made before the command started (`adapters/parsers.ts`). Without a
 * usage file in the environment nothing is written.
 */
type UsageReport = {
  readonly env: EnvMap
  readonly stage: "ocr" | "asr"
  readonly model: string
  readonly unit: ProviderCallUnit
  /** Billing units of this request (one image or page; audio seconds), when no figure comes back from the provider. */
  readonly units: number | undefined
}

/** Audio seconds from an OpenAI transcription response (`usage.seconds` for duration-billed models). */
function secondsOf(body: unknown): number | undefined {
  const usage = typeof body === "object" && body !== null ? (body as { usage?: { seconds?: unknown } }).usage : undefined
  const seconds = usage?.seconds
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

/**
 * One row per HTTP request, like `dashscope.ts`: an accepted request records its units and any tokens the provider
 * returned; a refused one, or one that was never sent, is marked unbilled.
 */
function reportUsage(usage: UsageReport | undefined, started: number, result: { readonly status?: number; readonly body?: unknown; readonly error?: unknown }): void {
  if (usage === undefined) return
  const accepted = result.status !== undefined && result.status >= 200 && result.status < 300
  const tokens = accepted ? parseOpenAiUsage(result.body) : undefined
  const units = (usage.unit === "seconds" ? secondsOf(result.body) : undefined) ?? usage.units
  appendRecognitionUsage(usage.env, {
    stage: usage.stage,
    provider: "openai_compatible",
    model: usage.model.slice(0, 128),
    inputTokens: tokens?.inputTokens,
    outputTokens: tokens?.outputTokens,
    totalTokens: tokens?.totalTokens,
    ...(accepted && units !== undefined ? { units, unit: usage.unit } : {}),
    estimated: false,
    outcome: accepted ? "ok" : "error",
    latencyMs: elapsedMs(started),
    ...unbilledMark({ charged: accepted, status: result.status, error: result.error }),
  })
}

/** One POST. Only the provider's error code and a bounded message leave this function, never the request. */
async function post(
  url: string, endpoint: RecognitionEndpoint, init: RequestInit, timeoutMs: number, fetchImpl: FetchImpl, usage?: UsageReport,
): Promise<unknown> {
  const started = performance.now()
  let response: Response
  try {
    response = await fetchImpl(url, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${endpoint.apiKey === "" ? "local" : endpoint.apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    reportUsage(usage, started, { error })
    throw error
  }
  if (response.ok) {
    let result: unknown
    try {
      result = await response.json() as unknown
    } catch (error) {
      // Accepted, so possibly billed, even though the body cannot be read.
      reportUsage(usage, started, { status: response.status })
      throw error
    }
    reportUsage(usage, started, { status: response.status, body: result })
    return result
  }
  reportUsage(usage, started, { status: response.status })
  const body = await response.json().catch(() => ({})) as { error?: { code?: unknown; message?: unknown } | string }
  const error = typeof body.error === "object" ? body.error : undefined
  const code = typeof error?.code === "string" ? error.code.slice(0, 64) : undefined
  const message = (typeof error?.message === "string" ? error.message : typeof body.error === "string" ? body.error : undefined)?.slice(0, 200)
  if (response.status === 429) throw new DashScopeRateLimitError(retryAfterSeconds(response.headers), code, message)
  throw new DashScopeRequestError(response.status, code, message)
}

function mimeOf(path: string): string {
  return extname(path).toLowerCase() === ".jpg" ? "image/jpeg" : "image/png"
}

/**
 * An `ImageRecognizer` (`dashscope-media.ts`) that asks a vision chat model for the text of the image. With `env`, each
 * request is reported to the usage file.
 */
export function createVisionRecognizer(endpoint: RecognitionEndpoint, fetchImpl: FetchImpl = fetch, env?: EnvMap): ImageRecognizer {
  return async ({ filePath, bytes, unit }) => {
    const body = await post(`${endpoint.baseUrl}/chat/completions`, endpoint, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: endpoint.model,
        messages: [{
          role: "user",
          content: [
            { type: "text", text: OCR_PROMPT },
            { type: "image_url", image_url: { url: `data:${mimeOf(filePath)};base64,${Buffer.from(bytes).toString("base64")}` } },
          ],
        }],
      }),
    }, OCR_TIMEOUT_MS, fetchImpl, env === undefined ? undefined : { env, stage: "ocr", model: endpoint.model, unit: unit ?? "images", units: 1 }) as { choices?: { message?: { content?: unknown } }[] }
    const content = body.choices?.[0]?.message?.content
    if (typeof content !== "string") throw new Error("the vision model returned no text content")
    const text = content.trim()
    return ocrText(text === NO_TEXT ? "" : text)
  }
}

type VerboseSegment = { readonly start?: unknown; readonly end?: unknown; readonly text?: unknown }

/**
 * Maps `verbose_json` segments (seconds) to the chunk's timeline in milliseconds: monotonic, not overlapping, each
 * longer than zero. Segments without text or with unusable times are dropped; the caller falls back to the plain text.
 */
export function segmentsOf(raw: readonly VerboseSegment[]): AsrSegment[] {
  const segments: AsrSegment[] = []
  let previousEnd = 0
  for (const item of raw) {
    const text = typeof item.text === "string" ? item.text.trim() : ""
    if (text === "" || typeof item.start !== "number" || typeof item.end !== "number") continue
    const start = Math.max(previousEnd, Math.round(item.start * 1000))
    const end = Math.round(item.end * 1000)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    segments.push({ id: `segment-${segments.length + 1}`, start_ms: start, end_ms: end, text, words: [] })
    previousEnd = end
  }
  return segments
}

/**
 * A `ChunkTranscriber` (`dashscope-media.ts`) for `POST {base}/audio/transcriptions`. With `env`, each request is
 * reported to the usage file (audio seconds: the provider's figure, otherwise the chunk's duration).
 */
export function createTranscriber(endpoint: RecognitionEndpoint, fetchImpl: FetchImpl = fetch, env?: EnvMap): ChunkTranscriber {
  const request = async (bytes: Uint8Array, format: "verbose_json" | "json", durationMs: number | undefined): Promise<{ text?: unknown; segments?: unknown }> => {
    const form = new FormData()
    form.set("model", endpoint.model)
    form.set("response_format", format)
    form.set("file", new Blob([Buffer.from(bytes)], { type: "audio/wav" }), "audio.wav")
    const usage: UsageReport | undefined = env === undefined ? undefined : {
      env, stage: "asr", model: endpoint.model, unit: "seconds", units: durationMs === undefined ? undefined : durationMs / 1000,
    }
    return await post(`${endpoint.baseUrl}/audio/transcriptions`, endpoint, { body: form }, ASR_TIMEOUT_MS, fetchImpl, usage) as { text?: unknown; segments?: unknown }
  }
  return async ({ bytes, durationMs }): Promise<AsrResult> => {
    let body: { text?: unknown; segments?: unknown }
    try {
      body = await request(bytes, "verbose_json", durationMs)
    } catch (error) {
      // Models without timestamps (the gpt-4o transcription family) refuse `verbose_json` with 400.
      if (!(error instanceof DashScopeRequestError) || error.status !== 400) throw error
      body = await request(bytes, "json", durationMs)
    }
    const text = typeof body.text === "string" ? body.text.trim() : ""
    return { text, segments: Array.isArray(body.segments) ? segmentsOf(body.segments as VerboseSegment[]) : [] }
  }
}

function positivePage(env: EnvMap, name: string): number | undefined {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`)
  return value
}

/** Renders the pages of a PDF slice (`OCR_PAGE_FROM`, `OCR_PAGE_TO`) and recognizes them one by one. */
async function recognizePdf(filePath: string, env: EnvMap, recognize: ImageRecognizer): Promise<OcrRecognition> {
  const from = positivePage(env, "OCR_PAGE_FROM")
  const to = positivePage(env, "OCR_PAGE_TO")
  const directory = await mkdtemp(join(tmpdir(), "mirabase-openai-pdf-"))
  try {
    await runTool("pdftoppm", [
      ...(from === undefined ? [] : ["-f", String(from)]),
      ...(to === undefined ? [] : ["-l", String(to)]),
      "-r", "144", "-png", filePath, join(directory, "page"),
    ])
    const names = (await readdir(directory))
      .filter((name) => name.endsWith(".png"))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
    if (names.length === 0) throw new Error("PDF rendering produced no pages")
    const pages: RenderedPageResult[] = []
    for (const name of names) {
      const page = Number(/-(\d+)\.png$/u.exec(name)?.[1])
      if (!Number.isInteger(page)) throw new Error("PDF renderer returned an invalid page name")
      pages.push({ page, result: await recognizeRenderedPage(join(directory, name), { recognize }) })
    }
    return mergeRenderedPages(pages)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function ocr(filePath: string, env: EnvMap, fetchImpl: FetchImpl = fetch): Promise<string> {
  const recognize = createVisionRecognizer(recognitionEndpoint(env, "OCR"), fetchImpl, env)
  const result = extname(filePath).toLowerCase() === ".pdf"
    ? await recognizePdf(filePath, env, recognize)
    : await recognizeImageFile(filePath, { recognize })
  // Nothing on stdout is the contract for "no text"; an envelope around an empty string would be stored as text.
  if ("protocol" in result && result.text === "") return ""
  return formatOcrOutput(result, env["MIRABASE_OUTPUT_FORMAT"])
}

export async function asr(filePath: string, env: EnvMap, fetchImpl: FetchImpl = fetch): Promise<string> {
  const endpoint = recognitionEndpoint(env, "ASR")
  const directory = await mkdtemp(join(tmpdir(), "mirabase-openai-asr-"))
  try {
    // A video without an audio track is a fact about the content: success with empty output.
    const audio = await runTool("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "default=noprint_wrappers=1:nokey=1", filePath])
    if (audio.trim() === "") return ""
    const chunks = await splitAudioChunks(filePath, directory)
    const durations = new Map(chunks.map((chunk) => [chunk.path, chunk.durationMs]))
    const result = await transcribeChunks(chunks.map((chunk) => chunk.path), {
      transcribe: createTranscriber(endpoint, fetchImpl, env),
      model: `${endpoint.baseUrl}#${endpoint.model}`,
      cacheDir: chunkCacheDir(env),
      durationMs: async (path) => {
        const duration = durations.get(path)
        if (duration === undefined) throw new Error("Audio chunk duration is missing")
        return duration
      },
    })
    if (result.segments.length === 0) return ""
    return JSON.stringify(result.failedChunks.length === 0
      ? { segments: result.segments }
      : { protocol: "mirabase.asr-partial.v1", asr: { segments: result.segments }, failed_chunks: result.failedChunks })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const [mode, filePath, ...extra] = process.argv.slice(2)
  if ((mode !== "ocr" && mode !== "asr") || filePath === undefined || extra.length !== 0) {
    throw new Error("usage: openai-cli <ocr|asr> <input-file>")
  }
  const output = mode === "ocr" ? await ocr(filePath, process.env) : await asr(filePath, process.env)
  if (output !== "") process.stdout.write(`${output}\n`)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    if (error instanceof DashScopeRateLimitError) {
      const retryAfter = error.retryAfterSeconds === undefined ? "" : ` retry_after_seconds=${Math.ceil(error.retryAfterSeconds)}`
      process.stderr.write(`Mirabase recognition rate limited: ${error.message.replace(/^DashScope request/u, "provider request")}${retryAfter}\n`)
      process.exitCode = RECOGNITION_RATE_LIMITED_EXIT_CODE
      return
    }
    // The shared error classes name DashScope in their message; this command talks to any OpenAI-compatible provider.
    const message = error instanceof Error ? error.message.replace(/^DashScope request/u, "provider request") : "recognition failed"
    process.stderr.write(`Mirabase recognition failed: ${message}\n`)
    process.exitCode = error instanceof DashScopeRequestError && error.isPermanent ? RECOGNITION_PERMANENT_FAILURE_EXIT_CODE : 1
  })
}
