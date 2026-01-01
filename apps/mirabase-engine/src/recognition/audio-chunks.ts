import { readdir } from "node:fs/promises"
import { join } from "node:path"

import { MIN_TRAILING_AUDIO_CHUNK_MS, runTool, type ToolRunner } from "./dashscope-media.js"
import { MEDIA_INPUT_RESTRICTIONS } from "./ffmpeg-input.js"

export { MIN_TRAILING_AUDIO_CHUNK_MS } from "./dashscope-media.js"

const AUDIO_CHUNK_SECONDS = 180
export type AudioChunk = { readonly path: string; readonly durationMs: number }

async function audioDurationMs(filePath: string, run: ToolRunner): Promise<number> {
  const raw = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    filePath,
  ])
  const seconds = Number(raw.trim())
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("ffprobe returned an invalid duration")
  return Math.round(seconds * 1000)
}

/**
 * Splits as usual, then redoes only the last two chunks, so the bytes and transcription cache keys of the others are
 * unchanged. A short tail chunk is not sent to ASR alone; the merged chunk is at most about 185 seconds, below the
 * model's 600-second limit per call. A short single-chunk recording is sent as is and is not dropped here.
 */
export async function splitAudioChunks(
  inputPath: string,
  directory: string,
  run: ToolRunner = runTool,
): Promise<readonly AudioChunk[]> {
  await run("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    ...MEDIA_INPUT_RESTRICTIONS,
    "-i", inputPath,
    "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
    "-f", "segment", "-segment_time", String(AUDIO_CHUNK_SECONDS), "-reset_timestamps", "1",
    join(directory, "chunk-%05d.wav"),
  ])
  const names = (await readdir(directory)).filter((name) => /^chunk-\d{5}\.wav$/u.test(name)).sort()
  if (names.length === 0) throw new Error("Audio preprocessing produced no chunks")
  const chunks: AudioChunk[] = []
  for (const name of names) {
    const path = join(directory, name)
    chunks.push({ path, durationMs: await audioDurationMs(path, run) })
  }
  const last = chunks.at(-1)
  const previous = chunks.at(-2)
  if (last === undefined || previous === undefined || last.durationMs >= MIN_TRAILING_AUDIO_CHUNK_MS) return chunks

  // Concatenates the normalized PCM instead of seeking in the original again: this avoids seek errors on lossy input
  // and lost audio at the boundary.
  const merged = join(directory, "merged-tail.wav")
  await run("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-i", previous.path, "-i", last.path,
    "-filter_complex", "[0:a:0][1:a:0]concat=n=2:v=0:a=1[a]", "-map", "[a]",
    "-c:a", "pcm_s16le", merged,
  ])
  return [...chunks.slice(0, -2), { path: merged, durationMs: await audioDurationMs(merged, run) }]
}
