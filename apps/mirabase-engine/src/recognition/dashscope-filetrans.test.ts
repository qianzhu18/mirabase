import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { RawAsrSchema } from "../adapters/recognition-schemas/asr.js"
import { DEFAULT_FILETRANS_MODEL, mapFiletransResult, transcribeFileAudio } from "./dashscope-filetrans.js"
import { readRecognitionUsage } from "./usage-file.js"

const KEY_ENV = { DASHSCOPE_API_KEY: "private-test-key" }
const AUDIO_URL = "https://private-bucket.s3.ap-southeast-1.amazonaws.com/normalized.flac?X-Amz-Signature=private-audio-signature"
const RESULT_URL = "https://dashscope-result-sg.oss-ap-southeast-1.aliyuncs.com/result.json?Signature=private-result-signature"
const pending = { output: { task_id: "task-123", task_status: "PENDING" } }
const succeeded = {
  output: { task_id: "task-123", task_status: "SUCCEEDED", results: [{ subtask_status: "SUCCEEDED", transcription_url: RESULT_URL }] },
  usage: { duration: 3.25, input_tokens: 20, output_tokens: 6, total_tokens: 26 },
}
const sentence = (speaker_id: number, begin_time: number, end_time: number, text: string) => ({
  begin_time, end_time, text, speaker_id,
  words: [{ begin_time, end_time, text: text.slice(0, -1), punctuation: text.slice(-1) }],
})
const transcript = {
  transcripts: [{
    channel_id: 0, text: "Hello. Yes! Again.",
    sentences: [sentence(9, 120, 900, "Hello."), sentence(2, 1020, 1800, "Yes!"), sentence(9, 2100, 2999.5, "Again.")],
  }],
}

function responses(...bodies: unknown[]) {
  let index = 0
  return vi.fn(async (_input: string | URL, _init?: RequestInit): Promise<Response> => {
    if (index >= bodies.length) throw new Error("Unexpected extra request")
    return new Response(JSON.stringify(bodies[index++]))
  })
}

function abortingFetch(_input: string | URL, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (signal === null || signal === undefined) throw new Error("Expected signal")
    signal.throwIfAborted()
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

describe("DashScope async file transcription", () => {
  let directory: string
  let usagePath: string
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "filetrans-test-"))
    usagePath = join(directory, "usage.jsonl")
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })
  const options = () => ({ audioUrl: AUDIO_URL, durationMs: 4_000, env: { ...KEY_ENV, MIRABASE_PROVIDER_USAGE_FILE: usagePath }, pollIntervalMs: 0 })

  test("submits exactly one URL and always includes diarization parameters and async header", async () => {
    const fetchImpl = responses(pending, succeeded, transcript)
    await transcribeFileAudio({ ...options(), fetchImpl })
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe("https://dashscope-intl.aliyuncs.com/api/v1/services/audio/asr/transcription")
    expect(init?.method).toBe("POST")
    expect(init?.headers).toEqual({ authorization: "Bearer private-test-key", "content-type": "application/json", "X-DashScope-Async": "enable" })
    expect(JSON.parse(String(init?.body))).toEqual({
      model: DEFAULT_FILETRANS_MODEL, input: { file_urls: [AUDIO_URL] }, parameters: { diarization_enabled: true, channel_id: [0] },
    })
    expect(fetchImpl.mock.calls.filter(([, request]) => request?.method === "POST")).toHaveLength(1)
  })

  test.each([
    [401, undefined, "filetrans_unavailable"], [403, undefined, "filetrans_unavailable"],
    [404, undefined, "filetrans_unavailable"], [503, undefined, "filetrans_unavailable"],
    [408, undefined, "timeout"], [504, undefined, "timeout"],
    [429, undefined, "quota"], [402, undefined, "quota"],
    [400, "AudioTooShort", "too_short"], [400, "UNSUPPORTED_FORMAT", "unsupported_input"],
    [400, "unknown", "other"],
  ])("HTTP %s %s maps to safe %s", async (status, code, reason) => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ code, message: AUDIO_URL }), { status: Number(status) }))
    const error = await transcribeFileAudio({ ...options(), fetchImpl }).catch((e: unknown) => e)
    expect(error).toMatchObject({ reason })
    expect(String(error)).not.toContain(AUDIO_URL)
  })

  test.each([
    ["AudioTooShort", "too_short"], ["UNSUPPORTED_FORMAT", "unsupported_input"],
    ["Throttling.RateQuota", "quota"], ["Timeout", "timeout"],
    ["ModelNotFound", "filetrans_unavailable"], ["unknown", "other"],
  ])("failed subtask %s maps to %s without message leakage", async (code, reason) => {
    const fetchImpl = responses(pending, { output: { task_status: "SUCCEEDED", results: [{ subtask_status: "FAILED", code, message: AUDIO_URL }] } })
    const error = await transcribeFileAudio({ ...options(), fetchImpl }).catch((e: unknown) => e)
    expect(error).toMatchObject({ reason })
    expect(String(error)).not.toContain(AUDIO_URL)
  })

  test("language and hotwords reach filetrans; an identical vocabulary is reused on disk", async () => {
    const fetchImpl = responses(
      { output: { vocabulary_id: "vocab-mirabase-test" } }, { output: { status: "OK" } },
      pending, succeeded, transcript, pending, succeeded, transcript,
    )
    const input = { ...options(), env: { ...options().env, MIRABASE_ASR_VOCABULARY_CACHE_DIR: join(directory, "vocab") }, fetchImpl }
    await transcribeFileAudio({ ...input, asr_hints: { language: "zh", vocabulary: ["Mirabase", "小王"] } })
    await transcribeFileAudio({ ...input, asr_hints: { language: "en", vocabulary: ["小王", "Mirabase", "Mirabase"] } })
    const posts = fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)))
    expect(posts[0]).toEqual({ model: "speech-biasing", input: { action: "create_vocabulary", target_model: DEFAULT_FILETRANS_MODEL, prefix: "mirabase", vocabulary: [{ text: "Mirabase", weight: 4 }, { text: "小王", weight: 4 }] } })
    expect(posts.filter(p => p.input?.action === "create_vocabulary")).toHaveLength(1)
    expect(posts.filter(p => p.model === DEFAULT_FILETRANS_MODEL).map(p => p.parameters)).toEqual([
      { diarization_enabled: true, channel_id: [0], language_hints: ["zh"], vocabulary_id: "vocab-mirabase-test" },
      { diarization_enabled: true, channel_id: [0], language_hints: ["en"], vocabulary_id: "vocab-mirabase-test" },
    ])
  })

  test("corrupt vocabulary cache is replaced rather than making every later request fail", async () => {
    const cacheDir = join(directory, "vocab")
    const input = { ...options(), env: { ...options().env, MIRABASE_ASR_VOCABULARY_CACHE_DIR: cacheDir }, asr_hints: { vocabulary: ["Mirabase"] } }
    await transcribeFileAudio({ ...input, fetchImpl: responses({ output: { vocabulary_id: "vocab-first" } }, { output: { status: "OK" } }, pending, succeeded, transcript) })
    const name = (await readdir(cacheDir)).find(name => name.endsWith(".json"))!
    await writeFile(join(cacheDir, name), "broken JSON")
    const fetchImpl = responses({ output: { vocabulary_id: "vocab-second" } }, { output: { status: "OK" } }, pending, succeeded, transcript)
    await expect(transcribeFileAudio({ ...input, fetchImpl })).resolves.toMatchObject({ text: "Hello. Yes! Again." })
  })

  test("a rejected cached vocabulary is recreated on the next transcription", async () => {
    const input = { ...options(), env: { ...options().env, MIRABASE_ASR_VOCABULARY_CACHE_DIR: join(directory, "vocab") }, asr_hints: { vocabulary: ["Mirabase"] } }
    await transcribeFileAudio({ ...input, fetchImpl: responses({ output: { vocabulary_id: "vocab-first" } }, { output: { status: "OK" } }, pending, succeeded, transcript) })
    await expect(transcribeFileAudio({ ...input, fetchImpl: async () => new Response(JSON.stringify({ code: "InvalidVocabularyId", message: AUDIO_URL }), { status: 400 }) })).rejects.toThrow()
    const fetchImpl = responses({ output: { vocabulary_id: "vocab-second" } }, { output: { status: "OK" } }, pending, succeeded, transcript)
    await expect(transcribeFileAudio({ ...input, fetchImpl })).resolves.toMatchObject({ text: "Hello. Yes! Again." })
  })

  test("vocabulary deployment is awaited before filetrans starts", async () => {
    const input = { ...options(), env: { ...options().env, MIRABASE_ASR_VOCABULARY_CACHE_DIR: join(directory, "vocab") }, asr_hints: { vocabulary: ["Mirabase"] } }
    const fetchImpl = responses({ output: { vocabulary_id: "vocab-test" } }, { output: { status: "DEPLOYING" } }, { output: { status: "OK" } }, pending, succeeded, transcript)
    await expect(transcribeFileAudio({ ...input, fetchImpl })).resolves.toMatchObject({ text: "Hello. Yes! Again." })
  })

  test("concurrent transcriptions share one vocabulary; credentials and model isolate reuse", async () => {
    let created = 0
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (body?.input?.action === "create_vocabulary") return new Response(JSON.stringify({ output: { vocabulary_id: `vocab-${++created}` } }))
      if (body?.input?.action === "query_vocabulary") return new Response(JSON.stringify({ output: { status: "OK" } }))
      if (String(url).endsWith("/transcription")) return new Response(JSON.stringify(pending))
      if (String(url).includes("/tasks/")) return new Response(JSON.stringify(succeeded))
      return new Response(JSON.stringify(transcript))
    })
    const input = { ...options(), env: { ...options().env, MIRABASE_ASR_VOCABULARY_CACHE_DIR: join(directory, "vocab") }, asr_hints: { vocabulary: ["Mirabase"] }, fetchImpl }
    await Promise.all([transcribeFileAudio(input), transcribeFileAudio(input)])
    expect(created).toBe(1)
    await transcribeFileAudio({ ...input, env: { ...input.env, DASHSCOPE_API_KEY: "another-key" } })
    await transcribeFileAudio({ ...input, env: { ...input.env, MIRABASE_ASR_FILETRANS_MODEL: "fun-asr" } })
    await transcribeFileAudio({ ...input, env: { ...input.env, DASHSCOPE_WORKSPACE_ID: "another-workspace" } })
    expect(created).toBe(4)
  })

  test("supports the configured model and workspace endpoint", async () => {
    const fetchImpl = responses(pending, succeeded, transcript)
    await transcribeFileAudio({ ...options(), env: { ...options().env, MIRABASE_ASR_FILETRANS_MODEL: "fun-asr", DASHSCOPE_WORKSPACE_ID: "workspace-1" }, fetchImpl })
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain("workspace-1.ap-southeast-1.maas.aliyuncs.com/api/v1")
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).model).toBe("fun-asr")
    expect((await readRecognitionUsage(usagePath))[0]?.model).toBe("fun-asr")
  })

  test("polls until success and downloads result without provider authorization or redirects", async () => {
    const fetchImpl = responses(pending, { output: { task_status: "RUNNING" } }, succeeded, transcript)
    const result = await transcribeFileAudio({ ...options(), fetchImpl })
    expect(result.segments).toHaveLength(3)
    expect(fetchImpl.mock.calls[1]?.[0]).toBe("https://dashscope-intl.aliyuncs.com/api/v1/tasks/task-123")
    expect(fetchImpl.mock.calls[2]?.[0]).toBe(fetchImpl.mock.calls[1]?.[0])
    expect(fetchImpl.mock.calls[3]?.[0]).toBe(RESULT_URL)
    expect(fetchImpl.mock.calls[3]?.[1]?.headers).toBeUndefined()
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(init?.redirect).toBe("error")
    }
    expect(await readRecognitionUsage(usagePath)).toEqual([{
      stage: "asr", provider: "dashscope", model: DEFAULT_FILETRANS_MODEL,
      unit: "seconds", units: 3.25, inputTokens: 20, outputTokens: 6, totalTokens: 26,
      estimated: false, outcome: "ok", latencyMs: expect.any(Number),
    }])
  })

  test("failed subtask cannot be mistaken for overall success; usage remains recorded", async () => {
    const fetchImpl = responses(pending, { ...succeeded, output: { task_status: "SUCCEEDED", results: [{ subtask_status: "FAILED", message: AUDIO_URL }] } })
    await expect(transcribeFileAudio({ ...options(), fetchImpl })).rejects.toThrow("subtask failed")
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(await readRecognitionUsage(usagePath)).toMatchObject([{ units: 3.25, outcome: "error" }])
  })

  test.each(["FAILED", "CANCELED", "UNKNOWN", undefined])("stops on failed or unknown terminal status %s", async (task_status) => {
    const fetchImpl = responses(pending, { output: { task_status } })
    await expect(transcribeFileAudio({ ...options(), fetchImpl })).rejects.toThrow("task failed")
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const usage = await readRecognitionUsage(usagePath)
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ outcome: "error", estimated: false })
    expect(usage[0]?.units).toBeUndefined()
  })

  test("aborts a poll in flight without another request", async () => {
    const controller = new AbortController()
    let calls = 0
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (++calls === 1) return new Response(JSON.stringify(pending))
      const request = abortingFetch(url, init)
      controller.abort(new DOMException("Job canceled", "AbortError"))
      return request
    })
    await expect(transcribeFileAudio({ ...options(), signal: controller.signal, fetchImpl })).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(await readRecognitionUsage(usagePath)).toMatchObject([{ outcome: "error" }])
    // The task was created but not observed to finish: the provider may still bill, so it is not marked `unbilled` and
    // the reservation settles at the full duration.
    expect((await readRecognitionUsage(usagePath))[0]?.unbilled).toBeUndefined()
  })

  test("aborts polling sleep immediately", async () => {
    const controller = new AbortController()
    const fetchImpl = vi.fn(async () => {
      setTimeout(() => controller.abort(new DOMException("Job canceled", "AbortError")), 5)
      return new Response(JSON.stringify(pending))
    })
    await expect(transcribeFileAudio({ ...options(), pollIntervalMs: 10_000, signal: controller.signal, fetchImpl })).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test("an already canceled job makes no request or usage record", async () => {
    const fetchImpl = responses()
    await expect(transcribeFileAudio({ ...options(), signal: AbortSignal.abort(new DOMException("Canceled", "AbortError")), fetchImpl })).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(await readRecognitionUsage(usagePath)).toEqual([])
  })

  test.each(["fetch", "sleep"])("enforces the whole-task timeout during %s", async (phase) => {
    const fetchImpl = phase === "fetch" ? vi.fn(abortingFetch) : responses(pending)
    await expect(transcribeFileAudio({ ...options(), timeoutMs: 10, pollIntervalMs: 10_000, fetchImpl })).rejects.toMatchObject({ name: "TimeoutError" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect((await readRecognitionUsage(usagePath))[0]?.units).toBeUndefined()
  })

  test("does not resubmit ambiguous network failures or leak signed URLs and keys", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error(`secret ${AUDIO_URL} ${KEY_ENV.DASHSCOPE_API_KEY}`) })
    const error = await transcribeFileAudio({ ...options(), fetchImpl }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe("DashScope file transcription request failed (network or invalid JSON)")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect((await readRecognitionUsage(usagePath))[0]?.units).toBeUndefined()
    // Connection failure: the submission may have reached the provider, so it is not confirmed unbilled.
    expect((await readRecognitionUsage(usagePath))[0]?.unbilled).toBeUndefined()
  })

  test("HTTP failures expose status only", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ message: `${AUDIO_URL} ${KEY_ENV.DASHSCOPE_API_KEY}` }), { status: 429 }))
    await expect(transcribeFileAudio({ ...options(), fetchImpl })).rejects.toThrow("request failed (429)")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // The submission was refused and no task was created: confirmed unbilled.
    expect((await readRecognitionUsage(usagePath))[0]?.unbilled).toBe(true)
  })

  test("download or malformed-result failure retains observed usage for the billed task", async () => {
    const fetchImpl = responses(pending, succeeded, { transcripts: [] })
    await expect(transcribeFileAudio({ ...options(), fetchImpl })).rejects.toThrow("invalid timeline")
    expect(await readRecognitionUsage(usagePath)).toMatchObject([{ units: 3.25, inputTokens: 20, outcome: "error" }])
  })

  test("success without usage does not invent a full-recording charge", async () => {
    const fetchImpl = responses(pending, { output: succeeded.output }, transcript)
    await transcribeFileAudio({ ...options(), fetchImpl })
    const usage = await readRecognitionUsage(usagePath)
    expect(usage).toHaveLength(1)
    expect(usage[0]?.units).toBeUndefined()
    expect(usage[0]?.outcome).toBe("ok")
  })

  test.each(["http://host.invalid/result", "https://127.0.0.1/result", "https://attacker.invalid/result", "https://user:password@bucket.aliyuncs.com/result"])("rejects an unsafe result URL %s without fetching it", async (transcription_url) => {
    const fetchImpl = responses(pending, { output: { ...succeeded.output, results: [{ subtask_status: "SUCCEEDED", transcription_url }] } })
    await expect(transcribeFileAudio({ ...options(), fetchImpl })).rejects.toThrow(/URL|storage/)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe("file transcription result mapping", () => {
  test("a long turn cannot push covered cross-speaker turns past their provider windows", () => {
    const sentences = [
      sentence(9, 0, 60_000, "Long turn."),
      sentence(2, 10_000, 20_000, "First interruption."),
      sentence(2, 25_000, 30_000, "Second interruption."),
      sentence(2, 40_000, 45_000, "Third interruption."),
    ]
    const result = mapFiletransResult({ transcripts: [{ sentences }] })
    expect(result.segments.map(segment => segment.text)).toEqual(sentences.map(turn => turn.text))
    for (const [index, segment] of result.segments.entries()) {
      const original = sentences[index]!
      expect(segment.start_ms).toBeGreaterThanOrEqual(original.begin_time)
      expect(segment.start_ms).toBeLessThanOrEqual(original.end_time)
      expect(segment.end_ms - segment.start_ms).toBeGreaterThan(1)
      if (index > 0) {
        expect(segment).toMatchObject({ start_ms: original.begin_time, end_ms: original.end_time, speaker: "spk2" })
        expect(segment.words).toEqual([{ text: original.text, start_ms: original.begin_time, end_ms: original.end_time }])
      }
    }
    // The host contract forbids overlap: truncate the earlier turn, never delay the interruptions.
    expect(result.segments[0]?.end_ms).toBe(10_000)
    expect(RawAsrSchema.safeParse({ segments: result.segments }).success).toBe(true)
  })

  test("maps speaker ids in first-appearance order, retaining sentence and word timing and punctuation", () => {
    const result = mapFiletransResult(transcript)
    expect(result.text).toBe("Hello. Yes! Again.")
    expect(result.segments).toEqual([
      { id: "segment-1", start_ms: 120, end_ms: 900, text: "Hello.", speaker: "spk1", words: [{ text: "Hello.", start_ms: 120, end_ms: 900 }] },
      { id: "segment-2", start_ms: 1020, end_ms: 1800, text: "Yes!", speaker: "spk2", words: [{ text: "Yes!", start_ms: 1020, end_ms: 1800 }] },
      { id: "segment-3", start_ms: 2100, end_ms: 2999.5, text: "Again.", speaker: "spk1", words: [{ text: "Again.", start_ms: 2100, end_ms: 2999.5 }] },
    ])
    expect(RawAsrSchema.safeParse({ segments: result.segments }).success).toBe(true)
    expect(mapFiletransResult({ transcripts: [{ sentences: [sentence(2, 0, 10, "New.")] }] }).segments[0]?.speaker).toBe("spk1")
  })

  test("accepts missing speaker ids and empty word arrays without inventing either", () => {
    expect(mapFiletransResult({ transcripts: [{ sentences: [{ begin_time: 0, end_time: 100, text: "Text.", words: [] }] }] }).segments[0])
      .toEqual({ id: "segment-1", start_ms: 0, end_ms: 100, text: "Text.", words: [] })
  })

  test("accepts an explicit no-speech result", () => {
    expect(mapFiletransResult({ transcripts: [{ text: "", sentences: [] }] })).toEqual({ text: "", segments: [] })
  })

  test.each([
    {}, { transcripts: [] }, { transcripts: [{ text: "Lost transcript", sentences: [] }] },
    { transcripts: [{ sentences: [sentence(-1, 0, 100, "No.")] }] },
    { transcripts: [{ sentences: [sentence(0, 200, 100, "No.")] }] },
    { transcripts: [{ sentences: [{ ...sentence(0, 0, 100, "No."), words: [{ begin_time: 20, end_time: 10, text: "No" }] }] }] },
    { transcripts: [{ sentences: [{ ...sentence(0, 0, 100, "No."), words: undefined }] }] },
  ])("rejects malformed results instead of silently losing transcript parts", (body) => {
    expect(() => mapFiletransResult(body)).toThrow("invalid timeline")
  })
})
