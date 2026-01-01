import { execFileSync } from "node:child_process"
import { deflateSync } from "node:zlib"
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { RawAsrSchema } from "../adapters/recognition-schemas/asr.js"
import { DashScopeRateLimitError, DashScopeRequestError, transcribeAudio, type AsrResult } from "./dashscope.js"
import {
  imageDimensions,
  MIN_TRAILING_AUDIO_CHUNK_MS,
  MAX_DECODE_PIXELS,
  mergeRenderedPages,
  MAX_OCR_PIXELS,
  normalizeImageForOcr,
  recognizeImageFile,
  runTool,
  sourceImagePixels,
  transcribeChunks,
  type ToolRunner,
} from "./dashscope-media.js"
import { skipWithoutMediaTools } from "../testing/optional-test-tools.js"

// The two real-ffmpeg cases run against the ffmpeg pinned in the engine image. In CI (or with
// MIRABASE_TEST_REQUIRE_MEDIA_TOOLS=1) a missing ffmpeg fails the test, because production image recognition depends on
// it; locally they are skipped with a reason (see testing/optional-test-tools.ts).

const HEIC = join(import.meta.dirname, "../../fixtures/recognition/tile-grid-4032x3024.heic")

let scratch: string | undefined
afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

function workDir(): string {
  scratch = mkdtempSync(join(tmpdir(), "mirabase-dashscope-media-"))
  return scratch
}

test("iPhone tile-grid HEIC: the original measures as one 512×512 tile, the normalized image as the full 4032×3024", async (ctx) => {
  skipWithoutMediaTools(ctx)
  const dir = workDir()
  // The root cause: the tile is measured while the provider sees the whole image.
  expect(await imageDimensions(HEIC)).toEqual({ width: 512, height: 512 })
  const normalized = await normalizeImageForOcr(HEIC, dir)
  // 12 MP exceeds the provider's pixel budget, so it is scaled down proportionally; the ratio is still 4:3.
  expect(normalized.width * normalized.height).toBeLessThanOrEqual(MAX_OCR_PIXELS)
  expect(normalized.width / normalized.height).toBeCloseTo(4032 / 3024, 2)
  expect(await imageDimensions(normalized.path)).toEqual({ width: normalized.width, height: normalized.height })
})

test("JPEG with EXIF rotation (Orientation=6): measured after rotating to display orientation", async (ctx) => {
  skipWithoutMediaTools(ctx)
  const dir = workDir()
  const plain = join(dir, "plain.jpg")
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x32", "-frames:v", "1", plain])
  const rotated = join(dir, "rotated.jpg")
  writeFileSync(rotated, withExifOrientation(readFileSync(plain), 6))
  const normalized = await normalizeImageForOcr(rotated, dir)
  expect({ width: normalized.width, height: normalized.height }).toEqual({ width: 32, height: 64 })
})

test("the measured file is the file sent: recognition receives the normalized bytes and their own dimensions", async () => {
  const calls: Array<readonly string[]> = []
  const run: ToolRunner = async (executable, args) => {
    calls.push([executable, ...args])
    if (executable === "ffprobe") return JSON.stringify({ streams: [{ width: 1200, height: 900 }] })
    writeFileSync(args.at(-1) ?? "", "normalized-bytes")
    return ""
  }
  let seen: { filePath: string; bytes: string; width: number; height: number } | undefined
  await recognizeImageFile("/input/photo.heic", {
    run,
    recognize: async (options) => {
      seen = { filePath: options.filePath, bytes: Buffer.from(options.bytes).toString(), width: options.width, height: options.height }
      return { lines: [] }
    },
  })
  // The header is read first to measure the decoded size of the original, then it is decoded, then the decoded file is
  // measured; dimensions are not taken from the original.
  expect(calls[0]?.[0]).toBe("ffprobe")
  expect(calls[0]?.at(-1)).toBe("/input/photo.heic")
  expect(calls[1]?.[0]).toBe("ffmpeg")
  expect(calls[1]).toContain("/input/photo.heic")
  expect(calls[2]?.[0]).toBe("ffprobe")
  expect(calls[2]?.at(-1)).toBe(seen?.filePath)
  expect(seen?.filePath.endsWith("normalized.png")).toBe(true)
  expect(seen).toMatchObject({ bytes: "normalized-bytes", width: 1200, height: 900 })
})

// The pixel limit is checked from the header before decoding: a PNG of tens of KB can declare over a hundred million
// pixels and would cost gigabytes of memory and temporary disk if ffmpeg decoded it.
test("measures dimensions from the header before decoding: an image declared over the limit is not passed to ffmpeg", async (ctx) => {
  skipWithoutMediaTools(ctx)
  const dir = workDir()
  const huge = join(dir, "huge.png")
  writeFileSync(huge, solidPng(12_000, 10_000))
  const calls: string[] = []
  const run: ToolRunner = async (executable, args) => {
    calls.push(executable)
    return runTool(executable, args)
  }
  await expect(normalizeImageForOcr(huge, dir, run)).rejects.toThrow("image too large to decode")
  expect(calls).toEqual(["ffprobe"])
  expect(12_000 * 10_000).toBeGreaterThan(MAX_DECODE_PIXELS)
})

test("an ffmpeg that decodes only the first tile of a HEIC grid gets the grid assembled from its tiles", async () => {
  const dir = workDir()
  const calls: Array<readonly string[]> = []
  const grid = {
    stream_groups: [{
      type: "Tile Grid",
      components: [{
        width: 1000, height: 600, horizontal_offset: 0, vertical_offset: 0,
        subcomponents: [
          { stream_index: 0, tile_horizontal_offset: 0, tile_vertical_offset: 0 },
          { stream_index: 1, tile_horizontal_offset: 512, tile_vertical_offset: 0 },
          { stream_index: 2, tile_horizontal_offset: 0, tile_vertical_offset: 512 },
          { stream_index: 3, tile_horizontal_offset: 512, tile_vertical_offset: 512 },
        ],
      }],
    }],
  }
  const run: ToolRunner = async (executable, args) => {
    calls.push([executable, ...args])
    if (executable === "ffprobe" && args.includes("-show_stream_groups")) return JSON.stringify(grid)
    if (executable === "ffprobe" && args.includes("stream=width,height:stream_group_component=coded_width,coded_height")) {
      return JSON.stringify({ streams: [{ width: 512, height: 512 }], stream_groups: [{ components: [{ coded_width: 1024, coded_height: 1024 }] }] })
    }
    if (executable === "ffprobe") {
      const file = args.at(-1) ?? ""
      return JSON.stringify({ streams: [file.endsWith("assembled.png") ? { width: 1000, height: 600 } : { width: 512, height: 512 }] })
    }
    writeFileSync(args.at(-1) ?? "", "png")
    return ""
  }
  const normalized = await normalizeImageForOcr("photo.heic", dir, run, async () => 3)
  expect({ width: normalized.width, height: normalized.height }).toEqual({ width: 1000, height: 600 })
  const assemble = calls.find((call) => call.includes("-filter_complex"))
  expect(assemble?.[assemble.indexOf("-filter_complex") + 1])
    .toBe("[0:0][0:1][0:2][0:3]xstack=inputs=4:layout=0_0|512_0|0_512|512_512:fill=black,crop=1000:600:0:0[grid]")
  expect(assemble).toContain("-max_pixels")
})

test("a grid that ffmpeg already assembled is not decoded twice", async () => {
  const dir = workDir()
  const calls: Array<readonly string[]> = []
  const run: ToolRunner = async (executable, args) => {
    calls.push([executable, ...args])
    if (executable === "ffprobe" && args.includes("stream=width,height:stream_group_component=coded_width,coded_height")) {
      return JSON.stringify({ streams: [{ width: 512, height: 512 }], stream_groups: [{ components: [{ coded_width: 1024, coded_height: 1024 }] }] })
    }
    if (executable === "ffprobe") return JSON.stringify({ streams: [{ width: 1000, height: 600 }] })
    writeFileSync(args.at(-1) ?? "", "png")
    return ""
  }
  await normalizeImageForOcr("photo.heic", dir, run, async () => 3)
  expect(calls.some((call) => call.includes("-show_stream_groups"))).toBe(false)
  expect(calls.filter((call) => call[0] === "ffmpeg")).toHaveLength(1)
})

test("a HEIC tile grid is measured as the assembled image, not one tile", async (ctx) => {
  skipWithoutMediaTools(ctx)
  expect(await sourceImagePixels(HEIC)).toBe(4096 * 3072)
})

test("long audio resumes by chunk: chunks finished before the failure are not transcribed again and the cache is cleared when all are done", async () => {
  const dir = workDir()
  const cacheDir = join(dir, "cache")
  const chunks = [1, 2, 3].map((index) => {
    const path = join(dir, `chunk-0000${index}.wav`)
    writeFileSync(path, `chunk-${index}`)
    return path
  })
  const transcribed: string[] = []
  let failOnSecond = true
  const transcribe = async (options: { filePath: string; bytes: Uint8Array }): Promise<AsrResult> => {
    const name = Buffer.from(options.bytes).toString()
    if (name === "chunk-2" && failOnSecond) {
      failOnSecond = false
      throw new Error("DashScope request failed (503)")
    }
    transcribed.push(name)
    return { text: name, segments: [{ id: "segment-1", start_ms: 0, end_ms: 1000, text: name, words: [] }] }
  }
  const durationMs = async () => 180_000

  await expect(transcribeChunks(chunks, { transcribe, durationMs, cacheDir })).rejects.toThrow("503")
  expect(transcribed).toEqual(["chunk-1"])

  const { segments } = await transcribeChunks(chunks, { transcribe, durationMs, cacheDir })
  // Chunk 1 comes from the cache; only chunks 2 and 3 call the provider again.
  expect(transcribed).toEqual(["chunk-1", "chunk-2", "chunk-3"])
  expect(segments.map((segment) => [segment.text, segment.start_ms])).toEqual([
    ["chunk-1", 0],
    ["chunk-2", 180_000],
    ["chunk-3", 360_000],
  ])
  expect(existsSync(cacheDir) ? readdirSync(cacheDir) : []).toEqual([])
})

// The provider reports sentence ends tens of milliseconds past the actual chunk duration, which overlaps the first
// sentence of the next chunk. `RawAsrSchema` requires monotonic, non-overlapping segments, so one 40 ms overlap would
// invalidate the whole timeline.
test("chunk boundaries: sentence ends are clamped to the chunk duration, a segment does not start before the previous one ends, zero-length segments are dropped", async () => {
  const dir = workDir()
  const chunks = [0, 1].map((index) => {
    const path = join(dir, `chunk-0000${index}.wav`)
    writeFileSync(path, `boundary-${index}`)
    return path
  })
  const perChunk: AsrResult[] = [
    { text: "a", segments: [
      { id: "s1", start_ms: 0, end_ms: 90_000, text: "第一句", words: [{ text: "第一句", start_ms: 0, end_ms: 90_010 }] },
      { id: "s2", start_ms: 90_500, end_ms: 180_040, text: "第二句", words: [] },
      { id: "s3", start_ms: 180_020, end_ms: 180_060, text: "越界的尾巴", words: [] },
    ] },
    { text: "b", segments: [{ id: "s1", start_ms: 0, end_ms: 4_000, text: "第三句", words: [] }] },
  ]
  let call = 0
  const { segments } = await transcribeChunks(chunks, {
    cacheDir: join(dir, "cache"),
    durationMs: async () => 180_000,
    transcribe: async () => perChunk[call++] ?? { text: "", segments: [] },
  })
  expect(segments.map((segment) => [segment.text, segment.start_ms, segment.end_ms])).toEqual([
    ["第一句", 0, 90_000],
    ["第二句", 90_500, 180_000],
    ["第三句", 180_000, 184_000],
  ])
  expect(segments[0]?.words).toEqual([{ text: "第一句", start_ms: 0, end_ms: 90_000 }])
  expect(RawAsrSchema.safeParse({ segments }).success).toBe(true)
})

test("a chunk with text but no timestamps becomes one segment instead of failing the recording", async () => {
  const dir = workDir()
  const path = join(dir, "chunk-00000.wav")
  writeFileSync(path, "untimed")
  const { segments } = await transcribeChunks([path], {
    cacheDir: join(dir, "cache"),
    durationMs: async () => 42_000,
    transcribe: async () => ({ text: "没有时间戳的一段话", segments: [] }),
  })
  expect(segments).toEqual([{ id: "segment-1", start_ms: 0, end_ms: 42_000, text: "没有时间戳的一段话", words: [] }])
})

test("the chunk cache is keyed by the effective model: a model change does not read the old model's results", async () => {
  const dir = workDir()
  const cacheDir = join(dir, "cache")
  const path = join(dir, "chunk-00000.wav")
  writeFileSync(path, "same-bytes")
  const seen: string[] = []
  const transcribe = (label: string) => async (): Promise<AsrResult> => {
    seen.push(label)
    return { text: label, segments: [{ id: "s1", start_ms: 0, end_ms: 1_000, text: label, words: [] }] }
  }
  const first = await transcribeChunks([path, path], {
    cacheDir, durationMs: async () => 1_000, transcribe: transcribe("model-a"), model: "model-a",
  })
  const second = await transcribeChunks([path], {
    cacheDir, durationMs: async () => 1_000, transcribe: transcribe("model-b"), model: "model-b",
  })
  expect(first.segments.map((segment) => segment.text)).toEqual(["model-a", "model-a"])
  expect(second.segments.map((segment) => segment.text)).toEqual(["model-b"])
  expect(seen).toEqual(["model-a", "model-b"])
})

function audioChunks(count: number): { readonly chunks: readonly string[]; readonly cacheDir: string } {
  const dir = workDir()
  return {
    cacheDir: join(dir, "cache"),
    chunks: Array.from({ length: count }, (_, index) => {
      const path = join(dir, `chunk-${index}.wav`)
      writeFileSync(path, `audio-${index}`)
      return path
    }),
  }
}

function spoken(text: string): AsrResult {
  return { text, segments: [{ id: "s1", text, start_ms: 0, end_ms: 1_000, words: [] }] }
}

test.each([
  "The audio is empty. Cause: The input audio is too short, resulting in insufficient sampling points",
  "No speech detected in the audio",
])("a 400 for no speech skips only that chunk and later time offsets still advance: %s", async (message) => {
  const { chunks, cacheDir } = audioChunks(3)
  let call = 0
  const result = await transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async () => {
      call += 1
      if (call === 2) throw new DashScopeRequestError(400, "InvalidParameter", message)
      return spoken(`speech-${call}`)
    },
  })
  expect(result.failedChunks).toEqual([])
  expect(result.segments.map(({ text, start_ms }) => [text, start_ms])).toEqual([
    ["speech-1", 0], ["speech-3", 360_000],
  ])
  expect(RawAsrSchema.safeParse({ segments: result.segments }).success).toBe(true)
})

test.each([400, 413, 415, 422])("a chunk rejected with HTTP %i becomes an explicit time gap, the remaining text is delivered and the cache is cleared", async (status) => {
  const { chunks, cacheDir } = audioChunks(3)
  let call = 0
  const result = await transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async () => {
      call += 1
      if (call === 2) throw new DashScopeRequestError(status, "InvalidParameter", "Unsupported audio format")
      return spoken(`speech-${call}`)
    },
  })
  expect(result.failedChunks).toEqual([{ start_ms: 180_000, end_ms: 360_000 }])
  expect(result.segments.map(({ text, start_ms }) => [text, start_ms])).toEqual([
    ["speech-1", 0], ["speech-3", 360_000],
  ])
  // RawAsr forbids segments with empty text. The gap is stored as metadata and the valid text segments keep the
  // timeline.
  expect(RawAsrSchema.safeParse({ segments: result.segments }).success).toBe(true)
  expect(readdirSync(cacheDir)).toEqual([])
})

test.each([401, 403, 404, 409, 410, 418])("HTTP %i on chunk 2 of 3 aborts the recording: no partial result is delivered and the failed chunk is not cached", async (status) => {
  const { chunks, cacheDir } = audioChunks(3)
  const error = new DashScopeRequestError(status, "AccessDenied", "Check account or configuration")
  const seen: string[] = []
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async ({ filePath }) => {
      seen.push(filePath)
      if (filePath === chunks[1]) throw error
      return spoken("completed-first-piece")
    },
  })).rejects.toBe(error)
  expect(seen).toEqual(chunks.slice(0, 2))
  const cached = readdirSync(cacheDir)
  expect(cached).toHaveLength(1)
  expect(JSON.parse(readFileSync(join(cacheDir, cached[0] ?? ""), "utf8"))).toEqual(spoken("completed-first-piece"))
})

test("throws a permanent error when every chunk fails, and failed chunks are not cached", async () => {
  const { chunks, cacheDir } = audioChunks(2)
  const error = new DashScopeRequestError(400, "InvalidParameter", "Unsupported audio format")
  let calls = 0
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async () => { calls += 1; throw error },
  })).rejects.toBe(error)
  expect(calls).toBe(2)
  expect(readdirSync(cacheDir)).toEqual([])
})

test("silence plus failures with no deliverable text is not reported as a no-speech success", async () => {
  const { chunks, cacheDir } = audioChunks(2)
  const error = new DashScopeRequestError(422, "InvalidParameter", "Unsupported audio format")
  let calls = 0
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async () => ++calls === 1 ? { text: "", segments: [] } : Promise.reject(error),
  })).rejects.toBe(error)
  expect(readdirSync(cacheDir)).toHaveLength(1)
})

test.each([
  new DashScopeRateLimitError(120),
  new DashScopeRequestError(503, "ServiceUnavailable", "Please retry"),
  new DashScopeRequestError(408),
  new Error("DashScope request failed (network)"),
])("a transient error is not hidden by partial delivery and finished caches are kept: %s", async (error) => {
  const { chunks, cacheDir } = audioChunks(3)
  let calls = 0
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async () => {
      calls += 1
      if (calls === 2) throw error
      return spoken("completed")
    },
  })).rejects.toBe(error)
  expect(calls).toBe(2)
  expect(readdirSync(cacheDir)).toHaveLength(1)
})

test.each(["empty-response", "too-short-400", "unrecognized-400"])("a very short single-chunk recording completes as no speech: %s", async (kind) => {
  const { chunks, cacheDir } = audioChunks(1)
  const result = await transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 1_000,
    // Goes through the real provider parsing; a very short recording does not depend on provider-specific no-speech
    // wording.
    transcribe: async (options) => transcribeAudio({
      ...options,
      env: { DASHSCOPE_API_KEY: "test-key" },
      fetchImpl: async () => kind === "empty-response"
        ? new Response(JSON.stringify({ output: { text: "", sentence: [] } }))
        : new Response(JSON.stringify(kind === "too-short-400"
          ? { code: "InvalidParameter", message: "The audio is empty" }
          : { code: "UnrecognizedInput", message: "Input rejected" }), { status: 400 }),
    }),
  })
  expect(result).toEqual({ segments: [], failedChunks: [] })
  expect(readdirSync(cacheDir)).toEqual([])
})

test.each([MIN_TRAILING_AUDIO_CHUNK_MS, MIN_TRAILING_AUDIO_CHUNK_MS + 1])("an unrecognized 400 still fails when the single chunk's %i ms duration reaches the threshold", async (durationMs) => {
  const { chunks, cacheDir } = audioChunks(1)
  const error = new DashScopeRequestError(400, "UnrecognizedInput", "Input rejected")
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => durationMs,
    transcribe: async () => { throw error },
  })).rejects.toBe(error)
  expect(readdirSync(cacheDir)).toEqual([])
})

test.each([401, 403, 413, 415, 422, 503])("HTTP %i on a very short single chunk is not swallowed by the 400 special case", async (status) => {
  const { chunks, cacheDir } = audioChunks(1)
  const error = new DashScopeRequestError(status, "Rejected", "Input rejected")
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 1_000,
    transcribe: async () => { throw error },
  })).rejects.toBe(error)
  expect(readdirSync(cacheDir)).toEqual([])
})

test("a retry reuses finished and silence caches, transcribes failed chunks again and can resume after a transient failure", async () => {
  const { chunks, cacheDir } = audioChunks(4)
  const seen: string[] = []
  let retry = false
  const transcribe = async ({ filePath }: { readonly filePath: string }): Promise<AsrResult> => {
    seen.push(filePath)
    if (!retry && filePath === chunks[1]) throw new DashScopeRequestError(400, "InvalidParameter", "The audio is empty")
    if (!retry && filePath === chunks[2]) throw new DashScopeRequestError(400, "InvalidParameter", "Unsupported audio format")
    if (!retry && filePath === chunks[3]) throw new DashScopeRequestError(503)
    return spoken("completed")
  }
  await expect(transcribeChunks(chunks, { transcribe, cacheDir, durationMs: async () => 180_000 })).rejects.toThrow("503")
  expect(readdirSync(cacheDir)).toHaveLength(2)
  retry = true
  seen.length = 0
  const result = await transcribeChunks(chunks, { transcribe, cacheDir, durationMs: async () => 180_000 })
  expect(seen).toEqual([chunks[2], chunks[3]])
  expect(result.failedChunks).toEqual([])
  expect(result.segments.map(({ start_ms }) => start_ms)).toEqual([0, 360_000, 540_000])
  expect(readdirSync(cacheDir)).toEqual([])
})

test.each([
  { ageMs: 24 * 60 * 60 * 1000 - 1, reuse: true },
  { ageMs: 24 * 60 * 60 * 1000 + 1, reuse: false },
])("24-hour cache boundary: cache age $ageMs ms, reuse=$reuse", async ({ ageMs, reuse }) => {
  const { chunks, cacheDir } = audioChunks(2)
  await expect(transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000,
    transcribe: async ({ filePath }) => {
      if (filePath === chunks[1]) throw new DashScopeRequestError(503)
      return spoken("cached")
    },
  })).rejects.toThrow("503")
  const writtenAt = statSync(join(cacheDir, readdirSync(cacheDir)[0] ?? "")).mtimeMs
  const seen: string[] = []
  await transcribeChunks(chunks, {
    cacheDir, durationMs: async () => 180_000, now: () => writtenAt + ageMs,
    transcribe: async ({ filePath }) => { seen.push(filePath); return spoken("retried") },
  })
  expect(seen).toEqual(reuse ? chunks.slice(1) : chunks)
  expect(readdirSync(cacheDir)).toEqual([])
})

/** Inserts an EXIF APP1 segment containing only Orientation after the JPEG SOI. */
function withExifOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ])
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff])
  const length = payload.length + 2
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (length >> 8) & 0xff, length & 0xff]), payload])
  return Buffer.concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)])
}

/**
 * A solid black grayscale PNG with the given dimensions; the compressed IDAT is only tens of KB: a small file with a
 * large bitmap.
 */
function solidPng(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (bytes: Buffer): number => {
    let c = 0xffffffff
    for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc(body))
    return Buffer.concat([length, body, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.writeUInt8(8, 8)
  const rows = Buffer.alloc((width + 1) * height)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

// When any page in a slice of a scanned PDF has no usable coordinates, the whole slice is returned as a text-only
// envelope: every page's text is present in page order and no regions are fabricated. When all pages have coordinates,
// each line carries its page number.
test("PDF slice: a page without coordinates downgrades the slice to text only with every page kept in order; with all coordinates, lines keep page numbers", () => {
  const box = { x: 0, y: 0, width: 1, height: 1 }
  const positioned = (text: string) => ({ lines: [{ text, order: 0, rotation_degrees: 0, box }] })
  const textOnly = (text: string) => ({ protocol: "mirabase.ocr-text.v1", text, reason: "missing_or_invalid_coordinates" }) as const
  expect(mergeRenderedPages([
    { page: 3, result: positioned("第三页") },
    { page: 4, result: textOnly("第四页甲\n第四页乙") },
    { page: 5, result: { lines: [] } },
    { page: 6, result: positioned("第六页") },
  ])).toEqual(textOnly("第三页\n第四页甲\n第四页乙\n第六页"))
  expect(mergeRenderedPages([
    { page: 3, result: positioned("第三页") },
    { page: 4, result: positioned("第四页") },
  ])).toEqual({ lines: [
    { text: "第三页", order: 0, rotation_degrees: 0, box, page: 3 },
    { text: "第四页", order: 0, rotation_degrees: 0, box, page: 4 },
  ] })
})


test("changed language hints never reuse a partially completed transcript", async () => {
  const { chunks, cacheDir } = audioChunks(2)
  await expect(transcribeChunks(chunks, {
    cacheDir, asr_hints: { language: "zh" }, durationMs: async () => 1000,
    transcribe: async ({ filePath }) => { if (filePath === chunks[1]) throw new Error("retry"); return spoken("Chinese result") },
  })).rejects.toThrow("retry")
  const seen: string[] = []
  await transcribeChunks(chunks, {
    cacheDir, asr_hints: { language: "en" }, durationMs: async () => 1000,
    transcribe: async ({ filePath, asr_hints }) => { seen.push(filePath); expect(asr_hints).toEqual({ language: "en" }); return spoken("English result") },
  })
  expect(seen).toEqual(chunks)
})
