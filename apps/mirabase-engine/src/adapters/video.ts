import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { emptyFileDocument, noRecallableDocument, PermanentProcessingError, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"

import { currentJobSignal } from "../jobs/job-signal.js"

export const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_VIDEO_DURATION_MS = 60 * 60 * 1000
// One hour of mono 16 kHz PCM16, plus 1 KiB for the WAV header. Only this bounded audio track is passed to ASR.
export const MAX_VIDEO_AUDIO_BYTES = MAX_VIDEO_DURATION_MS / 1000 * 16000 * 2 + 1024
const execFileAsync = promisify(execFile)
const VIDEO_INPUT_RESTRICTIONS = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,flv,asf,mpeg"] as const

export type VideoFile = {
  readonly path: string
  readonly filename: string
  readonly mime: string
  readonly byteLength: number
}

export type VideoToolRunner = (tool: "ffprobe" | "ffmpeg", args: readonly string[]) => Promise<string>

const runVideoTool: VideoToolRunner = async (tool, args) => {
  const signal = currentJobSignal()
  const result = await execFileAsync(tool, [...args], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: tool === "ffprobe" ? 30_000 : 10 * 60_000,
    ...(signal === undefined ? {} : { signal }),
  })
  return result.stdout
}

/** A bounded header cannot establish the absence of late BMFF/EBML video tracks. Probe the file. */
export async function probeVideoFile(file: VideoFile, run: VideoToolRunner = runVideoTool): Promise<boolean> {
  if (file.byteLength > MAX_VIDEO_BYTES || (await stat(file.path)).size > MAX_VIDEO_BYTES) {
    throw new PermanentProcessingError(`document_too_large: video exceeds ${MAX_VIDEO_BYTES} bytes`)
  }
  const decoded: unknown = JSON.parse(await run("ffprobe", [
    "-v", "error", ...VIDEO_INPUT_RESTRICTIONS,
    "-show_entries", "stream=codec_type:stream_disposition=attached_pic", "-of", "json", file.path,
  ]))
  const streams = typeof decoded === "object" && decoded !== null ? (decoded as Record<string, unknown>)["streams"] : undefined
  if (!Array.isArray(streams) || streams.length === 0) throw new Error("video_metadata_invalid: cannot determine stream types")
  const tracks = streams.map((stream: unknown) => {
    const record = typeof stream === "object" && stream !== null ? stream as Record<string, unknown> : {}
    const type = record["codec_type"]
    if (typeof type !== "string" || !["video", "audio", "subtitle", "data", "attachment"].includes(type)) {
      throw new Error("video_metadata_invalid: cannot determine stream types")
    }
    const disposition = record["disposition"]
    if (disposition !== undefined && (typeof disposition !== "object" || disposition === null || Array.isArray(disposition))) {
      throw new Error("video_metadata_invalid: cannot determine stream disposition")
    }
    const attachedPicture = disposition === undefined ? undefined : (disposition as Record<string, unknown>)["attached_pic"]
    if (attachedPicture !== undefined && attachedPicture !== 0 && attachedPicture !== 1) {
      throw new Error("video_metadata_invalid: cannot determine stream disposition")
    }
    return { type, attachedPicture: attachedPicture === 1 }
  })
  return tracks.some((track) => track.type === "video" && !track.attachedPicture)
}

type VideoMetadata = { readonly durationMs: number; readonly hasAudio: boolean; readonly width?: number; readonly height?: number }

function videoMetadata(raw: string): VideoMetadata {
  const decoded: unknown = JSON.parse(raw)
  const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null ? value as Record<string, unknown> : {}
  const root = record(decoded)
  const streams: unknown[] = Array.isArray(root["streams"]) ? root["streams"] : []
  const durations = [record(root["format"])["duration"], ...streams.map((stream) => record(stream)["duration"])]
    .map((value) => typeof value === "string" || typeof value === "number" ? Number(value) : NaN)
    .filter((value) => Number.isFinite(value) && value > 0)
  // Without a measurable duration the media cannot be proven to be within the limit; unbounded media must not be
  // transcribed.
  if (durations.length === 0) throw new Error("video_metadata_invalid: cannot determine video duration")
  const visual = streams.map(record).find((stream) => stream["codec_type"] === "video")
  const dimension = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
  const width = dimension(visual?.["width"])
  const height = dimension(visual?.["height"])
  return {
    durationMs: Math.ceil(Math.max(...durations) * 1000),
    hasAudio: streams.some((stream) => record(stream)["codec_type"] === "audio"),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  }
}

export type VideoParseResult = {
  readonly document: ParsedDocument
  readonly transcribed: boolean
  readonly durationMs?: number
}

/**
 * Measures duration and audio track first, then extracts a local WAV for ASR. The original of a skipped video stays
 * with the capture; it is not sent to a model and no transcription usage is counted. Only media containers and the
 * local file protocol are allowed, so a playlist cannot make ffmpeg send outbound requests.
 */
export async function ingestVideo(
  file: VideoFile,
  transcribe: (audio: FilePayload) => Promise<ParsedDocument>,
  run: VideoToolRunner = runVideoTool,
): Promise<VideoParseResult> {
  if (file.byteLength > MAX_VIDEO_BYTES) throw new PermanentProcessingError(`document_too_large: video exceeds ${MAX_VIDEO_BYTES} bytes`)
  const inputBytes = (await stat(file.path)).size
  if (inputBytes > MAX_VIDEO_BYTES) throw new PermanentProcessingError(`document_too_large: video exceeds ${MAX_VIDEO_BYTES} bytes`)
  // The NRC factory only uses the file name, so the video original is not read for it.
  const metadataFile: FilePayload = { bytes: new Uint8Array(0), filename: file.filename, mime: file.mime }
  if (inputBytes === 0) return { document: emptyFileDocument(metadataFile, "video"), transcribed: false }
  const directory = await mkdtemp(join(tmpdir(), "mirabase-video-"))
  try {
    const metadata = videoMetadata(await run("ffprobe", [
      "-v", "error", ...VIDEO_INPUT_RESTRICTIONS,
      "-show_entries", "format=duration:stream=codec_type,duration,width,height", "-of", "json", file.path,
    ]))
    const meta = {
      filename: file.filename,
      modality: "video",
      duration_ms: metadata.durationMs,
      ...(metadata.width === undefined ? {} : { width: metadata.width }),
      ...(metadata.height === undefined ? {} : { height: metadata.height }),
    }
    const reason = metadata.durationMs > MAX_VIDEO_DURATION_MS ? "too_long" : !metadata.hasAudio ? "no_audio_track" : undefined
    if (reason !== undefined) {
      const explanation = reason === "too_long" ? "video is longer than 60 minutes; the original and its metadata are kept, no transcription" : "video has no audio track; the original and its metadata are kept"
      const skipped = noRecallableDocument(metadataFile, "video", [explanation])
      return { document: { ...skipped, meta: { ...skipped.meta, ...meta, reason }, noRecallableContent: reason }, transcribed: false, durationMs: metadata.durationMs }
    }
    const audioPath = join(directory, "audio.wav")
    await run("ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...VIDEO_INPUT_RESTRICTIONS,
      "-i", file.path, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
      "-t", String(MAX_VIDEO_DURATION_MS / 1000), "-fs", String(MAX_VIDEO_AUDIO_BYTES), "-map_metadata", "-1", audioPath,
    ])
    if ((await stat(audioPath)).size > MAX_VIDEO_AUDIO_BYTES) throw new PermanentProcessingError(`document_too_large: extracted video audio exceeds ${MAX_VIDEO_AUDIO_BYTES} bytes`)
    const parsed = await transcribe({ bytes: await readFile(audioPath), filename: "video-audio.wav", mime: "audio/wav" })
    return { document: { ...parsed, meta: { ...parsed.meta, ...meta } }, transcribed: true, durationMs: metadata.durationMs }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
