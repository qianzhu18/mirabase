import { execFileSync, spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { measureMediaDurationMs, probeMediaDurationMs } from "../adapters/parsers.js"
import { skipWithoutMediaTools } from "../testing/optional-test-tools.js"
import { splitAudioChunks } from "./audio-chunks.js"
import { normalizeImageForOcr, sourceImagePixels, tileGridLayout, type ToolRunner } from "./dashscope-media.js"
import { IMAGE_INPUT_RESTRICTIONS, MEDIA_INPUT_RESTRICTIONS } from "./ffmpeg-input.js"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function workDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mirabase-ffmpeg-input-"))
  directories.push(directory)
  return directory
}

/** The restrictions are input options: they only bind when they come before the file they restrict. */
function restrictionsBeforeInput(args: readonly string[], input: string, restrictions: readonly string[]): boolean {
  const start = args.indexOf(restrictions[0] ?? "")
  if (start === -1 || start > args.indexOf(input)) return false
  return restrictions.every((value, offset) => args[start + offset] === value)
}

test("both lists allow local files only and name no playlist or script format", () => {
  for (const restrictions of [MEDIA_INPUT_RESTRICTIONS, IMAGE_INPUT_RESTRICTIONS]) {
    expect(restrictions.slice(0, 3)).toEqual(["-protocol_whitelist", "file", "-format_whitelist"])
    const formats = (restrictions[3] ?? "").split(",")
    for (const forbidden of ["hls", "applehttp", "dash", "concat", "ffconcat", "ffmetadata", "lavfi", "sdp", "rtsp", "image2pipe", "tty"]) {
      expect(formats).not.toContain(forbidden)
    }
  }
})

test("every call that opens the uploaded recording or image carries the restrictions before it", async () => {
  const calls: (readonly string[])[] = []
  const run: ToolRunner = async (executable, args) => {
    calls.push([executable, ...args])
    // Fails the first ffmpeg call of each helper, after its arguments are recorded.
    throw new Error(`${executable} stub`)
  }
  await expect(splitAudioChunks("/in/input.mp3", "/work", run)).rejects.toThrow()
  await expect(sourceImagePixels("/in/input.png", run)).rejects.toThrow()
  await expect(tileGridLayout("/in/input.heic", run)).resolves.toBeUndefined()
  expect(calls).toHaveLength(3)
  expect(restrictionsBeforeInput(calls[0] ?? [], "/in/input.mp3", MEDIA_INPUT_RESTRICTIONS)).toBe(true)
  expect(restrictionsBeforeInput(calls[1] ?? [], "/in/input.png", IMAGE_INPUT_RESTRICTIONS)).toBe(true)
  expect(restrictionsBeforeInput(calls[2] ?? [], "/in/input.heic", IMAGE_INPUT_RESTRICTIONS)).toBe(true)
})

test("decoding the uploaded image is restricted; re-encoding the engine's own output is not", async () => {
  const calls: (readonly string[])[] = []
  const run: ToolRunner = async (executable, args) => {
    calls.push([executable, ...args])
    if (executable === "ffprobe") return JSON.stringify({ streams: [{ width: 64, height: 32 }] })
    return ""
  }
  await normalizeImageForOcr("/in/input.jpg", "/work", run, async () => 1)
  const onUpload = calls.filter((call) => call.includes("/in/input.jpg"))
  expect(onUpload.map((call) => call[0])).toEqual(["ffprobe", "ffmpeg"])
  for (const call of onUpload) expect(restrictionsBeforeInput(call, "/in/input.jpg", IMAGE_INPUT_RESTRICTIONS)).toBe(true)
})

test("a playlist is refused whatever it is called, and real recordings still measure", async (ctx) => {
  skipWithoutMediaTools(ctx)
  const directory = await workDir()
  const recording = join(directory, "input.wav")
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=1", recording])
  // The playlist points at a real recording next to it. Whether an unrestricted ffmpeg follows it depends on its
  // version (newer ones check segment extensions); the whitelist refuses the playlist format itself.
  const playlist = join(directory, "input.m3u8")
  await writeFile(playlist, "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\ninput.wav\n#EXT-X-ENDLIST\n")
  const refusal = spawnSync("ffprobe", ["-v", "error", ...MEDIA_INPUT_RESTRICTIONS, "-show_entries", "format=duration", playlist], { encoding: "utf8" })
  expect(refusal.status).not.toBe(0)
  expect(refusal.stderr).toContain("Format not on whitelist")
  const remote = spawnSync("ffprobe", ["-v", "error", ...MEDIA_INPUT_RESTRICTIONS, "-show_entries", "format=duration", "http://127.0.0.1:9/a.mp3"], { encoding: "utf8" })
  expect(remote.stderr).toContain("not on whitelist")

  await expect(probeMediaDurationMs(playlist)).resolves.toBeUndefined()
  await expect(measureMediaDurationMs(playlist)).resolves.toBeUndefined()
  await expect(splitAudioChunks(playlist, directory)).rejects.toThrow(/ffmpeg failed/)

  await expect(probeMediaDurationMs(recording)).resolves.toBe(1000)
  await expect(measureMediaDurationMs(recording)).resolves.toBe(1000)
  await expect(splitAudioChunks(recording, directory)).resolves.toHaveLength(1)
})

test("images of the accepted kinds still decode under the restrictions", async (ctx) => {
  skipWithoutMediaTools(ctx)
  const directory = await workDir()
  for (const extension of ["png", "jpg", "gif", "bmp", "tiff"]) {
    const image = join(directory, `input.${extension}`)
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x32", "-frames:v", "1", image])
    await expect(sourceImagePixels(image), extension).resolves.toBe(64 * 32)
  }
  // Format detection is by content when the name says nothing (`input.img`, the fixed name for an unknown extension).
  const unnamed = join(directory, "input.img")
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x32", "-frames:v", "1", "-f", "image2", "-c:v", "png", unnamed])
  await expect(sourceImagePixels(unnamed)).resolves.toBe(64 * 32)
  const normalized = await normalizeImageForOcr(join(directory, "input.jpg"), directory)
  expect({ width: normalized.width, height: normalized.height }).toEqual({ width: 64, height: 32 })
})
