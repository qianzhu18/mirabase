import type { AsrHints } from "./asr-hints.js"
import { join } from "node:path"

import { createRecognitionAudioStore } from "../object-store/recognition-audio.js"
import { scaledAudioTimeoutMs } from "./audio-timeout.js"
import { transcribeFileAudio } from "./dashscope-filetrans.js"
import { runTool, type ToolRunner } from "./dashscope-media.js"
import { MEDIA_INPUT_RESTRICTIONS } from "./ffmpeg-input.js"
import type { AsrResult } from "./dashscope.js"
import { DiarizationError, diarizationFailureReason, type Diarization, type DiarizationReason, type DiarizationDiagnostic, type DiarizationSubReason } from "./diarization-contract.js"
import { appendRecognitionFallback } from "./usage-file.js"

type EnvMap = Readonly<Record<string, string | undefined>>
const MAX_DIARIZED_DURATION_MS = 2 * 60 * 60_000
const DEFAULT_FILETRANS_TIMEOUT_MS = 600_000

export function filetransTimeoutMs(durationMs: number, env: EnvMap): number {
  const raw = env["MIRABASE_ASR_FILETRANS_TIMEOUT_MS"]?.trim()
  const configured = raw === undefined || raw === "" ? DEFAULT_FILETRANS_TIMEOUT_MS : Number(raw)
  if (!Number.isSafeInteger(configured) || configured <= 0) throw new Error("Invalid filetrans timeout")
  // Includes normalization, upload and polling. Keep the host's existing hard cap and
  // reserve at least two thirds for the sync path if this optional attempt fails.
  return Math.min(configured, 1_800_000, Math.floor(scaledAudioTimeoutMs(durationMs) / 3))
}

/** Optional enhancement. Cancellation is terminal; every other failure keeps sync ASR available. */
export async function tryDiarizedTranscription(
  inputPath: string,
  directory: string,
  deps: {
    readonly asr_hints?: AsrHints
    readonly env?: EnvMap
    readonly signal?: AbortSignal
    readonly run?: ToolRunner
    readonly createStore?: typeof createRecognitionAudioStore
    readonly transcribe?: typeof transcribeFileAudio
    readonly warn?: (message: string) => void
  } = {},
): Promise<{ readonly diarization: Diarization; readonly result?: AsrResult }> {
  const env = deps.env ?? process.env
  deps.signal?.throwIfAborted()
  if (env["MIRABASE_ASR_DIARIZATION_ENABLED"] !== "1") return { diarization: { status: "disabled" } }
  let stage: DiarizationSubReason = "credentials_missing"
  const fallback = (status: "skipped" | "failed", reason: DiarizationReason, diagnostic: DiarizationDiagnostic = { sub_reason: stage }) => {
    appendRecognitionFallback(env, reason, diagnostic)
    const warn = deps.warn ?? ((message: string) => process.stderr.write(`${message}\n`))
    warn(`Mirabase diarization unavailable; using sync transcription reason_code=${reason} sub_reason=${diagnostic.sub_reason}${diagnostic.provider_code === undefined ? "" : ` provider_code=${diagnostic.provider_code}`}`)
    return { diarization: { status, reason_code: reason } }
  }
  if (!env["DASHSCOPE_API_KEY"]?.trim()) return fallback("skipped", "filetrans_unavailable")
  let store: ReturnType<typeof createRecognitionAudioStore> = undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let attemptSignal: AbortSignal | undefined
  try {
    stage = "store_configuration"
    store = (deps.createStore ?? createRecognitionAudioStore)(env)
    if (store === undefined) return fallback("skipped", "object_store_missing")
    const run = deps.run ?? runTool
    stage = "probe"
    const probeDeadline = new AbortController()
    timer = setTimeout(() => probeDeadline.abort(new DOMException("Audio probe timed out", "TimeoutError")), 30_000)
    attemptSignal = deps.signal === undefined ? probeDeadline.signal : AbortSignal.any([probeDeadline.signal, deps.signal])
    const raw = await run("ffprobe", [
      "-v", "error", ...MEDIA_INPUT_RESTRICTIONS, "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", inputPath,
    ], { signal: attemptSignal })
    attemptSignal.throwIfAborted()
    clearTimeout(timer)
    const durationMs = Number(raw.trim()) * 1000
    stage = "duration"
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > MAX_DIARIZED_DURATION_MS) return fallback("skipped", "unsupported_input")
    if (durationMs < 1000) return fallback("skipped", "too_short")
    const timeoutMs = filetransTimeoutMs(durationMs, env)
    const deadline = new AbortController()
    timer = setTimeout(() => deadline.abort(new DOMException("Diarization timed out", "TimeoutError")), timeoutMs)
    const signal = deps.signal === undefined ? deadline.signal : AbortSignal.any([deadline.signal, deps.signal])
    attemptSignal = signal
    const audioPath = join(directory, "diarization.flac")
    stage = "normalize"
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y", ...MEDIA_INPUT_RESTRICTIONS, "-i", inputPath,
      "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-map_metadata", "-1",
      "-c:a", "flac", audioPath,
    ], { signal, timeoutMs })
    signal.throwIfAborted()
    stage = "upload"
    const result = await store.withAudio(audioPath, {
      signal, expiresInSeconds: Math.ceil(timeoutMs / 1000) + 60,
    }, (audioUrl) => {
      stage = "filetrans"
      return (deps.transcribe ?? transcribeFileAudio)({ audioUrl, durationMs, env, signal, timeoutMs, ...(deps.asr_hints === undefined ? {} : { asr_hints: deps.asr_hints }) })
    })
    signal.throwIfAborted()
    // Partial labels are useful, but an entirely unlabelled result is not diarized.
    // Return no result so the caller runs sync ASR; count this via the usual fallback event.
    if (!result.segments.some(segment => segment.speaker)) return fallback("failed", "other", { sub_reason: "speaker_id" })
    return { diarization: { status: "done" }, result }
  } catch (error) {
    deps.signal?.throwIfAborted()
    // Never print provider errors, presigned URLs, credentials or transcript text.
    return fallback("failed", diarizationFailureReason(attemptSignal?.aborted ? attemptSignal.reason : error), error instanceof DiarizationError ? error.diagnostic : { sub_reason: stage })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    store?.close()
  }
}
