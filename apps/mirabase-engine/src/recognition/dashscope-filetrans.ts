import { setTimeout as delay } from "node:timers/promises"

import { mergeUsage, parseDashscopeNativeUsage, type TokenUsage } from "../adapters/provider-usage.js"
import { RawAsrSchema } from "../adapters/recognition-schemas/asr.js"
import { resolveNativeBaseUrl, type AsrResult, type AsrSegment } from "./dashscope.js"
import { elapsedMs, neverSent, refusedByProvider } from "../observability/provider-calls.js"
import { appendRecognitionUsage } from "./usage-file.js"
import { DiarizationError, filetransFailureReason, isInvalidVocabularyCode, type DiarizationSubReason } from "./diarization-contract.js"
import type { AsrHints } from "./asr-hints.js"
import { filetransVocabulary } from "./dashscope-vocabulary.js"

export const DEFAULT_FILETRANS_MODEL = "qwen-audio-3.1-asr-flash-filetrans"
const DEFAULT_TIMEOUT_MS = 600_000
const DEFAULT_POLL_INTERVAL_MS = 2_000

type EnvMap = Readonly<Record<string, string | undefined>>
type FetchImpl = (input: string | URL, init?: RequestInit) => Promise<Response>

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

function invalidResult(check: DiarizationSubReason): never {
  throw new DiarizationError("other", "DashScope file transcription returned an invalid timeline", false, check)
}

function milliseconds(value: unknown, check: DiarizationSubReason): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalidResult(check)
  return value
}

function nonemptyText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") invalidResult("sentence_text")
  return value
}

/** One mono recording, one speaker map. Never restart speaker numbering at a sentence boundary. */
export function mapFiletransResult(value: unknown): AsrResult {
  const transcripts = object(value)?.["transcripts"]
  if (!Array.isArray(transcripts) || transcripts.length !== 1) invalidResult("transcripts_shape")
  const transcript = object(transcripts[0])
  const sentences = transcript?.["sentences"]
  if (!Array.isArray(sentences)) invalidResult("sentences_shape")
  const text = transcript?.["text"]
  if (sentences.length === 0) {
    if (text !== undefined && text !== "") invalidResult("empty_transcript")
    return { text: "", segments: [] }
  }
  const speakers = new Map<number, string>()
  // RawAsrSchema is the shared host-command contract and forbids any overlap.
  // Bound each turn by the next start instead of pushing starts past prior ends:
  // a long turn loses its overlapping tail, but cannot swallow later interruptions.
  // Equal/backwards starts need a minimal 1ms separation to retain provider order
  // and positive durations; ordinary increasing starts stay exactly as supplied.
  let previousStart = -1
  const timeline = sentences.map(raw => {
    const sentence = object(raw)
    if (sentence === undefined) invalidResult("sentence_shape")
    const begin = milliseconds(sentence["begin_time"], "sentence_timestamps")
    const end = milliseconds(sentence["end_time"], "sentence_timestamps")
    if (end < begin) invalidResult("sentence_timestamps")
    const start = begin > previousStart ? begin : previousStart + 1
    previousStart = start
    return { start, end: end > start ? end : start + 1 }
  })
  const segments: AsrSegment[] = sentences.map((raw, index) => {
    const sentence = object(raw)
    if (sentence === undefined) invalidResult("sentence_shape")
    const rawWords = sentence["words"]
    if (!Array.isArray(rawWords)) invalidResult("words_shape")
    const speakerId = sentence["speaker_id"]
    let speaker: string | undefined
    if (speakerId !== undefined) {
      if (typeof speakerId !== "number" || !Number.isSafeInteger(speakerId) || speakerId < 0) invalidResult("speaker_id")
      speaker = speakers.get(speakerId)
      if (speaker === undefined) {
        speaker = `spk${speakers.size + 1}`
        speakers.set(speakerId, speaker)
      }
    }
    const turn = timeline[index]!
    const startMs = turn.start
    const endMs = Math.min(turn.end, timeline[index + 1]?.start ?? turn.end)
    return {
      id: `segment-${index + 1}`,
      start_ms: startMs,
      end_ms: endMs,
      text: nonemptyText(sentence["text"]),
      words: rawWords.flatMap((rawWord) => {
        const word = object(rawWord)
        if (word === undefined) invalidResult("word_shape")
        const wordText = word["text"]
        if (typeof wordText !== "string") invalidResult("word_text")
        if (wordText.trim() === "") return []
        const punctuation = word["punctuation"]
        if (punctuation !== undefined && typeof punctuation !== "string") invalidResult("word_punctuation")
        const wordBegin = milliseconds(word["begin_time"], "word_timestamps")
        const wordEnd = milliseconds(word["end_time"], "word_timestamps")
        if (wordEnd < wordBegin) invalidResult("word_timestamps")
        // Fit words into the normalized turn, including zero-duration words at its end.
        const wordStart = Math.max(startMs, Math.min(wordBegin, endMs - 1))
        return [{
          text: wordText + (punctuation ?? ""),
          start_ms: wordStart,
          end_ms: Math.min(endMs, Math.max(wordEnd, wordStart + 1)),
        }]
      }),
      ...(speaker === undefined ? {} : { speaker }),
    }
  })
  // Normalize provider quirks here; keep the shared host-command contract strict.
  if (!RawAsrSchema.safeParse({ segments }).success) invalidResult("result_schema")
  return { text: typeof text === "string" ? text : segments.map((segment) => segment.text).join("\n"), segments }
}

function httpsUrl(raw: string, result: boolean): string {
  const check = result ? "result_url" : "audio_input_url"
  let url: URL
  try { url = new URL(raw) } catch { throw new DiarizationError("other", "DashScope file transcription URL is invalid", false, check) }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "") {
    throw new DiarizationError("other", "DashScope file transcription requires an HTTPS URL without credentials or fragments", false, check)
  }
  // Result JSON is served from Alibaba OSS. Do not turn a provider response into an
  // arbitrary server-side GET, and do not follow redirects outside this boundary.
  if (result && (url.port !== "" || !url.hostname.endsWith(".aliyuncs.com"))) {
    throw new DiarizationError("other", "DashScope file transcription result URL must use Alibaba Cloud storage", false, check)
  }
  return url.toString()
}

export async function transcribeFileAudio(options: {
  readonly asr_hints?: AsrHints
  readonly audioUrl: string
  readonly durationMs: number
  readonly env?: EnvMap
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly pollIntervalMs?: number
  readonly fetchImpl?: FetchImpl
}): Promise<AsrResult> {
  const env = options.env ?? process.env
  const key = env["DASHSCOPE_API_KEY"]?.trim()
  if (!key) throw new Error("DASHSCOPE_API_KEY is required")
  const model = env["MIRABASE_ASR_FILETRANS_MODEL"]?.trim() || DEFAULT_FILETRANS_MODEL
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(model)) throw new Error("MIRABASE_ASR_FILETRANS_MODEL is invalid")
  const baseUrl = resolveNativeBaseUrl(env)
  const audioUrl = httpsUrl(options.audioUrl, false)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  if (!Number.isFinite(options.durationMs) || options.durationMs <= 0) throw new Error("Audio duration must be positive")
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1_800_000) throw new Error("File transcription timeout is invalid")
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 0) throw new Error("File transcription poll interval is invalid")
  options.signal?.throwIfAborted()
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new DOMException("File transcription timed out", "TimeoutError")), timeoutMs)
  const signal = options.signal === undefined ? deadline.signal : AbortSignal.any([options.signal, deadline.signal])
  const fetchImpl = options.fetchImpl ?? fetch
  let billedSeconds: number | undefined
  let tokens: TokenUsage | undefined
  let ok = false
  let attempted = false
  // The provider's response to the submission: only a refusal (non-2xx) with no task created confirms no billing
  // (`refusedByProvider`).
  let lastStatus: number | undefined
  // The submission failed while connecting (the request was never sent): also known to be unbilled.
  let lastNeverSent = false
  let taskCreated = false
  let started = performance.now()
  let vocabulary: Awaited<ReturnType<typeof filetransVocabulary>> | undefined

  const request = async (url: string, init: RequestInit): Promise<unknown> => {
    signal.throwIfAborted()
    lastNeverSent = false
    try {
      const response = await fetchImpl(url, { ...init, signal: init.signal ?? signal, redirect: "error" }).catch((error: unknown) => {
        lastNeverSent = neverSent(error)
        throw error
      })
      lastStatus = response.status
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => undefined)
        const code = object(body)?.["code"]
        throw new DiarizationError(filetransFailureReason(code, response.status), `DashScope file transcription request failed (${response.status})`, isInvalidVocabularyCode(code), "request_failed", code)
      }
      return await response.json()
    } catch (error) {
      signal.throwIfAborted()
      init.signal?.throwIfAborted()
      // fetch errors may contain the presigned URL. Provider bodies may echo user data.
      if (error instanceof DiarizationError) throw error
      throw new DiarizationError("filetrans_unavailable", "DashScope file transcription request failed (network or invalid JSON)", false, "network_or_json")
    }
  }
  const readUsage = (body: unknown): void => {
    const usage = object(object(body)?.["usage"])
    const parsed = parseDashscopeNativeUsage({ usage: { ...usage, seconds: usage?.["duration"] } })
    if (parsed.seconds !== undefined) billedSeconds = parsed.seconds
    tokens = mergeUsage(tokens, parsed.tokens)
  }
  try {
    const words = options.asr_hints?.vocabulary
    const vocabularySignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    vocabulary = words === undefined || words.length === 0 ? undefined : await filetransVocabulary({
      words, model, baseUrl, key, signal: vocabularySignal,
      ...(env["MIRABASE_ASR_VOCABULARY_CACHE_DIR"] === undefined ? {} : { cacheDir: env["MIRABASE_ASR_VOCABULARY_CACHE_DIR"] }),
      request: (url, init) => request(url, { ...init, signal: vocabularySignal }),
    })
    attempted = true
    lastStatus = undefined
    started = performance.now()
    let body = await request(`${baseUrl}/services/audio/asr/transcription`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "X-DashScope-Async": "enable" },
      body: JSON.stringify({ model, input: { file_urls: [audioUrl] }, parameters: {
        diarization_enabled: true, channel_id: [0],
        ...(options.asr_hints?.language === undefined ? {} : { language_hints: [options.asr_hints.language] }),
        ...(vocabulary === undefined ? {} : { vocabulary_id: vocabulary.id }),
      } }),
    })
    readUsage(body)
    const taskId = object(object(body)?.["output"])?.["task_id"]
    if (typeof taskId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(taskId)) {
      throw new DiarizationError("other", "DashScope file transcription omitted a valid task id", false, "task_id")
    }
    taskCreated = true
    for (;;) {
      signal.throwIfAborted()
      const output = object(object(body)?.["output"])
      const status = output?.["task_status"]
      if (status === "SUCCEEDED") {
        const results = output?.["results"]
        const result = Array.isArray(results) && results.length === 1 ? object(results[0]) : undefined
        if (result?.["subtask_status"] !== "SUCCEEDED" || typeof result["transcription_url"] !== "string") {
          const code = result?.["code"]
          throw new DiarizationError(filetransFailureReason(code), "DashScope file transcription subtask failed or omitted its result", isInvalidVocabularyCode(code), "subtask_failed", code)
        }
        const transcript = await request(httpsUrl(result["transcription_url"], true), { method: "GET" })
        const mapped = mapFiletransResult(transcript)
        ok = true
        return mapped
      }
      if (status !== "PENDING" && status !== "RUNNING") {
        const code = output?.["code"] ?? object(body)?.["code"]
        throw new DiarizationError(filetransFailureReason(code), "DashScope file transcription task failed or returned an unknown status", isInvalidVocabularyCode(code), "task_failed", code)
      }
      await delay(pollIntervalMs, undefined, { signal })
      body = await request(`${baseUrl}/tasks/${encodeURIComponent(taskId)}`, {
        method: "GET", headers: { authorization: `Bearer ${key}` },
      })
      readUsage(body)
    }
  } catch (error) {
    if (error instanceof DiarizationError && error.invalidVocabulary) await vocabulary?.forget().catch(() => undefined)
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    // One billable task, not one audio charge per polling HTTP request. If the task
    // could not be observed to completion, billed usage is unknown, never zero/full duration.
    if (attempted) appendRecognitionUsage(env, {
      stage: "asr", provider: "dashscope", model,
      inputTokens: tokens?.inputTokens, outputTokens: tokens?.outputTokens, totalTokens: tokens?.totalTokens,
      ...(billedSeconds === undefined ? {} : { unit: "seconds", units: billedSeconds }),
      estimated: false, outcome: ok ? "ok" : "error", latencyMs: elapsedMs(started),
      // A task not observed to finish has no seconds: the provider may still bill, so the reservation settles at the
      // full duration. Only a refused submission with no task created is confirmed unbilled.
      ...(billedSeconds === undefined && !taskCreated && (refusedByProvider(lastStatus) || (lastStatus === undefined && lastNeverSent))
        ? { unbilled: true as const } : {}),
    })
  }
}
