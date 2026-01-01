import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"

import { filetransTimeoutMs, tryDiarizedTranscription } from "./asr-diarization.js"
import { MEDIA_INPUT_RESTRICTIONS } from "./ffmpeg-input.js"
import { transcribeFileAudio } from "./dashscope-filetrans.js"
import { RawAsrSchema } from "../adapters/recognition-schemas/asr.js"
import type { RecognitionAudioStore } from "../object-store/recognition-audio.js"
import type { ToolRunner } from "./dashscope-media.js"
import { readRecognitionFallbackEvents } from "./usage-file.js"

const env = { MIRABASE_ASR_DIARIZATION_ENABLED: "1", DASHSCOPE_API_KEY: "fake-key" }
const result = { text: "Hello", segments: [{ id: "segment-1", start_ms: 120, end_ms: 840, text: "Hello", speaker: "spk1", words: [] }] }

afterEach(() => vi.useRealTimers())

function fixture(duration = "600") {
  const events: string[] = []
  const close = vi.fn()
  const store: RecognitionAudioStore = {
    close,
    withAudio: vi.fn(async (_path, _options, use) => {
      events.push("upload")
      try { return await use("https://bucket.example.test/audio?signature=secret") }
      finally { events.push("delete") }
    }),
  }
  const run = vi.fn<ToolRunner>(async (tool) => tool === "ffprobe" ? duration : "")
  const createStore = vi.fn(() => store)
  const transcribe = vi.fn(async () => { events.push("transcribe"); return result })
  const warn = vi.fn()
  return { deps: { env, run, createStore, transcribe, warn }, events, close, store }
}

test.each([{}, { MIRABASE_ASR_DIARIZATION_ENABLED: "0" }, { MIRABASE_ASR_DIARIZATION_ENABLED: "true" }])("unconfigured or off bypasses upload and preserves sync path: %j", async (overrides) => {
  const { deps } = fixture()
  await expect(tryDiarizedTranscription("input.mov", "/tmp", { ...deps, env: overrides })).resolves.toEqual({ diarization: { status: "disabled" } })
  expect(deps.createStore).not.toHaveBeenCalled()
  expect(deps.transcribe).not.toHaveBeenCalled()
})

test("missing URL storage bypasses diarization before normalization", async () => {
  const { deps } = fixture()
  await expect(tryDiarizedTranscription("input.wav", "/tmp", { ...deps, createStore: () => undefined })).resolves.toEqual({ diarization: { status: "skipped", reason_code: "object_store_missing" } })
  expect(deps.run).not.toHaveBeenCalled()
})

test("one whole normalized first audio track reaches filetrans with a bounded signed URL", async () => {
  const { deps, events, close, store } = fixture()
  await expect(tryDiarizedTranscription("input.mov", "/tmp", deps)).resolves.toEqual({ result, diarization: { status: "done" } })
  expect(deps.run.mock.calls[1]?.[1]).toEqual([
    "-hide_banner", "-loglevel", "error", "-y", ...MEDIA_INPUT_RESTRICTIONS, "-i", "input.mov", "-map", "0:a:0",
    "-vn", "-ac", "1", "-ar", "16000", "-map_metadata", "-1", "-c:a", "flac", "/tmp/diarization.flac",
  ])
  expect(store.withAudio).toHaveBeenCalledWith("/tmp/diarization.flac", expect.objectContaining({ expiresInSeconds: 360 }), expect.any(Function))
  expect(deps.transcribe).toHaveBeenCalledWith(expect.objectContaining({ durationMs: 600_000, timeoutMs: 300_000, env }))
  expect(events).toEqual(["upload", "transcribe", "delete"])
  expect(close).toHaveBeenCalledOnce()
})

test.each(["7201", "NaN", "0", ""])("unsupported duration %s retains sync availability", async (duration) => {
  const { deps, close } = fixture(duration)
  await expect(tryDiarizedTranscription("input.wav", "/tmp", deps)).resolves.toEqual({ diarization: { status: "skipped", reason_code: "unsupported_input" } })
  expect(deps.transcribe).not.toHaveBeenCalled()
  expect(deps.run).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

test.each(["probe", "normalize", "upload", "filetrans"])("%s failure returns fallback without leaking private provider data", async (phase) => {
  const { deps, store, close } = fixture()
  const error = new Error("https://signed.example.test/?secret=fake-key private transcript")
  if (phase === "probe") deps.run.mockRejectedValue(error)
  if (phase === "normalize") deps.run.mockImplementation(async (tool) => { if (tool === "ffprobe") return "600"; throw error })
  if (phase === "upload") vi.mocked(store.withAudio).mockRejectedValue(error)
  if (phase === "filetrans") deps.transcribe.mockRejectedValue(error)
  await expect(tryDiarizedTranscription("input.wav", "/tmp", deps)).resolves.toEqual({ diarization: { status: "failed", reason_code: "other" } })
  expect(deps.warn).toHaveBeenCalledWith(`Mirabase diarization unavailable; using sync transcription reason_code=other sub_reason=${phase}`)
  expect(close).toHaveBeenCalledOnce()
})

test.each([false, true])("optional attempt timeout survives wrapped tool errors (%s)", async (wrapped) => {
  vi.useFakeTimers()
  const { deps, close } = fixture()
  deps.run.mockImplementation(async (tool, _args, options) => {
    if (tool === "ffprobe") return "60"
    return await new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(wrapped ? new Error("ffmpeg failed", { cause: options.signal?.reason }) : options.signal?.reason), { once: true }))
  })
  const pending = tryDiarizedTranscription("input.wav", "/tmp", { ...deps, env: { ...env, MIRABASE_ASR_FILETRANS_TIMEOUT_MS: "50" } })
  await vi.advanceTimersByTimeAsync(50)
  await expect(pending).resolves.toEqual({ diarization: { status: "failed", reason_code: "timeout" } })
  expect(close).toHaveBeenCalledOnce()
  expect(deps.transcribe).not.toHaveBeenCalled()
})

test("probe timeout reports timeout even when the tool wraps the abort", async () => {
  vi.useFakeTimers()
  const { deps } = fixture()
  deps.run.mockImplementation(async (_tool, _args, options) => await new Promise((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(new Error("ffprobe failed", { cause: options.signal?.reason })), { once: true })
  }))
  const pending = tryDiarizedTranscription("input.wav", "/tmp", deps)
  await vi.advanceTimersByTimeAsync(30_000)
  await expect(pending).resolves.toEqual({ diarization: { status: "failed", reason_code: "timeout" } })
  expect(deps.transcribe).not.toHaveBeenCalled()
})

test("job cancellation during polling deletes scratch audio and never falls back", async () => {
  const { deps, events, close } = fixture()
  const controller = new AbortController()
  deps.transcribe.mockImplementation(async () => {
    controller.abort(new DOMException("job cancelled", "AbortError"))
    throw controller.signal.reason
  })
  await expect(tryDiarizedTranscription("input.wav", "/tmp", { ...deps, signal: controller.signal })).rejects.toThrow("job cancelled")
  expect(events).toEqual(["upload", "delete"])
  expect(deps.warn).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledOnce()
})

test("already cancelled work starts nothing", async () => {
  const { deps } = fixture()
  await expect(tryDiarizedTranscription("input.wav", "/tmp", { ...deps, signal: AbortSignal.abort(new Error("cancel")) })).rejects.toThrow("cancel")
  expect(deps.createStore).not.toHaveBeenCalled()
})

test("default timeout and explicit timeout reserve existing host budget", () => {
  expect(filetransTimeoutMs(60_000, {})).toBe(200_000)
  expect(filetransTimeoutMs(7_200_000, {})).toBe(600_000)
  expect(filetransTimeoutMs(7_200_000, { MIRABASE_ASR_FILETRANS_TIMEOUT_MS: "99999999" })).toBe(1_800_000)
  expect(filetransTimeoutMs(60_000, { MIRABASE_ASR_FILETRANS_TIMEOUT_MS: "1000" })).toBe(1000)
  expect(() => filetransTimeoutMs(60_000, { MIRABASE_ASR_FILETRANS_TIMEOUT_MS: "wat" })).toThrow("timeout")
})


test("enabled without credentials reports filetrans_unavailable", async () => {
  const { deps } = fixture()
  await expect(tryDiarizedTranscription("input.wav", "/tmp", { ...deps, env: { MIRABASE_ASR_DIARIZATION_ENABLED: "1" } }))
    .resolves.toEqual({ diarization: { status: "skipped", reason_code: "filetrans_unavailable" } })
})

test("subsecond audio explicitly skips filetrans", async () => {
  const { deps } = fixture("0.8")
  await expect(tryDiarizedTranscription("input.wav", "/tmp", deps))
    .resolves.toEqual({ diarization: { status: "skipped", reason_code: "too_short" } })
  expect(deps.transcribe).not.toHaveBeenCalled()
})


test("filetrans without any speaker labels falls back and records the failure", async () => {
  const { deps, close } = fixture()
  const withoutSpeaker = { text: "Hello", segments: [{ id: "s1", start_ms: 0, end_ms: 900, text: "Hello", words: [] }] }
  const directory = await mkdtemp(join(tmpdir(), "diarization-no-speakers-"))
  const usagePath = join(directory, "usage.jsonl")
  try {
    await expect(tryDiarizedTranscription("input.wav", directory, {
      ...deps, env: { ...env, MIRABASE_PROVIDER_USAGE_FILE: usagePath }, transcribe: async () => withoutSpeaker,
    })).resolves.toEqual({ diarization: { status: "failed", reason_code: "other" } })
    expect(await readRecognitionFallbackEvents(usagePath)).toEqual([{ reason_code: "other", sub_reason: "speaker_id" }])
    expect(deps.warn).toHaveBeenCalledExactlyOnceWith("Mirabase diarization unavailable; using sync transcription reason_code=other sub_reason=speaker_id")
    expect(close).toHaveBeenCalledOnce()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

// Synthetic 3.1 filetrans-shaped responses, with realistic interruptions and word timing.
// The HTTP adapter and optional-attempt orchestrator both run; no live provider is used.
function filetransPayload() {
  return {
    file_url: "https://private.example.test/recording?signature=secret",
    properties: { audio_format: "flac", channels: [0], original_sampling_rate: 16000 },
    transcripts: [{
      channel_id: 0, text: "我们先看一下方案。嗯，可以。那就按这个推进。",
      sentences: [
        { begin_time: 120, end_time: 1900, text: "我们先看一下方案。", speaker_id: 9 as number | undefined,
          words: [{ begin_time: 120, end_time: 900, text: "我们先看一下", punctuation: "" }, { begin_time: 900, end_time: 1900, text: "方案", punctuation: "。" }] },
        { begin_time: 2100, end_time: 2700, text: "嗯，可以。", speaker_id: 2 as number | undefined,
          words: [{ begin_time: 2100, end_time: 2200, text: "嗯", punctuation: "，" }, { begin_time: 2200, end_time: 2700, text: "可以", punctuation: "。" }] },
        { begin_time: 2800, end_time: 4200, text: "那就按这个推进。", speaker_id: 9 as number | undefined,
          words: [{ begin_time: 2800, end_time: 4200, text: "那就按这个推进", punctuation: "。" }] },
      ],
    }],
  }
}

function providerResponses(...bodies: unknown[]) {
  let index = 0
  return vi.fn(async () => {
    if (index >= bodies.length) throw new Error("Unexpected request")
    return new Response(JSON.stringify(bodies[index++]))
  })
}

const taskPending = { output: { task_id: "task-recording-23min", task_status: "PENDING" } }
const taskSucceeded = { output: { task_status: "SUCCEEDED", results: [{ subtask_status: "SUCCEEDED", transcription_url: "https://result.oss-ap-southeast-1.aliyuncs.com/transcript.json?Signature=secret" }] } }

test.each(["overlap", "fully covered turn", "zero-length words", "missing speaker_id"])("3.1 payload with %s completes with two speakers and preserves every sentence", async (scenario) => {
  const payload = filetransPayload()
  const sentences = payload.transcripts[0]!.sentences
  if (scenario === "overlap" || scenario === "fully covered turn") {
    sentences[1]!.begin_time = 1700
    sentences[1]!.words[0]!.begin_time = 1700
    if (scenario === "fully covered turn") sentences[0]!.end_time = 3000
  }
  if (scenario === "zero-length words") {
    sentences[1]!.words[0]!.end_time = 2100
    sentences[1]!.words.push({ begin_time: 2700, end_time: 2700, text: " ", punctuation: "。" })
  }
  if (scenario === "missing speaker_id") sentences[2]!.speaker_id = undefined
  const fetchImpl = providerResponses(taskPending, taskSucceeded, payload)
  const { deps } = fixture("1380")
  const output = await tryDiarizedTranscription("recording.m4a", "/tmp", {
    ...deps, transcribe: options => transcribeFileAudio({ ...options, fetchImpl, pollIntervalMs: 0 }),
  })
  expect(output.diarization).toEqual({ status: "done" })
  expect(output.result?.text).toBe(payload.transcripts[0]!.text)
  const segments = output.result!.segments
  expect(segments.map(segment => segment.text)).toEqual(sentences.map(sentence => sentence.text))
  expect(new Set(segments.flatMap(segment => segment.speaker === undefined ? [] : [segment.speaker]))).toEqual(new Set(["spk1", "spk2"]))
  expect(RawAsrSchema.safeParse({ segments }).success).toBe(true)
  if (scenario === "overlap" || scenario === "fully covered turn") {
    expect(segments[0]?.end_ms).toBe(1700)
    expect(segments[1]).toMatchObject({ start_ms: 1700, end_ms: 2700, speaker: "spk2" })
  }
  if (scenario === "zero-length words") {
    expect(segments[1]?.words).toHaveLength(2)
    expect(segments[1]?.words[0]).toEqual({ text: "嗯，", start_ms: 2100, end_ms: 2101 })
  }
  if (scenario === "missing speaker_id") expect(segments[2]).not.toHaveProperty("speaker")
  expect(deps.warn).not.toHaveBeenCalled()
  expect(fetchImpl).toHaveBeenCalledTimes(3)
})

test.each(["request", "task", "subtask"])("%s failure logs an unknown provider machine code while public reason remains other", async (phase) => {
  const { deps } = fixture()
  const failure = { code: "InvalidFile.DownloadFailed", message: "private transcript https://private.example.test/?secret=fake-key" }
  const fetchImpl = phase === "request"
    ? vi.fn(async () => new Response(JSON.stringify(failure), { status: 400 }))
    : providerResponses(taskPending, { output: phase === "task"
      ? { ...failure, task_status: "FAILED" }
      : { task_status: "SUCCEEDED", results: [{ ...failure, subtask_status: "FAILED" }] } })
  const output = await tryDiarizedTranscription("input.m4a", "/tmp", {
    ...deps, transcribe: options => transcribeFileAudio({ ...options, fetchImpl, pollIntervalMs: 0 }),
  })
  expect(output).toEqual({ diarization: { status: "failed", reason_code: "other" } })
  expect(deps.warn).toHaveBeenCalledExactlyOnceWith(`Mirabase diarization unavailable; using sync transcription reason_code=other sub_reason=${phase}_failed provider_code=InvalidFile.DownloadFailed`)
})

test("irreparable timeline failure logs the failed check without transcript or URL", async () => {
  const { deps } = fixture()
  const payload = filetransPayload()
  payload.transcripts[0]!.sentences[0]!.begin_time = -1
  const fetchImpl = providerResponses(taskPending, taskSucceeded, payload)
  expect(await tryDiarizedTranscription("input.m4a", "/tmp", {
    ...deps, transcribe: options => transcribeFileAudio({ ...options, fetchImpl, pollIntervalMs: 0 }),
  })).toEqual({ diarization: { status: "failed", reason_code: "other" } })
  expect(deps.warn).toHaveBeenCalledExactlyOnceWith("Mirabase diarization unavailable; using sync transcription reason_code=other sub_reason=sentence_timestamps")
})
