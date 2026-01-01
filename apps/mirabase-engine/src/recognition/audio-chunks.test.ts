import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { MIN_TRAILING_AUDIO_CHUNK_MS, splitAudioChunks } from "./audio-chunks.js"
import { runTool, type ToolRunner } from "./dashscope-media.js"
import { skipWithoutMediaTools } from "../testing/optional-test-tools.js"

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function workDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mirabase-audio-chunks-"))
  directories.push(directory)
  return directory
}

function cacheKey(bytes: Uint8Array): string {
  return createHash("sha256").update("test-model").update("\0").update(bytes).digest("hex")
}

function fakeTools(directory: string, durationsMs: readonly number[]): { run: ToolRunner; calls: string[][] } {
  const calls: string[][] = []
  const run: ToolRunner = async (executable, args) => {
    calls.push([executable, ...args])
    if (executable === "ffprobe") {
      const name = basename(args.at(-1) ?? "")
      if (name === "merged-tail.wav") return String(((durationsMs.at(-2) ?? 0) + (durationsMs.at(-1) ?? 0)) / 1000)
      const index = Number(name.slice(6, 11))
      return String((durationsMs[index] ?? 0) / 1000)
    }
    if (args.includes("-f")) {
      for (const index of durationsMs.keys()) {
        await writeFile(join(directory, `chunk-${String(index).padStart(5, "0")}.wav`), `chunk-bytes-${index}`)
      }
    } else {
      await writeFile(join(directory, "merged-tail.wav"), "merged-tail-bytes")
    }
    return ""
  }
  return { run, calls }
}

test("merges a short tail chunk into the previous one only; paths, bytes and cache keys of the first N-2 chunks are unchanged", async () => {
  const directory = await workDir()
  const { run, calls } = fakeTools(directory, [180_000, 180_000, 180_000, 2_000])
  const chunks = await splitAudioChunks("/recording.m4a", directory, run)
  expect(chunks).toEqual([
    { path: join(directory, "chunk-00000.wav"), durationMs: 180_000 },
    { path: join(directory, "chunk-00001.wav"), durationMs: 180_000 },
    { path: join(directory, "merged-tail.wav"), durationMs: 182_000 },
  ])
  for (let index = 0; index < 2; index += 1) {
    const expected = Buffer.from(`chunk-bytes-${index}`)
    const actual = await readFile(chunks[index]?.path ?? "")
    expect(actual).toEqual(expected)
    expect(cacheKey(actual)).toBe(cacheKey(expected))
  }
  const concat = calls.find((call) => call.includes("-filter_complex"))
  expect(concat).toContain(join(directory, "chunk-00002.wav"))
  expect(concat).toContain(join(directory, "chunk-00003.wav"))
  expect(concat).not.toContain(join(directory, "chunk-00000.wav"))
  expect(concat).not.toContain(join(directory, "chunk-00001.wav"))
})

test("does not merge a tail chunk that reaches the threshold", async () => {
  const directory = await workDir()
  const { run, calls } = fakeTools(directory, [180_000, MIN_TRAILING_AUDIO_CHUNK_MS])
  const chunks = await splitAudioChunks("/recording.m4a", directory, run)
  expect(chunks.map((chunk) => chunk.durationMs)).toEqual([180_000, MIN_TRAILING_AUDIO_CHUNK_MS])
  expect(calls.filter((call) => call[0] === "ffmpeg")).toHaveLength(1)
})

test("a very short single-chunk recording is neither merged nor dropped; ASR decides whether it has speech", async () => {
  const directory = await workDir()
  const { run, calls } = fakeTools(directory, [200])
  const chunks = await splitAudioChunks("/recording.m4a", directory, run)
  expect(chunks).toEqual([{ path: join(directory, "chunk-00000.wav"), durationMs: 200 }])
  expect(calls.filter((call) => call[0] === "ffmpeg")).toHaveLength(1)
})

test("real ffmpeg: a 362-second recording keeps its full duration after the tail merge and earlier chunk bytes are unchanged", async (ctx) => {
  skipWithoutMediaTools(ctx)
  const directory = await workDir()
  const input = join(directory, "recording.wav")
  await runTool("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
    "-i", "sine=frequency=440:sample_rate=16000:duration=362", "-c:a", "pcm_s16le", input,
  ])
  let before: Buffer | undefined
  const run: ToolRunner = async (executable, args) => {
    if (args.includes("-filter_complex")) before = await readFile(join(directory, "chunk-00000.wav"))
    return runTool(executable, args)
  }
  const chunks = await splitAudioChunks(input, directory, run)
  expect(chunks).toHaveLength(2)
  expect(chunks.at(-1)?.path).toBe(join(directory, "merged-tail.wav"))
  expect(chunks.reduce((total, chunk) => total + chunk.durationMs, 0)).toBeCloseTo(362_000, -1)
  expect(chunks.at(-1)?.durationMs).toBeLessThan(185_000)
  expect(before).toBeDefined()
  const after = await readFile(chunks[0]?.path ?? "")
  expect(after).toEqual(before)
  expect(cacheKey(after)).toBe(cacheKey(before ?? new Uint8Array()))
}, 90_000)
