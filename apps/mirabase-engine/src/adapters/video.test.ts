import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test, vi } from "vitest"

import { PermanentProcessingError, type FilePayload } from "@mirabase/document-parsing"
import { ingestVideo, MAX_VIDEO_AUDIO_BYTES, MAX_VIDEO_BYTES, probeVideoFile, type VideoFile, type VideoToolRunner } from "./video.js"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    mkdtemp: vi.fn(actual.mkdtemp),
    readFile: vi.fn((...args: Parameters<typeof actual.readFile>) => {
      if (typeof args[0] === "string" && args[0].endsWith("/original.mp4")) throw new Error("original video must never be buffered")
      return actual.readFile(...args)
    }),
  }
})

const inputDirectories: string[] = []
afterEach(async () => {
  await Promise.all(inputDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
  vi.clearAllMocks()
})

async function inputFile(byteLength = 1): Promise<VideoFile> {
  const directory = await mkdtemp(join(tmpdir(), "mirabase-video-test-"))
  inputDirectories.push(directory)
  const path = join(directory, "original.mp4")
  await writeFile(path, new Uint8Array(Math.min(byteLength, 1)))
  if (byteLength > 1) await truncate(path, byteLength)
  return { path, byteLength, filename: "lesson.mp4", mime: "video/mp4" }
}

async function expectAudioTempRemoved(): Promise<void> {
  const createTemp = vi.mocked(mkdtemp)
  const created = createTemp.mock.calls.map((call, index) => ({ call, result: createTemp.mock.results[index] }))
    .filter(({ call }) => typeof call[0] === "string" && call[0].endsWith("/mirabase-video-"))
  expect(created).toHaveLength(1)
  for (const { result } of created) expect(existsSync(await result?.value)).toBe(false)
}

const transcript = { content: "课程介绍了个人资料整理方法。", format: "text" as const, meta: { modality: "audio", audio_segments: { language: "zh-CN", segments: [] } } }

function mediaRunner(seconds: number, hasAudio = true): { readonly run: VideoToolRunner; readonly calls: Array<{ readonly tool: string; readonly args: readonly string[] }> } {
  const calls: Array<{ readonly tool: string; readonly args: readonly string[] }> = []
  return {
    calls,
    run: async (tool, args) => {
      calls.push({ tool, args })
      if (tool === "ffprobe") return JSON.stringify({ format: { duration: String(seconds) }, streams: [{ codec_type: "video", width: 16, height: 16 }, ...(hasAudio ? [{ codec_type: "audio" }] : [])] })
      await writeFile(args.at(-1) ?? "", new Uint8Array([82, 73, 70, 70]))
      return ""
    },
  }
}

test("video: duration is measured before the audio track is extracted, and the transcript carries the video modality, duration and language", async () => {
  const { run, calls } = mediaRunner(2.5)
  const transcribe = vi.fn(async (audio: FilePayload) => {
    expect(audio.mime).toBe("audio/wav")
    expect(Buffer.from(audio.bytes).toString("ascii")).toBe("RIFF")
    return transcript
  })
  const file = await inputFile()
  const result = await ingestVideo(file, transcribe, run)
  expect(result).toMatchObject({ transcribed: true, durationMs: 2500, document: { content: transcript.content, meta: { filename: "lesson.mp4", modality: "video", duration_ms: 2500, audio_segments: { language: "zh-CN" } } } })
  expect(transcribe).toHaveBeenCalledTimes(1)
  for (const call of calls) {
    expect(call.args).toContain("-protocol_whitelist")
    expect(call.args[call.args.indexOf("-protocol_whitelist") + 1]).toBe("file")
    expect(call.args).toContain("-format_whitelist")
  }
  expect(calls[0]?.args.at(-1)).toBe(file.path)
  const extraction = calls.find((call) => call.tool === "ffmpeg")
  expect(extraction?.args[extraction.args.indexOf("-i") + 1]).toBe(file.path)
  expect(existsSync(extraction?.args.at(-1) ?? "")).toBe(false)
  expect(existsSync(file.path)).toBe(true)
  expect(vi.mocked(readFile).mock.calls.map((call) => call[0])).toEqual([extraction?.args.at(-1)])
  await expectAudioTempRemoved()
})

test("a video of nearly 2 GiB on disk has only its bounded audio track read into memory, and the caller still cleans up the original", async () => {
  const file = await inputFile(MAX_VIDEO_BYTES - 1)
  const { run } = mediaRunner(5)
  expect((await ingestVideo(file, async () => transcript, run)).transcribed).toBe(true)
  expect(vi.mocked(readFile)).toHaveBeenCalledTimes(1)
  expect(vi.mocked(readFile).mock.calls[0]?.[0]).not.toBe(file.path)
  expect(existsSync(file.path)).toBe(true)
  await expectAudioTempRemoved()
})

test("container track probing gives ffprobe the full file path and does not infer a missing video track from a 64 KiB header window", async () => {
  const file = await inputFile(MAX_VIDEO_BYTES - 1)
  const run = vi.fn<VideoToolRunner>(async (tool, args) => {
    expect(tool).toBe("ffprobe")
    expect(args.at(-1)).toBe(file.path)
    expect(args).toContain("stream=codec_type:stream_disposition=attached_pic")
    expect(args).toContain("-protocol_whitelist")
    expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file")
    expect(args).toContain("-format_whitelist")
    return JSON.stringify({ streams: [{ codec_type: "audio" }, { codec_type: "video" }] })
  })
  expect(await probeVideoFile(file, run)).toBe(true)
  expect(run).toHaveBeenCalledTimes(1)
  expect(readFile).not.toHaveBeenCalled()
  expect(existsSync(file.path)).toBe(true)
})

test.each([false, true])("audio cover art is not video; with a separate video track=%s the actual tracks decide", async (hasVideo) => {
  const file = await inputFile()
  const streams = [
    { codec_type: "audio", disposition: { attached_pic: 0 } },
    { codec_type: "video", disposition: { attached_pic: 1 } },
    ...(hasVideo ? [{ codec_type: "video", disposition: { attached_pic: 0 } }] : []),
  ]
  expect(await probeVideoFile(file, async () => JSON.stringify({ streams }))).toBe(hasVideo)
  expect(readFile).not.toHaveBeenCalled()
})

test.each(["{}", "null", '{"streams":[]}', '{"streams":[{}]}', '{"streams":[{"codec_type":"unknown"}]}', '{"streams":[{"codec_type":"video"},null]}'])("missing or invalid track metadata fails closed: %s", async (raw) => {
  await expect(probeVideoFile(await inputFile(), async () => raw)).rejects.toThrow("video_metadata_invalid")
  expect(readFile).not.toHaveBeenCalled()
})

test.each([[3600.001, true, "too_long"], [3601, false, "too_long"], [10, false, "no_audio_track"]] as const)("%s second audio track=%s: metadata outcome %s, with no extraction or transcription", async (seconds, hasAudio, reason) => {
  const { run, calls } = mediaRunner(seconds, hasAudio)
  const transcribe = vi.fn(async () => transcript)
  const file = await inputFile()
  const result = await ingestVideo(file, transcribe, run)
  expect(result).toMatchObject({ transcribed: false, durationMs: Math.ceil(seconds * 1000), document: { content: "", noRecallableContent: reason, meta: { reason, modality: "video" } } })
  expect(calls.map((call) => call.tool)).toEqual(["ffprobe"])
  expect(transcribe).not.toHaveBeenCalled()
})

test("exactly 60 minutes is still transcribed", async () => {
  const { run } = mediaRunner(3600)
  expect((await ingestVideo(await inputFile(), async () => transcript, run)).transcribed).toBe(true)
})

test("over 2 GiB is rejected before media tools and ASR, without allocating a huge test file", async () => {
  const file = await inputFile(MAX_VIDEO_BYTES + 1)
  const run = vi.fn<VideoToolRunner>()
  // File metadata cannot hide the actual size on disk either.
  await expect(ingestVideo({ ...file, byteLength: 1 }, async () => transcript, run)).rejects.toBeInstanceOf(PermanentProcessingError)
  expect(run).not.toHaveBeenCalled()
})

test("an unmeasurable duration cannot bypass the duration limit into ASR", async () => {
  const transcribe = vi.fn(async () => transcript)
  await expect(ingestVideo(await inputFile(), transcribe, async () => '{"format":{},"streams":[]}')).rejects.toThrow("video_metadata_invalid")
  expect(transcribe).not.toHaveBeenCalled()
})

test("a failed audio extraction keeps the real failure and is not reported as no audio track", async () => {
  const transcribe = vi.fn(async () => transcript)
  const { run } = mediaRunner(5)
  await expect(ingestVideo(await inputFile(), transcribe, async (tool, args) => {
    if (tool === "ffmpeg") throw new Error("decoder failed")
    return run(tool, args)
  })).rejects.toThrow("decoder failed")
  expect(transcribe).not.toHaveBeenCalled()
})

test.each(["ffprobe", "ffmpeg", "transcribe"] as const)("when %s fails the temporary audio directory is cleaned up and the caller's original is kept", async (failure) => {
  const file = await inputFile()
  const { run } = mediaRunner(5)
  const failingRun: VideoToolRunner = async (tool, args) => {
    if (tool === failure) {
      if (tool === "ffmpeg") await writeFile(args.at(-1) ?? "", "partial audio")
      throw new Error(`${failure} failed`)
    }
    return run(tool, args)
  }
  await expect(ingestVideo(file, async () => {
    throw new Error("transcribe failed")
  }, failingRun)).rejects.toThrow(`${failure} failed`)
  expect(existsSync(file.path)).toBe(true)
  await expectAudioTempRemoved()
})

test("an extracted audio track over the one-hour mono PCM16 limit is not read or sent to ASR, and temporary files are cleaned up", async () => {
  const file = await inputFile()
  const transcribe = vi.fn(async () => transcript)
  const { run } = mediaRunner(5)
  await expect(ingestVideo(file, transcribe, async (tool, args) => {
    const result = await run(tool, args)
    if (tool === "ffmpeg") await truncate(args.at(-1) ?? "", MAX_VIDEO_AUDIO_BYTES + 1)
    return result
  })).rejects.toThrow("document_too_large: extracted video audio")
  expect(readFile).not.toHaveBeenCalled()
  expect(transcribe).not.toHaveBeenCalled()
  await expectAudioTempRemoved()
})

function hasMediaTools(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" })
    return true
  } catch { return false }
}

test.skipIf(!hasMediaTools())("a generated 1-second MP4: real ffprobe and ffmpeg extract WAV, and a video without an audio track is skipped", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mirabase-video-test-"))
  try {
    const withAudio = join(directory, "with-audio.mp4")
    execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:r=1", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000", "-t", "1", "-c:v", "mpeg4", "-c:a", "aac", withAudio])
    expect(await probeVideoFile({ path: withAudio, byteLength: (await stat(withAudio)).size, filename: "lesson.mp4", mime: "video/mp4" })).toBe(true)
    const result = await ingestVideo({ path: withAudio, byteLength: (await stat(withAudio)).size, filename: "lesson.mp4", mime: "video/mp4" }, async (audio) => {
      expect(Buffer.from(audio.bytes.subarray(0, 4)).toString("ascii")).toBe("RIFF")
      return transcript
    })
    expect(result.transcribed).toBe(true)
    expect(result.durationMs).toBe(1000)
    const silent = join(directory, "no-audio.mp4")
    execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", withAudio, "-an", "-c:v", "copy", silent])
    expect(await probeVideoFile({ path: silent, byteLength: (await stat(silent)).size, filename: "silent.mp4", mime: "video/mp4" })).toBe(true)
    const audioOnly = join(directory, "audio-only.mp4")
    execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", withAudio, "-vn", "-c:a", "copy", audioOnly])
    expect(await probeVideoFile({ path: audioOnly, byteLength: (await stat(audioOnly)).size, filename: "audio-only.mp4", mime: "audio/mp4" })).toBe(false)
    const transcribe = vi.fn(async () => transcript)
    expect((await ingestVideo({ path: silent, byteLength: (await stat(silent)).size, filename: "silent.mp4", mime: "video/mp4" }, transcribe)).document.meta?.["reason"]).toBe("no_audio_track")
    expect(transcribe).not.toHaveBeenCalled()
  } finally { await rm(directory, { recursive: true, force: true }) }
})
