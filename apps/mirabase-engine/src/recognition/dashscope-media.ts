import type { AsrHints } from "./asr-hints.js"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { IMAGE_INPUT_RESTRICTIONS } from "./ffmpeg-input.js"

import {
  configuredAsrModel,
  DashScopeRequestError,
  isAsrSilenceError,
  isOcrText,
  ocrText,
  recognizeImageSpatial,
  transcribeAudio,
  type AsrResult,
  type AsrSegment,
  type OcrImageResult,
  type OcrRecognition,
} from "./dashscope.js"

/**
 * The parts of `dashscope-cli` that tests pin directly: image normalization before recognition, and audio chunk
 * transcription with resume. The CLI (`dashscope-cli.ts`) is a top-level script that runs on import, so the testable
 * logic lives here and the CLI keeps only argument parsing and exit codes.
 */

const execFileAsync = promisify(execFile)
const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024
const TOOL_TIMEOUT_MS = 10 * 60 * 1000

export type ToolRunner = (executable: string, args: readonly string[], options?: {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}) => Promise<string>

export const runTool: ToolRunner = async (executable, args, options = {}) => {
  try {
    const result = await execFileAsync(executable, [...args], {
      encoding: "utf8",
      maxBuffer: MAX_TOOL_OUTPUT_BYTES,
      timeout: options.timeoutMs ?? TOOL_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    return result.stdout
  } catch (error) {
    throw new Error(`${executable} failed`, { cause: error })
  }
}

export type ImageDimensions = { readonly width: number; readonly height: number }

export async function imageDimensions(filePath: string, run: ToolRunner = runTool): Promise<ImageDimensions> {
  const raw = await run("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height",
    "-of", "json",
    filePath,
  ])
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    throw new Error("ffprobe returned malformed image dimensions")
  }
  const streams = typeof decoded === "object" && decoded !== null && "streams" in decoded
    ? (decoded as { readonly streams?: unknown }).streams
    : undefined
  const stream = Array.isArray(streams) ? streams[0] : undefined
  const width = typeof stream === "object" && stream !== null && "width" in stream ? stream.width : undefined
  const height = typeof stream === "object" && stream !== null && "height" in stream ? stream.height : undefined
  if (!Number.isInteger(width) || Number(width) <= 0 || !Number.isInteger(height) || Number(height) <= 0) {
    throw new Error("ffprobe returned invalid image dimensions")
  }
  return { width: Number(width), height: Number(height) }
}

/**
 * The same number as the `max_pixels` sent to the provider: the provider would scale down anything larger, so scaling
 * first loses no recognition quality.
 */
export const MAX_OCR_PIXELS = 8_388_608
/** About 9.3 MB after base64, within the provider's 10 MB limit per image. */
export const MAX_OCR_BYTES = 7 * 1024 * 1024

export type NormalizedImage = ImageDimensions & { readonly path: string }

/**
 * Hard pixel limit before decoding. An iPhone 48 MP original and panoramas fit; decoded RGB is about 300 MB. A
 * compressed PNG under 16 MiB can declare hundreds of millions of pixels, and decoding it would use gigabytes of memory
 * and temporary disk.
 */
export const MAX_DECODE_PIXELS = 100_000_000

/**
 * Measures, from the header and without decoding, how large the original decodes: the video stream dimensions for
 * ordinary images, and the assembled coded size for a HEIC tile grid (the coded dimensions of the `stream_group`; one
 * tile is only 512×512 and measuring it would let oversized grids through).
 */
export async function sourceImagePixels(filePath: string, run: ToolRunner = runTool): Promise<number> {
  const raw = await run("ffprobe", [
    "-v", "error",
    ...IMAGE_INPUT_RESTRICTIONS,
    "-show_entries", "stream=width,height:stream_group_component=coded_width,coded_height",
    "-of", "json",
    filePath,
  ])
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    throw new Error("ffprobe returned malformed image dimensions")
  }
  const record = (value: unknown): Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null ? value as Readonly<Record<string, unknown>> : {}
  const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
  const area = (width: unknown, height: unknown): number =>
    Number.isInteger(width) && Number.isInteger(height) && Number(width) > 0 && Number(height) > 0
      ? Number(width) * Number(height)
      : 0
  const root = record(decoded)
  const areas = [
    ...list(root["streams"]).map((stream) => area(record(stream)["width"], record(stream)["height"])),
    ...list(root["stream_groups"]).flatMap((group) => list(record(group)["components"]).map((component) =>
      area(record(component)["coded_width"], record(component)["coded_height"]))),
  ]
  const pixels = Math.max(0, ...areas)
  if (pixels === 0) throw new Error("ffprobe returned invalid image dimensions")
  return pixels
}

/** Where each tile of a HEIC tile grid goes, and the visible window of the assembled grid. */
export type TileGrid = {
  readonly tiles: ReadonlyArray<{ readonly stream: number; readonly x: number; readonly y: number }>
  readonly width: number
  readonly height: number
  readonly x: number
  readonly y: number
}

/** The first tile grid in the file, from ffprobe's stream groups; `undefined` when there is none or it is malformed. */
export async function tileGridLayout(filePath: string, run: ToolRunner = runTool): Promise<TileGrid | undefined> {
  let decoded: unknown
  try {
    decoded = JSON.parse(await run("ffprobe", ["-v", "error", ...IMAGE_INPUT_RESTRICTIONS, "-show_stream_groups", "-of", "json", filePath]))
  } catch {
    return undefined
  }
  const record = (value: unknown): Readonly<Record<string, unknown>> =>
    typeof value === "object" && value !== null ? value as Readonly<Record<string, unknown>> : {}
  const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
  const count = (value: unknown): number | undefined =>
    Number.isInteger(value) && Number(value) >= 0 ? Number(value) : undefined
  const group = list(record(decoded)["stream_groups"]).map(record).find((entry) => entry["type"] === "Tile Grid")
  const component = record(list(group?.["components"])[0])
  const width = count(component["width"])
  const height = count(component["height"])
  const x = count(component["horizontal_offset"]) ?? 0
  const y = count(component["vertical_offset"]) ?? 0
  const tiles = list(component["subcomponents"]).map(record).map((tile) => ({
    stream: count(tile["stream_index"]),
    x: count(tile["tile_horizontal_offset"]),
    y: count(tile["tile_vertical_offset"]),
  }))
  if (width === undefined || height === undefined || width === 0 || height === 0 || tiles.length < 2) return undefined
  if (tiles.some((tile) => tile.stream === undefined || tile.x === undefined || tile.y === undefined)) return undefined
  return { tiles: tiles as TileGrid["tiles"], width, height, x, y }
}

/** A filter graph that places every tile at its offset and crops the grid to its visible window, labelled `[grid]`. */
export function tileGridFilter(grid: TileGrid): string {
  const inputs = grid.tiles.map((tile) => `[0:${tile.stream}]`).join("")
  const layout = grid.tiles.map((tile) => `${tile.x}_${tile.y}`).join("|")
  return `${inputs}xstack=inputs=${grid.tiles.length}:layout=${layout}:fill=black,`
    + `crop=${grid.width}:${grid.height}:${grid.x}:${grid.y}[grid]`
}

/**
 * Decodes an image with ffmpeg into a bitmap without metadata before recognition.
 *
 * Measuring and sending the original fails when the two disagree:
 * - An iPhone HEIC is a grid of 512×512 tiles. ffprobe `v:0` measures one tile, while the provider sees the assembled
 *   image and returns coordinates for it, so any line outside the first tile is out of bounds for `normalizedBox`.
 * - A JPEG with EXIF rotation is measured unrotated, while the provider may return coordinates in display orientation.
 *
 * ffmpeg assembles the tile grid and rotates to display orientation when decoding. The measured file is the file sent,
 * so coordinates are always in range; if an ffmpeg version does not rotate, the image is only oriented wrongly and
 * recognition does not fail.
 *
 * The output is PNG by default (lossless, no EXIF). Images over `MAX_OCR_PIXELS` are scaled down proportionally first;
 * if the PNG still exceeds `MAX_OCR_BYTES` (common for photos), JPEG is used instead.
 */
export async function normalizeImageForOcr(
  inputPath: string,
  workDir: string,
  run: ToolRunner = runTool,
  sizeOf: (path: string) => Promise<number> = async (path) => (await stat(path)).size,
): Promise<NormalizedImage> {
  const sourcePixels = await sourceImagePixels(inputPath, run)
  if (sourcePixels > MAX_DECODE_PIXELS) {
    throw new Error(`image too large to decode: ${sourcePixels} pixels, limit ${MAX_DECODE_PIXELS}`)
  }
  const decoded = join(workDir, "normalized.png")
  await run("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    // The decoder enforces the same limit, so decoding also stops when the actual size differs from the declared one.
    "-max_pixels", String(MAX_DECODE_PIXELS),
    ...IMAGE_INPUT_RESTRICTIONS,
    "-i", inputPath,
    "-frames:v", "1",
    "-map_metadata", "-1",
    decoded,
  ])
  let current: NormalizedImage = { path: decoded, ...(await imageDimensions(decoded, run)) }
  // ffmpeg before 9 decodes only the first 512×512 tile of a HEIC tile grid (an iPhone photo): the header declares far
  // more pixels than came out. Assemble the grid from its tiles then; a newer ffmpeg assembles it itself (and rotates).
  if (current.width * current.height * 2 < sourcePixels) {
    const grid = await tileGridLayout(inputPath, run)
    if (grid !== undefined) {
      const assembled = join(workDir, "assembled.png")
      await run("ffmpeg", [
        "-hide_banner", "-loglevel", "error", "-y",
        "-max_pixels", String(MAX_DECODE_PIXELS),
        ...IMAGE_INPUT_RESTRICTIONS,
        "-i", inputPath,
        "-filter_complex", tileGridFilter(grid),
        "-map", "[grid]",
        "-frames:v", "1",
        "-map_metadata", "-1",
        assembled,
      ])
      current = { path: assembled, ...(await imageDimensions(assembled, run)) }
    }
  }
  const pixels = current.width * current.height
  if (pixels > MAX_OCR_PIXELS) {
    const factor = Math.sqrt(MAX_OCR_PIXELS / pixels)
    // Even dimensions: some encoders (JPEG 4:2:0) require even width and height.
    const width = Math.max(2, Math.floor((current.width * factor) / 2) * 2)
    const height = Math.max(2, Math.floor((current.height * factor) / 2) * 2)
    const scaled = join(workDir, "scaled.png")
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", current.path,
      "-vf", `scale=${width}:${height}`,
      scaled,
    ])
    current = { path: scaled, ...(await imageDimensions(scaled, run)) }
  }
  if (await sizeOf(current.path) > MAX_OCR_BYTES) {
    const compact = join(workDir, "normalized.jpg")
    await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-i", current.path,
      "-q:v", "3",
      compact,
    ])
    current = { path: compact, ...(await imageDimensions(compact, run)) }
  }
  return current
}

export type ImageRecognizer = (options: {
  readonly filePath: string
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
  /** Billing unit in the usage ledger: `images` for a single image, `pages` for pages rendered from a scanned PDF. */
  readonly unit?: "images" | "pages"
}) => Promise<OcrRecognition>

/** Normalize, measure and recognize, all on the same file. */
export async function recognizeImageFile(
  inputPath: string,
  deps: { readonly run?: ToolRunner; readonly recognize?: ImageRecognizer } = {},
): Promise<OcrRecognition> {
  const workDir = await mkdtemp(join(tmpdir(), "mirabase-dashscope-image-"))
  try {
    const normalized = await normalizeImageForOcr(inputPath, workDir, deps.run ?? runTool)
    const recognize = deps.recognize ?? recognizeImageSpatial
    return await recognize({
      filePath: normalized.path,
      bytes: await readFile(normalized.path),
      width: normalized.width,
      height: normalized.height,
    })
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/** Pages rendered by pdftoppm are already PNGs without metadata and need no ffmpeg pass. */
export async function recognizeRenderedPage(
  pagePath: string,
  deps: { readonly run?: ToolRunner; readonly recognize?: ImageRecognizer } = {},
): Promise<OcrRecognition> {
  const dimensions = await imageDimensions(pagePath, deps.run ?? runTool)
  const recognize = deps.recognize ?? recognizeImageSpatial
  return recognize({ filePath: pagePath, bytes: await readFile(pagePath), ...dimensions, unit: "pages" })
}

export type RenderedPageResult = { readonly page: number; readonly result: OcrRecognition }

/**
 * Joins the per-page results of one PDF slice in page order. When every page has coordinates, each line carries its
 * page number. When any page is a text-only downgrade, the whole slice is returned as text with every page's text in
 * page order, and the regions of pages that have coordinates are dropped too: the envelope has no per-line page
 * numbers.
 */
export function mergeRenderedPages(pages: readonly RenderedPageResult[]): OcrRecognition {
  if (pages.some(({ result }) => isOcrText(result))) {
    return ocrText(pages
      .map(({ result }) => isOcrText(result) ? result.text : result.lines.map((line) => line.text).join("\n"))
      .filter((text) => text !== "")
      .join("\n"))
  }
  const lines: Array<OcrImageResult["lines"][number] & { readonly page: number }> = []
  for (const { page, result } of pages) {
    if (!isOcrText(result)) lines.push(...result.lines.map((line) => ({ ...line, page })))
  }
  return { lines }
}

/**
 * A shorter tail chunk is merged into the previous chunk; a single-chunk recording shorter than this that gets an HTTP
 * 400 is treated as no speech.
 */
export const MIN_TRAILING_AUDIO_CHUNK_MS = 5_000

/** How long transcription caches are kept: enough to cover all retries of one job. */
const CHUNK_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export function chunkCacheDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env["MIRABASE_RECOGNITION_CACHE_DIR"]?.trim()
  return configured === undefined || configured === "" ? join(tmpdir(), "mirabase-asr-chunk-cache") : configured
}

async function pruneExpired(cacheDir: string, now: number): Promise<void> {
  let names: string[]
  try {
    names = await readdir(cacheDir)
  } catch {
    return
  }
  for (const name of names) {
    const path = join(cacheDir, name)
    try {
      if (now - (await stat(path)).mtimeMs > CHUNK_CACHE_TTL_MS) await rm(path, { force: true })
    } catch {
      // Another process just deleted it, or it cannot be read: cleanup is best effort and does not affect this
      // transcription.
    }
  }
}

/**
 * Converts one chunk's segment to the timeline of the whole recording, clamped to the chunk duration and to start no
 * earlier than the previous segment's end. The provider often reports a sentence end tens of milliseconds past the
 * actual chunk duration, which overlaps the next chunk's first sentence, and `RawAsrSchema` requires monotonic,
 * non-overlapping segments. Segments of zero length after clamping are dropped. Word timestamps are clamped into their
 * segment.
 */
function placeSegment(
  segment: AsrSegment,
  window: { readonly offsetMs: number; readonly durationMs: number; readonly notBeforeMs: number },
  index: number,
): AsrSegment | undefined {
  const sliceEnd = window.offsetMs + window.durationMs
  const start = Math.max(segment.start_ms + window.offsetMs, window.notBeforeMs, window.offsetMs)
  const end = Math.min(segment.end_ms + window.offsetMs, sliceEnd)
  if (!(end > start)) return undefined
  const words: AsrSegment["words"][number][] = []
  for (const word of segment.words) {
    const wordStart = Math.max(word.start_ms + window.offsetMs, start)
    const wordEnd = Math.min(word.end_ms + window.offsetMs, end)
    if (wordEnd > wordStart) words.push({ text: word.text, start_ms: wordStart, end_ms: wordEnd })
  }
  return { id: `segment-${index}`, start_ms: start, end_ms: end, text: segment.text, words }
}

export type ChunkTranscriber = (options: {
  readonly asr_hints?: AsrHints
  readonly filePath: string
  readonly bytes: Uint8Array
  /** Duration of this chunk; the usage ledger records audio seconds from it when the provider's response gives none. */
  readonly durationMs?: number
}) => Promise<AsrResult>

export type ChunkTranscription = {
  readonly segments: readonly AsrSegment[]
  /** Chunks that failed, with their time window in the whole recording; silence is not a failure. */
  readonly failedChunks: readonly { readonly start_ms: number; readonly end_ms: number }[]
}

/**
 * Transcribes chunks in order and caches finished chunks on disk, so a job retry resumes where it failed.
 *
 * The cache key is a hash of the model and the chunk bytes: ffmpeg cuts identical chunks from the same input, and a
 * model change cannot reuse old results. The cache lives in a local temporary directory. Entries used by a run are
 * deleted when all chunks are done, including on partial delivery, which also ends the job. Entries left by a transient
 * failure or a crash are removed by TTL on a later run. Failed chunks are never cached; silence may be cached as an
 * empty result.
 */
export async function transcribeChunks(
  chunkPaths: readonly string[],
  deps: {
    readonly asr_hints?: AsrHints
    readonly transcribe?: ChunkTranscriber
    readonly durationMs: (chunkPath: string) => Promise<number>
    readonly cacheDir: string
    readonly now?: () => number
    /** Model name for the cache key; defaults to the model in effect in the deployment configuration. */
    readonly model?: string
  },
): Promise<ChunkTranscription> {
  const transcribe = deps.transcribe ?? transcribeAudio
  // The cache key uses the model in effect, so a model change does not read old results.
  const model = deps.model ?? configuredAsrModel()
  await mkdir(deps.cacheDir, { recursive: true })
  await pruneExpired(deps.cacheDir, (deps.now ?? Date.now)())
  const used: string[] = []
  const segments: AsrSegment[] = []
  const failedChunks: { readonly start_ms: number; readonly end_ms: number }[] = []
  let firstFailure: DashScopeRequestError | undefined
  let offsetMs = 0
  let previousEndMs = 0
  for (const chunkPath of chunkPaths) {
    const bytes = await readFile(chunkPath)
    const key = createHash("sha256").update(model).update("\0").update(JSON.stringify(deps.asr_hints ?? {})).update("\0").update(bytes).digest("hex")
    const cachePath = join(deps.cacheDir, `${key}.json`)
    used.push(cachePath)
    let result: AsrResult | undefined
    try {
      result = JSON.parse(await readFile(cachePath, "utf8")) as AsrResult
    } catch {
      result = undefined
    }
    // The duration is measured first: the transcription request reports it to the usage ledger (a cached chunk makes no
    // request and is not counted).
    const durationMs = await deps.durationMs(chunkPath)
    if (result === undefined) {
      try {
        result = await transcribe({ filePath: chunkPath, bytes, durationMs, ...(deps.asr_hints === undefined ? {} : { asr_hints: deps.asr_hints }) })
      } catch (error) {
        if (isAsrSilenceError(error) || (
          chunkPaths.length === 1 && durationMs < MIN_TRAILING_AUDIO_CHUNK_MS
          && error instanceof DashScopeRequestError && error.status === 400
        )) {
          // A 400 on a very short whole recording is also treated as no speech, to cover the provider's unclassified
          // errors for too few samples.
          result = { text: "", segments: [] }
        } else if (error instanceof DashScopeRequestError && error.isInputRejection) {
          firstFailure ??= error
          failedChunks.push({ start_ms: offsetMs, end_ms: offsetMs + durationMs })
          offsetMs += durationMs
          continue
        } else {
          // Account and configuration errors abort the recording; 429, 5xx, network errors and timeouts keep the
          // finished caches and are left to the job retry.
          throw error
        }
      }
      // Write to a temporary name, then rename: a process killed mid-write never leaves half a JSON file.
      const partial = `${cachePath}.${process.pid}.tmp`
      await writeFile(partial, JSON.stringify(result))
      await rename(partial, cachePath)
    }
    // Text without timestamps: the whole chunk becomes one segment (coarse timing, no content lost).
    const chunkSegments: readonly AsrSegment[] = result.segments.length === 0 && result.text.trim() !== ""
      ? [{ id: "segment-1", start_ms: 0, end_ms: durationMs, text: result.text.trim(), words: [] }]
      : result.segments
    for (const segment of chunkSegments) {
      const placed = placeSegment(segment, { offsetMs, durationMs, notBeforeMs: previousEndMs }, segments.length + 1)
      if (placed === undefined) continue
      segments.push(placed)
      previousEndMs = placed.end_ms
    }
    offsetMs += durationMs
  }
  // With no deliverable text, a gap must not be reported as no speech. All silence with no failure still succeeds.
  if (firstFailure !== undefined && segments.length === 0) throw firstFailure
  for (const path of used) await rm(path, { force: true })
  return { segments, failedChunks }
}
