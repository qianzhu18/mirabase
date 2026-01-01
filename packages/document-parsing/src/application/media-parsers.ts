import { assertWithinSize, noRecallableDocument, emptyFileDocument } from '../domain/document-result.js'
import type { FilePayload, ParsedDocument } from '../domain/document.js'
import type { ParserAdapters } from '../ports/parsers.js'
import type { OcrLine } from '../domain/recognition.js'
import { assembleAudio, assembleOcr, audioSegmentsMeta, ocrRegionsMeta, toPagedBlock, type OcrBlock } from '../domain/recognition-assembly.js'
import { firstLineTitle, normalizeDocumentText, joinPages } from '../domain/document-text.js'
import { PermanentProcessingError } from '../domain/permanent.js'
import { ParsingNotConfiguredError } from '../domain/not-configured.js'
import { createRecognitionReader } from './recognition-reader.js'
import type { MediaParserPorts, MediaParserOptions, OcrRecognizer, PdfOcrSlice, RecognitionResult } from '../ports/media.js'
const MAX_PDF_BYTES = 64 * 1024 * 1024
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
/** Maximum recognition rounds per scanned-PDF slice (first run plus in-place retries). */
const PDF_SLICE_ROUNDS = 2
/**
 * A page whose text layer, after removing watermarks and headers/footers, has fewer non-whitespace characters than this
 * is treated as a scanned page and sent to recognition. Scanner apps stamp a line such as "Scanned by CamScanner" (19
 * characters) on every page, which must not make a scan pass as a text PDF.
 */
const MIN_TEXT_LAYER_CHARS = 20
/**
 * A line that appears on at least this share of the pages with text is treated as a watermark or header/footer, not as
 * page content.
 */
const BOILERPLATE_PAGE_RATIO = 0.5
const SLICE_CACHE_TTL_MS = 60 * 60 * 1000
const SLICE_CACHE_MAX_ENTRIES = 512
/**
 * Downgrade reason when no recognition command is configured. `processing/nrc-backfill.ts` searches stored downgrades for
 * its `MIRABASE_OCR_CMD is not configured` part (and for the older Chinese form) to find entries worth rerunning.
 */
const OCR_NOT_CONFIGURED = "MIRABASE_OCR_CMD is not configured; native text recognition skipped"
const VISION_NEEDS_BITMAP = "the vision model accepts bitmaps only and the PDF cannot be rendered to images (native canvas dependency missing); step skipped"

function nonWhitespaceLength(text: string): number {
  return text.replace(/\s+/gu, "").length
}

/**
 * Lines that appear on at least half of the pages with text (and on at least two pages): watermarks, headers and
 * footers.
 */
function boilerplateLines(pageTexts: readonly string[]): ReadonlySet<string> {
  const withText = pageTexts.filter((pageText) => pageText.trim() !== "")
  if (withText.length < 2) return new Set()
  const counts = new Map<string, number>()
  for (const pageText of withText) {
    for (const line of new Set(pageText.split("\n").map((candidate) => candidate.trim()))) {
      if (line !== "") counts.set(line, (counts.get(line) ?? 0) + 1)
    }
  }
  const threshold = Math.max(2, Math.ceil(withText.length * BOILERPLATE_PAGE_RATIO))
  return new Set([...counts].filter(([, count]) => count >= threshold).map(([line]) => line))
}

function withoutBoilerplate(pageText: string, boilerplate: ReadonlySet<string>): string {
  if (boilerplate.size === 0) return pageText
  return pageText.split("\n").filter((line) => !boilerplate.has(line.trim())).join("\n")
}

function planOcrSlices(pages: readonly number[], pagesPerSlice: number): readonly PdfOcrSlice[] {
  const slices: PdfOcrSlice[] = []
  let from: number | undefined
  let to = 0
  for (const page of pages) {
    if (from !== undefined && page === to + 1 && page - from < pagesPerSlice) {
      to = page
      continue
    }
    if (from !== undefined) slices.push({ from, to })
    from = page
    to = page
  }
  if (from !== undefined) slices.push({ from, to })
  return slices
}

/** `[2,3,4,7]` becomes `2-4, 7`. */
function describePages(pages: readonly number[]): string {
  return planOcrSlices(pages, Number.MAX_SAFE_INTEGER)
    .map((slice) => (slice.from === slice.to ? String(slice.from) : `${slice.from}-${slice.to}`))
    .join(", ")
}
function commandFailureReason(result: RecognitionResult): string {
  const stderr = result.stderr.trim().slice(0, 200)
  return result.spawnError ?? (stderr === "" ? "no error output" : stderr)
}

/** A URL, or a URL whose `/` the file system replaced with `:` (`https:::arxiv.org:pdf:…`). */
const URL_LIKE_TITLE = /^(?:https?:(?:\/\/|::)|www\.)/iu
/**
 * File names that editors often write into Title on export: `draft.docx`, `Microsoft Word - report.doc`, `untitled`.
 */
const FILENAME_LIKE_TITLE = /\.(?:pdf|docx?|pptx?|xlsx?|tex|dvi|ps|indd|pages|key|numbers|rtf|txt)$|^microsoft (?:word|powerpoint|excel) - |^untitled\b/iu
const MAX_METADATA_TITLE_CHARS = 300

/**
 * Returns the title from the PDF document information when it looks like a real title, otherwise undefined (the first
 * line of the text is used instead).
 */
export function usablePdfMetadataTitle(raw: string | undefined): string | undefined {
  const title = raw?.replace(/\s+/gu, " ").trim()
  if (title === undefined || title.length < 2 || title.length > MAX_METADATA_TITLE_CHARS) return undefined
  if (URL_LIKE_TITLE.test(title) || FILENAME_LIKE_TITLE.test(title)) return undefined
  return title
}

/**
 * Uses the PDF's own title when it has one and records the source in `meta.title_source`, so the parse stage can let a
 * declared title that is only a file name give way (`resolveDocumentTitle` in `ingest/stage-parse.ts`).
 */
function withPdfMetadataTitle(document: ParsedDocument, raw: string | undefined): ParsedDocument {
  const title = usablePdfMetadataTitle(raw)
  if (title === undefined) return document
  return { ...document, title, meta: { ...(document.meta ?? {}), title_source: "metadata" } }
}

/**
 * RawAsr text segments may not be empty; a failed chunk is reported as its own time range instead of a made-up
 * searchable sentence.
 */
const ASR_PARTIAL_PROTOCOL = "mirabase.asr-partial.v1"
type AsrFailedChunk = { readonly start_ms: number; readonly end_ms: number }

function readAsrPartialEnvelope(stdout: string): { readonly stdout: string; readonly failedChunks?: readonly AsrFailedChunk[] } {
  let decoded: unknown
  try {
    decoded = JSON.parse(stdout)
  } catch {
    return { stdout }
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return { stdout }
  const envelope = decoded as Record<string, unknown>
  if (envelope["protocol"] !== ASR_PARTIAL_PROTOCOL) return { stdout }
  const invalid = (): never => { throw new Error(`the ASR host command's partial-transcript envelope violates the contract (${ASR_PARTIAL_PROTOCOL}); rejected`) }
  const asr = envelope["asr"]
  const ranges = envelope["failed_chunks"]
  if (
    Object.keys(envelope).sort().join(",") !== "asr,failed_chunks,protocol"
    || typeof asr !== "object" || asr === null || Array.isArray(asr)
    || !Array.isArray(ranges) || ranges.length === 0 || ranges.length > 100_000
  ) return invalid()
  const failedChunks: AsrFailedChunk[] = []
  let previousEnd = 0
  for (const value of ranges) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid()
    const range = value as Record<string, unknown>
    const start = range["start_ms"]
    const end = range["end_ms"]
    if (
      Object.keys(range).sort().join(",") !== "end_ms,start_ms"
      || typeof start !== "number" || !Number.isFinite(start) || start < previousEnd
      || typeof end !== "number" || !Number.isFinite(end) || end <= start
    ) return invalid()
    failedChunks.push({ start_ms: start, end_ms: end })
    previousEnd = end
  }
  return { stdout: JSON.stringify(asr), failedChunks }
}

export function createMediaParsers(ports: MediaParserPorts, options: MediaParserOptions): Pick<ParserAdapters, 'parseImage' | 'parsePdf' | 'parseAudio'> {
  const { ocrPagesPerSlice, ocrMaxTotalPages } = options
  if (!Number.isInteger(ocrPagesPerSlice) || ocrPagesPerSlice <= 0 || !Number.isInteger(ocrMaxTotalPages) || ocrMaxTotalPages <= 0) {
    throw new RangeError('OCR page limits must be positive integers')
  }
  const { readOcrStdout, readAsrStdout } = createRecognitionReader(ports.validators)
type PdfSliceOutcome =
  | { readonly kind: "lines"; readonly lines: readonly OcrLine[] }
  /** `reason` says why this slice has no structured output (not upgraded, missing page numbers, contract violation). */
  | { readonly kind: "text"; readonly text: string; readonly reason: string }
  | { readonly kind: "empty" }
  | { readonly kind: "error"; readonly reason: string }

/**
 * Recognizes one slice of a scanned PDF: each slice is a separate host command call, told its page range through the
 * `OCR_PAGE_FROM` / `OCR_PAGE_TO` environment variables. The three outcomes stay separate instead of collapsing to
 * undefined as in `recognizeWithHostCommand`: a failed run can be retried, a run that found no text cannot.
 */
async function recognizePdfSlice(
  ocr: OcrRecognizer,
  file: FilePayload,
  slice: PdfOcrSlice,
): Promise<PdfSliceOutcome> {
  const result = await ocr.recognize(file, slice)
  if (result.status !== 0) {
    return { kind: "error", reason: `exit code ${result.status ?? "none"}: ${commandFailureReason(result)}` }
  }
  const outcome = readOcrStdout(result.stdout)
  if (outcome.kind === "text") {
    if (outcome.incomplete) return { kind: "error", reason: outcome.reason }
    // A plain-text slice is normalized by the same rules so that `cleanContent` (ingest/stage-parse.ts) is the identity
    // on the assembled text; otherwise one slice with CRLF output would cost the structured slices their region
    // coordinates.
    const text = normalizeDocumentText(outcome.text)
    return text === "" ? { kind: "empty" } : { kind: "text", text, reason: outcome.reason }
  }
  if (outcome.value.length === 0) return { kind: "empty" }
  const block = toPagedBlock(outcome.value, slice)
  if (block.kind === "lines") return { kind: "lines", lines: block.lines }
  return { kind: "text", text: outcome.value.map((line) => line.text).join("\n"), reason: block.reason }
}

  // Slices already recognized (keyed by the content digest from `ports.contentKey` plus the page range) are reused when
  // the job retries. The cache lives in process memory only: another process simply recognizes again with the same
  // result.
  const sliceCache = new Map<string, { readonly at: number; readonly outcome: PdfSliceOutcome }>()

  function sliceKey(fileKey: string, slice: PdfOcrSlice): string {
    return `${fileKey}:${slice.from}-${slice.to}`
  }

  async function recognizeSliceCached(
    ocr: OcrRecognizer,
    file: FilePayload,
    fileKey: string | undefined,
    slice: PdfOcrSlice,
  ): Promise<PdfSliceOutcome> {
    if (fileKey === undefined) return recognizePdfSlice(ocr, file, slice)
    const key = sliceKey(fileKey, slice)
    const cached = sliceCache.get(key)
    if (cached !== undefined && Date.now() - cached.at <= SLICE_CACHE_TTL_MS) return cached.outcome
    const outcome = await recognizePdfSlice(ocr, file, slice)
    if (outcome.kind !== "error") {
      sliceCache.delete(key)
      sliceCache.set(key, { at: Date.now(), outcome })
      for (const oldest of sliceCache.keys()) {
        if (sliceCache.size <= SLICE_CACHE_MAX_ENTRIES) break
        sliceCache.delete(oldest)
      }
    }
    return outcome
  }

  function forgetSlices(fileKey: string | undefined): void {
    if (fileKey === undefined) return
    for (const key of [...sliceCache.keys()]) {
      if (key.startsWith(`${fileKey}:`)) sliceCache.delete(key)
    }
  }

  function textLayerDocument(
    file: FilePayload,
    pageTexts: readonly string[],
    totalPages: number,
    downgrades: readonly string[],
  ): ParsedDocument {
    const paged = joinPages(pageTexts)
    return {
      content: paged.content,
      format: "text",
      meta: {
        filename: file.filename,
        modality: "pdf",
        pages: totalPages,
        // Half-open range (UTF-16 indices) of each page in the text; the index stage uses it to set chunk page numbers.
        page_ranges: paged.ranges,
        ...(downgrades.length === 0 ? {} : { downgrades }),
      },
      ...(firstLineTitle(paged.content) === undefined ? {} : { title: firstLineTitle(paged.content) as string }),
    }
  }

  /**
   * One recognition result: lines with position structure, or plain text when the command has no structured output.
   * Both go through `assembleOcr`.
   */
  type HostRecognition = { readonly lines: readonly OcrLine[] } | { readonly text: string }

  /**
   * The three outcomes of level 1 must stay separate. A run that found no text is a fact about the content and may be
   * stored as no recallable content; a run that failed (upstream 429 / 5xx, timeout, network) proves nothing and must
   * not conclude that the image has no text.
   */
  type HostOutcome =
    | { readonly kind: "recognized"; readonly value: HostRecognition }
    | { readonly kind: "partial"; readonly text: string; readonly contentFiltered: boolean }
    | { readonly kind: "failed"; readonly reason: string }
    | { readonly kind: "none" }

  /**
   * Level 1 of the recognition chain: the host's native recognition (MIRABASE_OCR_CMD). Images and scanned PDFs share
   * one command contract (`{input}` placeholder, exit code 0, text on stdout).
   */
  async function recognizeWithHostCommand(
    file: FilePayload,
    options: { readonly subject: string },
    downgrades: string[],
  ): Promise<HostOutcome> {
    if (ports.ocr === undefined) {
      downgrades.push(OCR_NOT_CONFIGURED)
      return { kind: "none" }
    }
    const recognized = await ports.ocr.recognize(file)
    if (recognized.status !== 0) {
      const reason = `native text recognition failed (exit code ${recognized.status ?? "none"}): ${commandFailureReason(recognized)}`
      downgrades.push(reason)
      return { kind: "failed", reason }
    }
    const outcome = readOcrStdout(recognized.stdout)
    if (outcome.kind === "text") {
      const text = normalizeDocumentText(outcome.text)
      if (outcome.incomplete) {
        downgrades.push(outcome.reason)
        return { kind: "partial", text, contentFiltered: outcome.contentFiltered === true }
      }
      if (text === "") {
        downgrades.push(`native text recognition found no text in the ${options.subject}`)
        return { kind: "none" }
      }
      downgrades.push(outcome.reason)
      return { kind: "recognized", value: { text } }
    }
    if (outcome.value.length === 0) {
      downgrades.push(`native text recognition found no text in the ${options.subject}`)
      return { kind: "none" }
    }
    return { kind: "recognized", value: { lines: outcome.value } }
  }


  /**
   * Builds the document from per-page PDF text (text layer or per-page recognition). The title is set separately by
   * `withPdfMetadataTitle`.
   */
  async function pdfDocument(
    file: FilePayload,
    { text, totalPages }: { readonly text: string | string[]; readonly totalPages: number },
  ): Promise<ParsedDocument> {
    const pageTexts = (Array.isArray(text) ? text : [String(text)]).map(normalizeDocumentText)
    const pageCount = Math.max(totalPages, pageTexts.length)
    const boilerplate = boilerplateLines(pageTexts)
    const meaningful = pageTexts.map((pageText) => withoutBoilerplate(pageText, boilerplate))
    const scanned: number[] = []
    for (let page = 1; page <= pageCount; page += 1) {
      if (nonWhitespaceLength(meaningful[page - 1] ?? "") < MIN_TEXT_LAYER_CHARS) scanned.push(page)
    }
    if (scanned.length === 0) return textLayerDocument(file, pageTexts, totalPages, [])

    const textLayer = joinPages(pageTexts)
    const allScanned = scanned.length === pageCount
    const downgrades = [
      allScanned && textLayer.content === ""
        ? `PDF text layer is empty (${totalPages} pages; treated as a scanned or image-only PDF)`
        : `pages ${describePages(scanned)}: text layer is empty or only watermark-like short text (${totalPages} pages; treated as scanned pages)`,
    ]
    if (ports.ocr === undefined) {
      downgrades.push(OCR_NOT_CONFIGURED)
      if (textLayer.content !== "") return textLayerDocument(file, pageTexts, totalPages, downgrades)
      // No text layer at all and no recognition capability (the vision model takes bitmaps only, and this repository
      // cannot render PDF pages). Nothing has shown that the file holds no text, so it is reported as recognition not
      // configured rather than no recallable content; the host reruns it once recognition is configured.
      throw new ParsingNotConfiguredError("ocr")
    }
    if (scanned.length > ocrMaxTotalPages) {
      if (allScanned) {
        throw new PermanentProcessingError(
          `the PDF has ${totalPages} pages, over the limit of ${ocrMaxTotalPages} pages for page-sliced OCR; `
            + `it is not sliced automatically, split it and upload again: ${file.filename}`,
        )
      }
      downgrades.push(`${scanned.length} scanned pages need recognition, over the OCR limit of ${ocrMaxTotalPages} pages; not recognised this time`)
      return textLayerDocument(file, pageTexts, totalPages, downgrades)
    }
    const ocr = ports.ocr
    // Each slice holds at most ocrPagesPerSlice consecutive scanned pages.
    const slices = planOcrSlices(scanned, ocrPagesPerSlice)
    const fileKey = ports.contentKey?.(file.bytes)
    const results: { readonly slice: PdfOcrSlice; readonly outcome: PdfSliceOutcome }[] = []
    for (const slice of slices) {
      results.push({ slice, outcome: await recognizeSliceCached(ocr, file, fileKey, slice) })
    }
    // Failed slices get one more in-place round: a single slice failure is mostly transient. Rate limits are not
    // handled here: the port throws ProviderRateLimitError and the job waits for quota.
    for (let round = 1; round < PDF_SLICE_ROUNDS; round += 1) {
      for (const [index, result] of results.entries()) {
        if (result.outcome.kind !== "error") continue
        results[index] = { slice: result.slice, outcome: await recognizeSliceCached(ocr, file, fileKey, result.slice) }
      }
    }

    // Slices still failing after the in-place retry fail the whole document as retryable; it is never published with
    // missing pages, which would stay unsearchable. Recognized slices remain cached, so the job retry does not rerun
    // them.
    const failed = results.filter(({ outcome }) => outcome.kind === "error")
    if (failed.length > 0) {
      const parts = failed.map(({ slice, outcome }) =>
        `pages ${slice.from}-${slice.to} (${outcome.kind === "error" ? outcome.reason : ""})`)
      const summary = failed.length === results.length
        ? `failed on all ${slices.length} slices`
        : `failed on ${failed.length}/${slices.length} slices (completed slices are reused on retry)`
      throw new Error(`page-sliced PDF OCR ${summary}: ${file.filename}: ${parts.join("; ")}`)
    }

    const blocks: OcrBlock[] = []
    const scannedPages = new Set(scanned)
    const sliceStartingAt = new Map(results.map((result) => [result.slice.from, result]))
    for (let page = 1; page <= pageCount; page += 1) {
      if (!scannedPages.has(page)) {
        const pageText = pageTexts[page - 1] ?? ""
        if (pageText !== "") blocks.push({ kind: "text", text: pageText, page })
        continue
      }
      const result = sliceStartingAt.get(page)
      if (result === undefined) continue
      const { slice, outcome } = result
      if (outcome.kind === "lines") {
        blocks.push({ kind: "lines", lines: outcome.lines })
      } else if (outcome.kind === "text") {
        downgrades.push(`pages ${slice.from}-${slice.to}: ${outcome.reason}`)
        // A plain-text slice gets no page numbers: it reports no per-line pages (same rule as toPagedBlock).
        blocks.push({ kind: "text", text: outcome.text })
      } else {
        downgrades.push(`pages ${slice.from}-${slice.to}: native text recognition found no text`)
        // When recognition finds nothing but the text layer has a few real characters (not a watermark), those are
        // kept.
        for (let own = slice.from; own <= slice.to; own += 1) {
          const leftover = meaningful[own - 1]?.trim() ?? ""
          if (leftover !== "") blocks.push({ kind: "text", text: leftover, page: own })
        }
      }
    }
    forgetSlices(fileKey)

    if (blocks.length === 0) {
      // Every slice ran and found no text: a rerun gives the same result, so this is no recallable content, not a
      // failure.
      downgrades.push(VISION_NEEDS_BITMAP)
      return noRecallableDocument(file, "pdf", downgrades)
    }

    const assembly = assembleOcr(blocks, { paged: true })
    const recognized = assembly.content
    return {
      content: recognized,
      format: "text",
      meta: {
        filename: file.filename,
        modality: "pdf",
        pages: totalPages,
        extractor: allScanned ? "native-ocr" : "pdf-text+native-ocr",
        downgrades,
        // page_ranges covers text-layer pages and slices with structured output; plain-text slices have no page
        // numbers, and the locators of their chunks fall back to headings.
        ...(assembly.lines.length === 0 ? {} : { ocr_regions: ocrRegionsMeta(assembly) }),
        ...(assembly.pageRanges.length === 0 ? {} : { page_ranges: assembly.pageRanges }),
      },
      ...(firstLineTitle(recognized) === undefined ? {} : { title: firstLineTitle(recognized) as string }),
    }

  }
  return {
    async parseImage(file) {
      assertWithinSize(file, MAX_IMAGE_BYTES, "image")
      if (file.bytes.byteLength === 0) return emptyFileDocument(file, "image")
      const downgrades: string[] = []

      const host = await recognizeWithHostCommand(
        file,
        { subject: "image" },
        downgrades,
      )
      if (host.kind === "recognized") {
        const recognized = host.value
        // One image is one page (paged: false): the page number is always 1 and no page_ranges are produced.
        const assembly = assembleOcr(
          ["lines" in recognized ? { kind: "lines", lines: recognized.lines } : { kind: "text", text: recognized.text }],
          { paged: false },
        )
        const text = assembly.content
        return {
          content: text,
          format: "text",
          meta: {
            filename: file.filename,
            modality: "image",
            extractor: "native-ocr",
            // The only data source for locating an image citation to its OCR region.
            ...(assembly.lines.length === 0 ? {} : { ocr_regions: ocrRegionsMeta(assembly) }),
            ...(downgrades.length === 0 ? {} : { downgrades }),
          },
          ...(firstLineTitle(text) === undefined ? {} : { title: firstLineTitle(text) as string }),
        }
      }

      let visionFailed = false
      try {
        const described = await ports.vision.describe(file)
        if (described !== "") {
          return {
            content: described,
            format: "text",
            meta: {
              filename: file.filename,
              modality: "image",
              extractor: "vision",
              vision_model: ports.vision.model,
              ...(downgrades.length === 0 ? {} : { downgrades }),
            },
            ...(firstLineTitle(described) === undefined ? {} : { title: firstLineTitle(described) as string }),
          }
        }
        downgrades.push("the vision model returned empty content")
      } catch (error) {
        visionFailed = true
        downgrades.push(
          `vision model unavailable (not configured or not running): ${error instanceof Error ? error.message : String(error)}`,
        )
      }

      if (host.kind === "partial" && host.text !== "") {
        return {
          content: host.text,
          format: "text",
          meta: { filename: file.filename, modality: "image", extractor: "native-ocr", downgrades },
          ...(firstLineTitle(host.text) === undefined ? {} : { title: firstLineTitle(host.text) as string }),
        }
      }

      // The recognition command failed and no other source produced text, so whether the image has text is unknown:
      // throw and let the job retry normally instead of storing no recallable content.
      // The file name goes after the first colon: the engine log keeps only the part before it.
      if (host.kind === "failed" || (host.kind === "partial" && !host.contentFiltered)) {
        throw new Error(`image text recognition failed: ${file.filename}: ${downgrades.join("; ")}`)
      }
      // Without a recognition command the vision model is the only source, and its failure proves nothing either. If
      // the vision model was never configured, the environment has no image recognition: report not configured. If it
      // was configured, the failure is retryable. Only a completed run that returns nothing (visionFailed false) is no
      // recallable content.
      if (ports.ocr === undefined && visionFailed) {
        if (ports.vision.configured === false) throw new ParsingNotConfiguredError("ocr")
        throw new Error(`image vision recognition failed: ${file.filename}: ${downgrades.join("; ")}`)
      }
      return noRecallableDocument(file, "image", downgrades)
    },

    // Scanned and image-only PDFs use the same recognition chain, sliced by page: each slice is a separate host command
    // call and results are joined in page order, because one call cannot finish many pages within the command timeout.
    //
    // Recognition is decided per page: a page whose text layer is empty or holds only watermark-like text is sent to
    // recognition and merged in page order with the pages whose text layer is intact.
    async parsePdf(file) {
      assertWithinSize(file, MAX_PDF_BYTES, "pdf")
      if (file.bytes.byteLength === 0) return emptyFileDocument(file, "pdf")
      const extracted = await ports.pdf.extract(file)
      return withPdfMetadataTitle(await pdfDocument(file, extracted), extracted.title)
    },

    async parseAudio(file) {
      // Video arrives two ways: video/* routed here by ingest, and files with a missing mime or wrong extension
      // corrected here by magic number. Both use the ASR command; only the stored modality differs, so downstream can
      // emit real audio-range locators.
      const modality = ports.isVideo(file) ? "video" : "audio"
      if (file.bytes.byteLength === 0) return emptyFileDocument(file, modality)
      if (ports.asr === undefined) {
        // A missing dependency is not a failure of this content, and retries cannot help. The job ends as
        // not_configured and is rerun once the command is configured.
        throw new ParsingNotConfiguredError("asr")
      }
      const result = await ports.asr.transcribe(file)
      if (result.status !== 0) {
        throw new Error(`whisper failed (exit code ${result.status ?? "none"}): ${commandFailureReason(result)}`)
      }
      const { stdout, failedChunks } = readAsrPartialEnvelope(result.stdout)
      const outcome = readAsrStdout(stdout)
      // A partial-transcript envelope must keep a trustworthy timeline; a broken envelope is rejected, never stored as
      // JSON text.
      if (failedChunks !== undefined) {
        if (outcome.kind !== "structured") throw new Error("the ASR partial transcript's timeline violates the contract; rejected")
        let index = 0
        for (const range of failedChunks) {
          while ((outcome.value.segments[index]?.end_ms ?? Infinity) <= range.start_ms) index += 1
          const segment = outcome.value.segments[index]
          if (segment !== undefined && segment.start_ms < range.end_ms) {
            throw new Error("a failed range of the ASR partial transcript overlaps a transcribed segment; rejected")
          }
        }
      }
      if (outcome.kind === "text") {
        if (outcome.text === "") {
          // The command succeeded with no words: the audio has no speech. A rerun gives the same result, so this is no
          // recallable content.
          return noRecallableDocument(
            file,
            modality,
            [modality === "video"
              ? "transcription ran, but the video has no audio track or no transcribable speech"
              : "transcription ran, but the audio has no transcribable speech"],
          )
        }
        return {
          content: outcome.text,
          format: "text" as const,
          meta: { filename: file.filename, modality, downgrades: [outcome.reason] },
        }
      }
      // The only data source for timestamped transcripts and time locators. The text holds only the transcript; the
      // timeline goes in meta.
      const assembly = assembleAudio(outcome.value)
      return {
        content: assembly.content,
        format: "text" as const,
        meta: {
          filename: file.filename,
          modality,
          audio_segments: audioSegmentsMeta(assembly),
          ...(failedChunks === undefined ? {} : {
            downgrades: ["asr_chunk_failed"],
            asr_partial: true,
            asr_failed_chunks: failedChunks,
          }),
        },
      }
    },

  }
}

