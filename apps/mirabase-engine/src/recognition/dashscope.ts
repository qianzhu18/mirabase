import { extname } from "node:path"

import type { OcrLine } from "@mirabase/document-parsing"

import { elapsedMs, unbilledMark, type ProviderCallUnit } from "../observability/provider-calls.js"
import { parseDashscopeNativeUsage, parseOpenAiUsage, type TokenUsage } from "../adapters/provider-usage.js"
import { appendRecognitionUsage } from "./usage-file.js"
import type { AsrHints } from "./asr-hints.js"

export const DEFAULT_OCR_MODEL = "qwen-vl-ocr-2025-11-20"
export const DEFAULT_ASR_MODEL = "qwen-audio-3.0-asr-flash"

const PUBLIC_SINGAPORE_HOST = "dashscope-intl.aliyuncs.com"
const WORKSPACE_SUFFIX = ".ap-southeast-1.maas.aliyuncs.com"
const PUBLIC_COMPAT_BASE = `https://${PUBLIC_SINGAPORE_HOST}/compatible-mode/v1`
const PUBLIC_NATIVE_BASE = `https://${PUBLIC_SINGAPORE_HOST}/api/v1`
const OCR_TIMEOUT_MS = 120_000
const ASR_TIMEOUT_MS = 600_000

/**
 * Exit code contract between the host recognition command (`dashscope-cli`) and the engine: 0 = success, 75 = upstream
 * rate limit, retry later (EX_TEMPFAIL from sysexits), 65 = permanent failure, any other non-zero = ordinary failure.
 * The engine hands a rate limit to the job layer's rate-limit path (`adapters/parsers.ts`) instead of consuming three
 * attempts within seconds.
 */
export const RECOGNITION_RATE_LIMITED_EXIT_CODE = 75
/** Permanent input or permission error; the job does not retry it (EX_DATAERR from sysexits). */
export const RECOGNITION_PERMANENT_FAILURE_EXIT_CODE = 65

/** Carries only redacted, length-limited provider diagnostics; the raw response and the request are not kept. */
export class DashScopeRequestError extends Error {
  override readonly name = "DashScopeRequestError"

  constructor(
    readonly status: number,
    readonly code?: string,
    readonly providerMessage?: string,
  ) {
    const details = [code, providerMessage].filter((part) => part !== undefined).join(": ")
    super(`DashScope request failed (${status})${details === "" ? "" : ` ${details}`}`)
  }

  get isPermanent(): boolean {
    return this.status >= 400 && this.status < 500 && ![408, 425, 429].includes(this.status)
  }

  /**
   * True when only this chunk's input is rejected. Auth, balance, model and endpoint configuration errors must abort
   * the whole transcription.
   */
  get isInputRejection(): boolean {
    return [400, 413, 415, 422].includes(this.status)
  }
}

/**
 * Silence only when the provider explicitly reports empty audio, too few samples or no speech; ordinary parameter and
 * format errors still fail.
 */
export function isAsrSilenceError(error: unknown): boolean {
  if (!(error instanceof DashScopeRequestError) || error.status !== 400) return false
  const message = error.providerMessage ?? ""
  if (/\b(?:format|codec|sample rate|sampling rate|channels?|authorization|authentication|api[ _-]?key)\b/iu.test(message)) return false
  return /(?:^|[._-])(?:EmptyAudio|AudioEmpty|AudioTooShort|NoSpeech|NoSpeechDetected)$/iu.test(error.code ?? "")
    || /\b(?:input )?audio (?:is |was )?(?:empty|too short)\b/iu.test(message)
    || /\bno (?:transcribable )?speech(?: (?:was )?(?:detected|found|available))?(?:[.!:]|$| in (?:the )?(?:input )?audio\b)/iu.test(message)
}

/**
 * Upstream kept returning 429 and in-place retries did not get quota. `retryAfterSeconds` is the wait upstream
 * suggests.
 */
export class DashScopeRateLimitError extends Error {
  override readonly name = "DashScopeRateLimitError"

  constructor(
    readonly retryAfterSeconds: number | undefined,
    readonly code?: string,
    readonly providerMessage?: string,
  ) {
    const details = [code, providerMessage].filter((part) => part !== undefined).join(": ")
    super(`DashScope request rate limited (429)${details === "" ? "" : ` ${details}`}`)
  }
}

/**
 * In-place retry of a single request: on 429, 5xx and connection failures the same request is sent again after a wait,
 * so one transient failure on one chunk does not restart a long recording. Timeouts are not retried here: a 600-second
 * timeout repeated would take half an hour, so it is left to the job.
 */
const MAX_REQUEST_ATTEMPTS = 3
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504])
const DEFAULT_RETRY_BASE_MS = 2_000
/**
 * Upper bound for honoring an upstream Retry-After in place; longer waits are left to the job layer's rate-limit
 * backoff.
 */
const MAX_INLINE_RETRY_AFTER_MS = 10_000

type EnvMap = Readonly<Record<string, string | undefined>>
type FetchImpl = (input: string | URL, init?: RequestInit) => Promise<Response>

type AsrWord = { readonly text: string; readonly start_ms: number; readonly end_ms: number }
export type AsrSegment = {
  readonly id: string
  readonly start_ms: number
  readonly end_ms: number
  readonly text: string
  readonly words: readonly AsrWord[]
  readonly speaker?: string
}
export type AsrResult = { readonly text: string; readonly segments: readonly AsrSegment[] }
export type OcrImageLine = Omit<OcrLine, "page" | "confidence">
export type OcrImageResult = { readonly lines: readonly OcrImageLine[] }

/**
 * Internal text-only envelope for OCR: when the provider returns complete text with missing or invalid coordinates, the
 * host command returns text only and fabricates no regions. The parser (the two constants of the same name in
 * document-parsing `recognition-reader.ts`) recognizes it and produces `kind: "text"` with `meta.downgrades`; the
 * public SDK and schema are unchanged.
 */
export const OCR_TEXT_PROTOCOL = "mirabase.ocr-text.v1"
export const OCR_MISSING_COORDINATES = "missing_or_invalid_coordinates"
export const OCR_INCOMPLETE_RESULT = "incomplete_result"
export const OCR_CONTENT_FILTER = "content_filter"
export type OcrTextResult = {
  readonly protocol: typeof OCR_TEXT_PROTOCOL
  readonly text: string
  readonly reason: typeof OCR_MISSING_COORDINATES | typeof OCR_INCOMPLETE_RESULT | typeof OCR_CONTENT_FILTER
}
export type OcrRecognition = OcrImageResult | OcrTextResult

export function isOcrText(result: OcrRecognition): result is OcrTextResult {
  return "protocol" in result
}

export function ocrText(text: string, reason: OcrTextResult["reason"] = OCR_MISSING_COORDINATES): OcrTextResult {
  return { protocol: OCR_TEXT_PROTOCOL, text, reason }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function endpoint(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error("DashScope endpoint must be a valid Singapore HTTPS URL")
  }
  if (url.protocol !== "https:") throw new Error("DashScope endpoint must use HTTPS")
  if (url.username !== "" || url.password !== "" || url.port !== "" || url.search !== "" || url.hash !== "") {
    throw new Error("DashScope endpoint must not contain credentials, ports, query parameters, or fragments")
  }
  if (url.hostname !== PUBLIC_SINGAPORE_HOST && !url.hostname.endsWith(WORKSPACE_SUFFIX)) {
    throw new Error("DashScope endpoint must stay in Singapore")
  }
  return url
}

export function assertSingaporeEndpoint(raw: string): string {
  return endpoint(raw).toString().replace(/\/$/u, "")
}

function workspaceId(env: EnvMap): string | undefined {
  const value = env["DASHSCOPE_WORKSPACE_ID"]?.trim()
  if (value === undefined || value === "") return undefined
  if (!/^[a-z0-9][a-z0-9-]{1,126}[a-z0-9]$/u.test(value)) {
    throw new Error("DASHSCOPE_WORKSPACE_ID is invalid")
  }
  return value
}

export function resolveCompatBaseUrl(env: EnvMap = process.env): string {
  const configured = env["DASHSCOPE_COMPAT_BASE_URL"]?.trim()
  const workspace = workspaceId(env)
  const raw = configured || (workspace === undefined
    ? PUBLIC_COMPAT_BASE
    : `https://${workspace}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`)
  const url = assertSingaporeEndpoint(raw)
  if (!url.endsWith("/compatible-mode/v1")) {
    throw new Error("DashScope compatible endpoint must end in /compatible-mode/v1")
  }
  return url
}

export function resolveNativeBaseUrl(env: EnvMap = process.env): string {
  const configured = env["DASHSCOPE_NATIVE_BASE_URL"]?.trim()
  const workspace = workspaceId(env)
  let raw = configured
  if (raw === undefined || raw === "") {
    if (workspace !== undefined) raw = `https://${workspace}.ap-southeast-1.maas.aliyuncs.com/api/v1`
    else {
      const compatible = env["DASHSCOPE_COMPAT_BASE_URL"]?.trim()
      raw = compatible === undefined || compatible === ""
        ? PUBLIC_NATIVE_BASE
        : `${endpoint(compatible).origin}/api/v1`
    }
  }
  const url = assertSingaporeEndpoint(raw)
  if (!url.endsWith("/api/v1")) throw new Error("DashScope native endpoint must end in /api/v1")
  return url
}

function apiKey(env: EnvMap): string {
  const value = env["DASHSCOPE_API_KEY"]?.trim()
  if (value === undefined || value === "") throw new Error("DASHSCOPE_API_KEY is required")
  return value
}

function pinnedModel(env: EnvMap, name: string, expected: string): string {
  const value = env[name]?.trim()
  if (value !== undefined && value !== "" && value !== expected) {
    throw new Error(`${name} must remain pinned to ${expected}`)
  }
  return expected
}

function imageMime(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".jpg": case ".jpeg": return "image/jpeg"
    case ".webp": return "image/webp"
    case ".gif": return "image/gif"
    case ".bmp": return "image/bmp"
    case ".tif": case ".tiff": return "image/tiff"
    case ".avif": return "image/avif"
    case ".heic": case ".heif": return "image/heic"
    default: return "image/png"
  }
}

function audioFormat(path: string): { readonly mime: string; readonly format: string } {
  switch (extname(path).toLowerCase()) {
    case ".mp3": return { mime: "audio/mpeg", format: "mp3" }
    case ".m4a": return { mime: "audio/mp4", format: "m4a" }
    case ".aac": return { mime: "audio/aac", format: "aac" }
    case ".flac": return { mime: "audio/flac", format: "flac" }
    case ".ogg": case ".opus": return { mime: "audio/ogg", format: "ogg" }
    default: return { mime: "audio/wav", format: "wav" }
  }
}

function retryBaseMs(env: EnvMap): number {
  const raw = env["MIRABASE_DASHSCOPE_RETRY_BASE_MS"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_RETRY_BASE_MS
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RETRY_BASE_MS
}

/** Parses both Retry-After forms (seconds, HTTP date); an unparseable value counts as absent. */
function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get("retry-after")?.trim()
  if (raw === undefined || raw === "") return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const date = Date.parse(raw)
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
}

const MAX_ERROR_BODY_BYTES = 16 * 1024
const MAX_ERROR_MESSAGE_CHARS = 512

/**
 * The error page may be HTML, an oversized response or a broken stream; a failed diagnosis must not mask the original
 * HTTP status.
 */
async function errorDetails(response: Response, key: string, requestBody: unknown): Promise<{
  readonly code?: string
  readonly providerMessage?: string
}> {
  const reader = response.body?.getReader()
  if (reader === undefined) return {}
  const decoder = new TextDecoder()
  let raw = ""
  let bytes = 0
  try {
    while (bytes < MAX_ERROR_BODY_BYTES) {
      const chunk = await reader.read()
      if (chunk.done) break
      const allowed = chunk.value.subarray(0, MAX_ERROR_BODY_BYTES - bytes)
      raw += decoder.decode(allowed, { stream: true })
      bytes += allowed.length
    }
    raw += decoder.decode()
    const parsed: unknown = JSON.parse(raw)
    const root = record(parsed)
    const details = record(root?.["error"]) ?? root
    // Extracts only code and message; request, headers, data and anything else the provider echoes stay out of the
    // error.
    const redact: string[] = [key]
    const collectRequestText = (value: unknown): void => {
      if (typeof value === "string" && value.length >= 16) {
        redact.push(value)
        const data = /^data:[^,]*,(.+)$/su.exec(value)?.[1]
        if (data !== undefined) redact.push(data)
      } else if (Array.isArray(value)) {
        for (const item of value) collectRequestText(item)
      } else {
        const fields = record(value)
        if (fields !== undefined) for (const item of Object.values(fields)) collectRequestText(item)
      }
    }
    collectRequestText(requestBody)
    const safeText = (value: unknown, limit: number): string | undefined => {
      if (typeof value !== "string") return undefined
      let safe = value
      for (const secret of redact) safe = safe.replaceAll(secret, "[redacted]")
      safe = safe
        // From the first `{` to the last `}`; a greedy global `/\{[\s\S]*\}/g` is quadratic on a long run of unclosed
        // `{`.
        .replace(/^([^{]*)\{[\s\S]*\}/u, "$1[redacted payload]")
        .replace(/data:[^\s"'<>]*/giu, "[redacted media]")
        .replace(/\bbearer\s+[^\s"'<>;,]+/giu, "Bearer [redacted]")
        .replace(/\bsk-[a-z0-9_-]+/giu, "[redacted key]")
        .replace(/[a-z0-9+/]{80,}={0,2}/giu, "[redacted media]")
        .replace(/[\u0000-\u001f\u007f]/gu, " ")
        .trim()
      return safe === "" ? undefined : safe.slice(0, limit)
    }
    const code = safeText(details?.["code"], 128)
    const providerMessage = safeText(details?.["message"], MAX_ERROR_MESSAGE_CHARS)
    return { ...(code === undefined ? {} : { code }), ...(providerMessage === undefined ? {} : { providerMessage }) }
  } catch {
    return {}
  } finally {
    // Stops reading at the limit; `cancel` is not awaited because the upstream stream may never end.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * How this request is recorded in the usage ledger (`recognition/usage-file.ts`). `units` is the billing unit: one
 * image, one PDF page, or audio seconds (`usage.seconds` from the response when given).
 */
type RecognitionCall = {
  readonly stage: "ocr" | "asr"
  readonly model: string
  readonly usage: "compat" | "native"
  readonly unit: ProviderCallUnit
  readonly units: number | undefined
}

/**
 * Reports one row per HTTP request, in-place retries included. A request that was not accepted (connection failure,
 * non-2xx) records no usage; an accepted one records billing units and any tokens the provider returned.
 */
function reportCall(
  env: EnvMap, call: RecognitionCall | undefined, accepted: boolean, ok: boolean, body: unknown, started: number,
  /**
   * Status code from the provider; `undefined` when there was no response (connection failure, timeout). Non-2xx
   * confirms no billing (`unbilledMark`).
   */
  status?: number,
  /**
   * What `fetch` threw: a failure while connecting means the request was never sent, so it is also known to be
   * unbilled.
   */
  failure?: unknown,
): void {
  if (call === undefined) return
  let tokens: TokenUsage | undefined
  let units = call.units
  if (accepted && body !== undefined) {
    if (call.usage === "compat") tokens = parseOpenAiUsage(body)
    else {
      const native = parseDashscopeNativeUsage(body)
      tokens = native.tokens
      if (call.unit === "seconds" && native.seconds !== undefined) units = native.seconds
    }
  }
  appendRecognitionUsage(env, {
    stage: call.stage,
    provider: "dashscope",
    model: call.model,
    inputTokens: tokens?.inputTokens,
    outputTokens: tokens?.outputTokens,
    totalTokens: tokens?.totalTokens,
    ...(accepted && units !== undefined ? { units, unit: call.unit } : {}),
    estimated: false,
    outcome: ok ? "ok" : "error",
    latencyMs: elapsedMs(started),
    ...unbilledMark({ charged: accepted, status, error: failure }),
  })
}

async function jsonRequest(
  url: string,
  key: string,
  body: unknown,
  timeoutMs: number,
  fetchImpl: FetchImpl,
  env: EnvMap,
  headers: Record<string, string> = {},
  call?: RecognitionCall,
): Promise<unknown> {
  const base = retryBaseMs(env)
  for (let attempt = 1; ; attempt += 1) {
    let response: Response
    const started = performance.now()
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      reportCall(env, call, false, false, undefined, started, undefined, error)
      if (isTimeout(error) || attempt >= MAX_REQUEST_ATTEMPTS) {
        throw new Error("DashScope request failed (network)", { cause: error })
      }
      await sleep(base * 2 ** (attempt - 1))
      continue
    }
    if (response.ok) {
      let parsed: unknown
      try {
        parsed = await response.json()
      } catch {
        reportCall(env, call, true, false, undefined, started)
        throw new Error("DashScope returned malformed JSON")
      }
      reportCall(env, call, true, true, parsed, started)
      return parsed
    }
    reportCall(env, call, false, false, undefined, started, response.status)
    const suggested = retryAfterSeconds(response)
    const details = await errorDetails(response, key, body)
    if (!RETRYABLE_STATUSES.has(response.status) || attempt >= MAX_REQUEST_ATTEMPTS) {
      if (response.status === 429) throw new DashScopeRateLimitError(suggested, details.code, details.providerMessage)
      throw new DashScopeRequestError(response.status, details.code, details.providerMessage)
    }
    const inlineRetryAfter = suggested === undefined ? 0 : Math.min(suggested * 1000, MAX_INLINE_RETRY_AFTER_MS)
    await sleep(Math.max(base * 2 ** (attempt - 1), inlineRetryAfter))
  }
}

function completionText(value: unknown): string | undefined {
  const root = record(value)
  const choices = root?.["choices"]
  if (!Array.isArray(choices)) return undefined
  const message = record(record(choices[0])?.["message"])
  const content = message?.["content"]
  if (typeof content === "string") return text(content)
  if (!Array.isArray(content)) return undefined
  const parts = content
    .map((entry) => record(entry))
    .map((entry) => text(entry?.["text"]) ?? text(entry?.["content"]))
    .filter((entry): entry is string => entry !== undefined)
  return parts.length === 0 ? undefined : parts.join("\n")
}

export async function recognizeImage(options: {
  readonly filePath: string
  readonly bytes: Uint8Array
  readonly env?: EnvMap
  readonly fetchImpl?: FetchImpl
}): Promise<string> {
  return (await recognizeImageText(options)).text
}

/** Text-only recognition, with the provider's finish_reason (`undefined` when absent). */
async function recognizeImageText(options: {
  readonly filePath: string
  readonly bytes: Uint8Array
  readonly unit?: "images" | "pages"
  readonly env?: EnvMap
  readonly fetchImpl?: FetchImpl
  readonly allowEmptyIncomplete?: boolean
}): Promise<{ readonly text: string; readonly finishReason: unknown }> {
  const env = options.env ?? process.env
  const model = pinnedModel(env, "MIRABASE_DASHSCOPE_OCR_MODEL", DEFAULT_OCR_MODEL)
  const data = `data:${imageMime(options.filePath)};base64,${Buffer.from(options.bytes).toString("base64")}`
  const response = await jsonRequest(
    `${resolveCompatBaseUrl(env)}/chat/completions`,
    apiKey(env),
    {
      model,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Extract all visible text in reading order. Preserve the original language and line breaks. Return only the text." },
          { type: "image_url", image_url: { url: data }, min_pixels: 3072, max_pixels: 8_388_608 },
        ],
      }],
      temperature: 0,
      max_tokens: 4096,
    },
    OCR_TIMEOUT_MS,
    options.fetchImpl ?? fetch,
    env,
    {},
    { stage: "ocr", model, usage: "compat", unit: options.unit ?? "images", units: 1 },
  )
  const recognized = completionText(response)
  const choices = record(response)?.["choices"]
  const choice = Array.isArray(choices) ? record(choices[0]) : undefined
  if (recognized === undefined) {
    const content = record(choice?.["message"])?.["content"]
    const reason = choice?.["finish_reason"]
    // The text retry succeeded but was explicitly truncated or filtered and returned no text: the first-pass text can
    // be kept. Malformed responses (missing content, error or null, a complete stop with empty text) still fail.
    if (options.allowEmptyIncomplete === true && typeof content === "string" && content.trim() === ""
      && (reason === "length" || reason === "content_filter")) return { text: "", finishReason: reason }
    throw new Error("DashScope OCR returned no text")
  }
  return { text: recognized, finishReason: choice?.["finish_reason"] }
}

function originalDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error("OCR image dimensions must be positive integers")
  }
}

/**
 * The response explicitly says reading did not finish (finish_reason present and not stop). `length` means the output
 * was truncated: a page with dense text.
 */
class OcrIncompleteError extends Error {
  constructor(readonly finishReason: unknown) {
    super("DashScope OCR returned an incomplete result")
  }
}

/**
 * Takes only real text from the structured recognition lines; layout JSON and missing regions are not passed off as
 * text.
 */
function partialOcrText(value: unknown): string {
  const choices = record(record(value)?.["output"])?.["choices"]
  const content = record(Array.isArray(choices) ? record(choices[0])?.["message"] : undefined)?.["content"]
  if (!Array.isArray(content)) return ""
  return content.flatMap((part) => {
    const words = record(record(part)?.["ocr_result"])?.["words_info"]
    return Array.isArray(words) ? words.flatMap((word) => text(record(word)?.["text"]) ?? []) : []
  }).join("\n")
}

function ocrWords(value: unknown): readonly Record<string, unknown>[] {
  const root = record(value)
  const choices = record(root?.["output"])?.["choices"]
  if (!Array.isArray(choices)) throw new Error("DashScope OCR returned no choices")
  const choice = record(choices[0])
  // A response without finish_reason is accepted. One that is present and not stop (length, content filter, null…) is
  // incomplete and, with or without coordinates, is not the text of the whole image.
  if (choice !== undefined && "finish_reason" in choice && choice["finish_reason"] !== "stop") {
    throw new OcrIncompleteError(choice["finish_reason"])
  }
  const content = record(choice?.["message"])?.["content"]
  if (!Array.isArray(content)) throw new Error("DashScope OCR returned no content")
  const words: Record<string, unknown>[] = []
  let positional = false
  for (const part of content) {
    const result = record(part)?.["ocr_result"]
    if (result === undefined) continue
    positional = true
    // An explicit `words_info: []` means the image has no text; a missing or non-array `words_info` is a malformed
    // response.
    const candidates = record(result)?.["words_info"]
    if (!Array.isArray(candidates)) throw new Error("DashScope OCR returned an invalid positional result")
    for (const candidate of candidates) {
      const word = record(candidate)
      if (word === undefined) throw new Error("DashScope OCR returned an invalid text line")
      words.push(word)
    }
  }
  if (!positional) throw new Error("DashScope OCR returned no positional result")
  return words
}

/**
 * The provider's `location` is 8 numbers for four vertices (pixels of the original image); returns `undefined` for any
 * other shape.
 */
function locationCoordinates(location: unknown): readonly number[] | undefined {
  if (!Array.isArray(location) || location.length !== 8) return undefined
  const coordinates = location.map(number)
  return coordinates.some((coordinate) => coordinate === undefined) ? undefined : coordinates as number[]
}

const CARDINAL_ORIENTATION_TOLERANCE_DEGREES = 2

/**
 * `rotate_rect[4]` is unstable: the provider can report 0 and 90 for the same horizontal
 * polygon. Derive orientation from the actual first edge, normalize only small cardinal jitter,
 * and leave genuinely diagonal text non-cardinal so the wire gate can reject it honestly.
 */
function normalizedRotation(coordinates: readonly number[]): number | undefined {
  const [x1, y1, x2, y2] = coordinates as [number, number, number, number, number, number, number, number]
  const deltaX = x2 - x1
  const deltaY = y2 - y1
  if (Math.hypot(deltaX, deltaY) === 0) return undefined
  const angle = ((Math.atan2(deltaY, deltaX) * 180 / Math.PI) % 360 + 360) % 360
  const nearestCardinal = (Math.round(angle / 90) * 90) % 360
  const difference = Math.abs(angle - nearestCardinal)
  const distance = Math.min(difference, 360 - difference)
  return distance <= CARDINAL_ORIENTATION_TOLERANCE_DEGREES
    ? nearestCardinal
    : Math.round(angle) % 360
}

function normalizedBox(values: readonly number[], width: number, height: number): OcrImageLine["box"] | undefined {
  const xs = [values[0], values[2], values[4], values[6]] as number[]
  const ys = [values[1], values[3], values[5], values[7]] as number[]
  const left = Math.min(...xs)
  const right = Math.max(...xs)
  const top = Math.min(...ys)
  const bottom = Math.max(...ys)
  if (left < 0 || top < 0 || right > width || bottom > height || right <= left || bottom <= top) return undefined
  const x = left / width
  const y = top / height
  return {
    x,
    y,
    width: Math.min((right - left) / width, 1 - x),
    height: Math.min((bottom - top) / height, 1 - y),
  }
}

/**
 * Rotation and normalized box of one line; `undefined` when coordinates are missing, not 8 numbers, have a zero-length
 * reading edge or fall outside the image.
 */
function lineGeometry(location: unknown, width: number, height: number): Pick<OcrImageLine, "rotation_degrees" | "box"> | undefined {
  const coordinates = locationCoordinates(location)
  if (coordinates === undefined) return undefined
  const rotation = normalizedRotation(coordinates)
  const box = normalizedBox(coordinates, width, height)
  return rotation === undefined || box === undefined ? undefined : { rotation_degrees: rotation, box }
}

/**
 * Runs Qwen OCR's native high-precision task. Unlike the OpenAI-compatible text
 * endpoint, this task returns text-line coordinates in original-image pixels.
 * Complete text whose coordinates are missing or invalid comes back as an explicit
 * text-only result (all lines, in order, no fabricated regions).
 */
export async function recognizeImageSpatial(options: {
  readonly filePath: string
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
  /** Whether the usage ledger counts by image or by page: pages rendered from a scanned PDF count as `pages`. */
  readonly unit?: "images" | "pages"
  readonly env?: EnvMap
  readonly fetchImpl?: FetchImpl
}): Promise<OcrRecognition> {
  originalDimensions(options.width, options.height)
  const env = options.env ?? process.env
  const model = pinnedModel(env, "MIRABASE_DASHSCOPE_OCR_MODEL", DEFAULT_OCR_MODEL)
  const data = `data:${imageMime(options.filePath)};base64,${Buffer.from(options.bytes).toString("base64")}`
  const response = await jsonRequest(
    `${resolveNativeBaseUrl(env)}/services/aigc/multimodal-generation/generation`,
    apiKey(env),
    {
      model,
      input: {
        messages: [{
          role: "user",
          content: [{ image: data, min_pixels: 3072, max_pixels: 8_388_608, enable_rotate: false }],
        }],
      },
      parameters: { ocr_options: { task: "advanced_recognition" } },
    },
    OCR_TIMEOUT_MS,
    options.fetchImpl ?? fetch,
    env,
    { "x-dashscope-sse": "disable" },
    { stage: "ocr", model, usage: "native", unit: options.unit ?? "images", units: 1 },
  )
  let found: readonly Record<string, unknown>[]
  try {
    found = ocrWords(response)
  } catch (error) {
    // An image may keep the part already recognized; a scanned PDF still requires every page complete. HTTP, network
    // and malformed JSON errors on the first request do not reach here: only an image confirmed incomplete can be
    // downgraded.
    if (!(error instanceof OcrIncompleteError)) throw error
    const partial = partialOcrText(response)
    // No text and no explicit filter reason does not prove the image has no text; a malformed response is left to the
    // job retry.
    if (partial === "" && error.finishReason !== "content_filter") throw error
    if (error.finishReason !== "length") {
      if (options.unit === "pages") throw error
      return ocrText(partial, error.finishReason === "content_filter" ? OCR_CONTENT_FILTER : OCR_INCOMPLETE_RESULT)
    }
    // The text retry must succeed before its text is used. Network, HTTP and malformed-response errors propagate; in
    // particular a 429 must stay a `DashScopeRateLimitError` so the CLI exits with 75 into the rate-limit path.
    const fallback = await recognizeImageText({ ...options, allowEmptyIncomplete: true })
    if (fallback.finishReason !== undefined && fallback.finishReason !== "stop") {
      if (options.unit === "pages") throw new OcrIncompleteError(fallback.finishReason)
      return ocrText(fallback.text.trim() || partial, OCR_INCOMPLETE_RESULT)
    }
    return ocrText(fallback.text)
  }
  const words = found.map((word) => {
    const content = text(word["text"])
    if (content === undefined) throw new Error("DashScope OCR returned an empty text line")
    return { text: content, location: word["location"] }
  })
  const lines: OcrImageLine[] = []
  for (const [order, word] of words.entries()) {
    const geometry = lineGeometry(word.location, options.width, options.height)
    // Complete text but unusable coordinates: the whole image is downgraded to text only, with every line kept and no
    // fabricated regions.
    if (geometry === undefined) return ocrText(words.map((entry) => entry.text).join("\n"))
    lines.push({ text: word.text, order, ...geometry })
  }
  return { lines }
}

export function formatOcrOutput(result: OcrRecognition, outputFormat: string | undefined): string {
  if (outputFormat?.trim().toLowerCase() === "json") return JSON.stringify(result)
  return isOcrText(result) ? result.text : result.lines.map((line) => line.text).join("\n")
}

function sentenceCandidates(output: Record<string, unknown>): readonly Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = []
  const transcripts = output["transcripts"]
  if (Array.isArray(transcripts)) {
    for (const transcript of transcripts) {
      const sentences = record(transcript)?.["sentences"]
      if (Array.isArray(sentences)) {
        for (const sentence of sentences) {
          const value = record(sentence)
          if (value !== undefined) candidates.push(value)
        }
      }
    }
  }
  const sentences = output["sentences"]
  if (Array.isArray(sentences)) {
    for (const sentence of sentences) {
      const value = record(sentence)
      if (value !== undefined) candidates.push(value)
    }
  }
  const sentence = record(output["sentence"])
  if (sentence !== undefined) candidates.push(sentence)
  return candidates
}

function timestamp(value: Record<string, unknown>, names: readonly string[]): number | undefined {
  for (const name of names) {
    const found = finite(value[name])
    if (found !== undefined) return found
  }
  return undefined
}

function words(value: Record<string, unknown>): readonly AsrWord[] {
  const source = value["words"]
  if (!Array.isArray(source)) return []
  const result: AsrWord[] = []
  for (const candidate of source) {
    const word = record(candidate)
    if (word === undefined) continue
    const start = timestamp(word, ["begin_time", "start_time", "start_ms"])
    const end = timestamp(word, ["end_time", "end_ms"])
    const content = text(word["text"])
    if (start === undefined || end === undefined || end <= start || content === undefined) continue
    result.push({ text: `${content}${typeof word["punctuation"] === "string" ? word["punctuation"] : ""}`, start_ms: start, end_ms: end })
  }
  return result
}

export async function transcribeAudio(options: {
  readonly asr_hints?: AsrHints
  readonly filePath: string
  readonly bytes: Uint8Array
  /**
   * Duration of this chunk in milliseconds. The usage ledger records audio seconds from it when the response has no
   * `usage.seconds`.
   */
  readonly durationMs?: number
  readonly env?: EnvMap
  readonly fetchImpl?: FetchImpl
}): Promise<AsrResult> {
  const env = options.env ?? process.env
  const model = pinnedModel(env, "MIRABASE_DASHSCOPE_ASR_MODEL", DEFAULT_ASR_MODEL)
  const media = audioFormat(options.filePath)
  const data = `data:${media.mime};base64,${Buffer.from(options.bytes).toString("base64")}`
  const response = await jsonRequest(
    `${resolveNativeBaseUrl(env)}/services/aigc/multimodal-generation/generation`,
    apiKey(env),
    {
      model,
      input: { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data } }] }] },
      parameters: {
        format: media.format, ...(media.format === "wav" ? { sample_rate: "16000" } : {}),
        ...(options.asr_hints?.language === undefined ? {} : { asr_options: { language: options.asr_hints.language } }),
      },
    },
    ASR_TIMEOUT_MS,
    options.fetchImpl ?? fetch,
    env,
    { "x-dashscope-sse": "disable" },
    {
      stage: "asr",
      model,
      usage: "native",
      unit: "seconds",
      units: options.durationMs === undefined || !Number.isFinite(options.durationMs) || options.durationMs < 0
        ? undefined
        : options.durationMs / 1000,
    },
  )
  const output = record(record(response)?.["output"])
  const rawText = output?.["text"]
  if (output === undefined || typeof rawText !== "string") throw new Error("DashScope ASR returned no text")
  const fullText = rawText.trim()
  // An explicit empty transcript from the provider means the audio has no speech, not a network or protocol failure.
  // The CLI skips the chunk; when every chunk is empty, stdout is empty and the parser records NRC.
  if (fullText === "") return { text: "", segments: [] }
  const segments: AsrSegment[] = []
  for (const sentence of sentenceCandidates(output)) {
    const start = timestamp(sentence, ["begin_time", "start_time", "start_ms"])
    const end = timestamp(sentence, ["end_time", "end_ms"])
    const content = text(sentence["text"])
    if (start === undefined || end === undefined || end <= start || content === undefined) continue
    segments.push({ id: `segment-${segments.length + 1}`, start_ms: start, end_ms: end, text: content, words: words(sentence) })
  }
  // Text with no timestamped sentence: returns an empty timeline, and the chunk layer (`transcribeChunks`) adds one
  // coarse segment spanning the chunk, so timing is coarse but no content is lost.
  return { text: fullText, segments }
}

/**
 * The transcription model in effect (same pinned-version check as `transcribeAudio`). The chunk cache is keyed by it.
 */
export function configuredAsrModel(env: EnvMap = process.env): string {
  return pinnedModel(env, "MIRABASE_DASHSCOPE_ASR_MODEL", DEFAULT_ASR_MODEL)
}
