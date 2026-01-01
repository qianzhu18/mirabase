import { AsrHintsSchema, type AsrHints } from "../recognition/asr-hints.js"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { isolatedEbookFile, isolatedEmailFile, isolatedTextFile } from "../adapters/extraction.js"
import { classifyLegacyOffice, legacyOfficeEnabled } from "../adapters/legacy-office-config.js"
import { EBOOK_LIMITS } from "../adapters/ebook-common.js"
import { ingestVideo, MAX_VIDEO_BYTES, probeVideoFile, type VideoFile } from "../adapters/video.js"
import type { Transaction } from "@mirabase/database"
import { withDocumentOutline } from "../entries/document-outline.js"
import { ParsingNotConfiguredError, startsWithBytes, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"
import {
  classifyFilePayload,
  classifyFile,
  declaredTypeMismatch,
  normalizeDocumentText,
  parseOfficeFileIsolated,
  probeMediaDurationMs,
} from "../adapters/parsers.js"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { developerApiEnabled } from "../developer-api/config.js"
import { readCaptureBytes } from "../entries/capture-origin.js"
import { recordProcessingEvent } from "../change-feed/feed.js"
import { settleFreshText } from "../fresh-text/buffer.js"
import { withCaptureFile } from "../entries/capture-file.js"
import type { Engine } from "../engine.js"
import { newId } from "../ids.js"
import { commitFencedJob } from "../jobs/fencing.js"
import { assertActiveLease } from "../jobs/lease-guard.js"
import { JobNotConfiguredError } from "../jobs/types.js"
import type { ProcessingRunId } from "../processing-contracts.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { recordCaptureStage, recordDocumentStage } from "../processing/lineage-stage.js"
import { LineageStateError } from "../processing/lineage-types.js"
import { isCitationReferenceText, isMirabaseAnswerSelfReference } from "../processing/source-quality.js"
import { durableIndexEligible } from "../authority/tier-policy.js"
import { scheduleProjectionRemoval } from "../search-projection/refresh.js"
import { captureText, loadCapture, type LoadedCapture } from "./capture-source.js"
import { insertJob } from "./enqueue.js"
import type { JobRow } from "./job-row.js"
import { entryRetiredForProcessing } from "./stage-deletion.js"
import { reconcileDistillationWithoutPublish } from "./stage-distill.js"
import { releaseSupersededBy } from "./stage-relate.js"
import { markHighlightsAgainstVersion, pruneSupersededVersionSearchData } from "./stage-publish.js"
import { clearSummaryIfContentChanged } from "./stage-summarize.js"
import { isUrlLikeTitle, readableUrlTitle } from "../recall/title-quality.js"
import { NATIVE_NOTE_MEDIA_TYPE } from "../entries/native-note.js"
import { parseNativeNote } from "./native-note-parse.js"
import { prepareTableGrids, storeTableGrids } from "../tables/storage.js"

const MAX_BUFFERED_FILE_BYTES = 100 * 1024 * 1024

// Flips the public status from accepted to processing. This is the only `versions` write outside `commitFencedJob`, so
// it checks the lease itself: `assertActiveLease` locks the `jobs` row FOR UPDATE in the same transaction and throws
// `JobLeaseLostError` without writing.
//
// Without the check, a worker that stalls past its lease could overwrite `published` with `processing` after another
// worker finished the version, and nothing would correct it.
async function markVersionProcessing(engine: Engine, job: JobRow): Promise<void> {
  await engine.db.transaction(async (tx) => {
    await assertActiveLease(tx, job)
    await tx.query(
      "UPDATE versions SET status = 'processing', error = NULL, updated_at = now() WHERE id = $1",
      [job.version_id],
    )
  })
}

/**
 * A public write with `url` and `html` also carries the client's own extracted text (`fallback_text`). Server parsing
 * of the html wins; the client text is used only when parsing throws or extracts nothing, so an unknown site does not
 * fail the entry or end as no recallable content.
 */
async function parseUrlWithFallback(
  engine: Engine,
  payload: { url: string; html?: string; fallback_text?: string },
): Promise<ParsedDocument> {
  const fallback = payload.fallback_text?.trim()
  if (fallback === undefined || fallback === "") return engine.parsers.parseUrl(payload.url, payload.html)
  let parsed: ParsedDocument
  try {
    parsed = await engine.parsers.parseUrl(payload.url, payload.html)
  } catch {
    return { ...(await engine.parsers.parseText(fallback)), meta: { url: payload.url, parse_fallback: "client_text" } }
  }
  if (parsed.content.trim() !== "" || parsed.noRecallableContent !== undefined) return parsed
  const fromClient = await engine.parsers.parseText(fallback)
  return { ...fromClient, ...(parsed.title === undefined ? {} : { title: parsed.title }), meta: { ...(parsed.meta ?? {}), parse_fallback: "client_text" } }
}

async function parseCapture(engine: Engine, job: JobRow): Promise<ParsedDocument> {
  const versionId = job.version_id
  const capture = await loadCapture(engine, versionId)
  if (capture === undefined) throw new Error(`capture missing for version ${versionId}`)

  switch (capture.kind) {
    case "content":
      return engine.parsers.parseText(await captureText(engine, job.tenant, capture))
    case "url": {
      // `html` is the optional client-rendered DOM; older payloads carry only `url`.
      const payload = JSON.parse(await captureText(engine, job.tenant, capture)) as {
        url: string
        html?: string
        cover_blob_ref?: string
        fallback_text?: string
      }
      const parsed = await parseUrlWithFallback(engine, payload)
      if (payload.cover_blob_ref === undefined) return parsed
      return {
        ...parsed,
        meta: {
          ...(parsed.meta ?? {}),
          // The client already uploaded the cover bytes as a local blob, which is more reliable than an external URL
          // that can expire or block hotlinking.
          coverUrl: `/v1/blobs/${payload.cover_blob_ref}`,
        },
      }
    }
    case "record": {
      const fields = JSON.parse(await captureText(engine, job.tenant, capture)) as Record<string, string>
      return engine.parsers.parseRecord(fields)
    }
    case "event": {
      const payload = JSON.parse(await captureText(engine, job.tenant, capture)) as {
        name: string
        payload: Record<string, string>
      }
      return engine.parsers.parseEvent(payload.name, payload.payload)
    }
    case "file": {
      // The original is in local L0 or in the external object store (migration 0030). Use `job.tenant`: external
      // objects are isolated per tenant, and a process-wide constant would read another tenant's prefix.
      const filename = typeof capture.meta["filename"] === "string" ? capture.meta["filename"] : "upload.bin"
      const mime = typeof capture.meta["mime"] === "string" ? capture.meta["mime"] : "application/octet-stream"
      const hints = AsrHintsSchema.optional().parse(capture.meta["asr_hints"])
      const hintOptions = hints === undefined ? {} : { asr_hints: hints }
      const declared = classifyFile(filename, mime, engine.env)
      // Audio and generic types may also contain video. Stream to disk and classify from a bounded header so a whole
      // video is never buffered before sniffing. Documents with a clear type keep their parsers; e-books are held to 64
      // MiB before reading.
      const genericMime = ["", "application/octet-stream", "binary/octet-stream", "application/unknown", "application/binary"].includes(mime.split(";", 1)[0]?.trim().toLowerCase() ?? "")
      if (developerApiEnabled(engine.env)) assertDeclaredSizeFits(capture, parseByteLimit(declared))
      if (declared === "video" || declared === "audio" || (declared === "text" && genericMime)) {
        return withCaptureFile(engine, job.tenant, capture.origin, parseByteLimit(declared), async (original) => {
          const header = { bytes: original.header, filename, mime }
          if (capture.origin.location === "object") await verifyObjectCapture(engine, job, capture, header, original.contentHash)
          const media = { path: original.path, byteLength: original.byteLength, filename, mime }
          const hintedModality = classifyFilePayload(header, engine.env)
          // An MP4 `moov` box can sit at the end of the file and a WebM video track can lie outside the header window.
          // These containers are classified by ffprobe from disk instead of being read into memory.
          const sharedContainer = hintedModality !== "image" && (startsWithBytes(original.header.subarray(4), [0x66, 0x74, 0x79, 0x70])
            || startsWithBytes(original.header, [0x1a, 0x45, 0xdf, 0xa3]))
          const video = declared !== "video" && sharedContainer ? await probeVideoFile(media) : hintedModality === "video"
          if (video) {
            return transcribeVideo(engine, job, media, hints)
          }
          return parseCapturedFile(engine, job, { bytes: await readFile(original.path), filename, mime, ...hintOptions }, sharedContainer ? "audio" : undefined)
        })
      }
      const bytes = await readCaptureBytes(engine, job.tenant, capture.origin, parseByteLimit(declared))
      const file: FilePayload = { bytes, filename, mime, ...hintOptions }
      if (capture.origin.location === "object") await verifyObjectCapture(engine, job, capture, file)
      if (mime === NATIVE_NOTE_MEDIA_TYPE) return parseNativeNote(engine, bytes)
      return parseCapturedFile(engine, job, file)
    }
    default:
      break
  }
  throw new Error(`unsupported capture kind ${capture.kind}`)
}

/**
 * Returns the largest file the parser handles. This is a memory and transcription limit, not a storage limit:
 * `MIRABASE_OBJECT_STORE_MAX_BYTES` does not affect it.
 */
function parseByteLimit(declared: ReturnType<typeof classifyFile>): number {
  if (declared === "video") return MAX_VIDEO_BYTES
  return declared === "ebook" ? EBOOK_LIMITS.fileBytes : MAX_BUFFERED_FILE_BYTES
}

/**
 * Rejects by declared size without reading a byte. The declared size was verified at write time. Failing at read time
 * instead would retry with backoff and call the provider every time. The original stays readable; only this version is
 * not indexed.
 *
 * Applies only to the developer API. With the developer API off an oversized file fails at read time, and that retry count and
 * error text are visible behavior that must not change while the switch is off.
 */
function assertDeclaredSizeFits(capture: LoadedCapture, limit: number): void {
  const size = capture.meta["size"]
  if (typeof size === "number" && size > limit) {
    throw new PermanentProcessingError(`document_too_large: file exceeds the ${String(limit)}-byte parse limit`)
  }
}

async function parseCapturedFile(engine: Engine, job: JobRow, file: FilePayload, measuredModality?: "audio"): Promise<ParsedDocument> {
  // RTF can look like ordinary text, so disabling conversion must also guard
  // captures accepted by older upload routes or queued before the flag changed.
  if (classifyLegacyOffice(file.filename, file.mime) !== undefined && !legacyOfficeEnabled(engine.env)) {
    throw new PermanentProcessingError("unsupported file type: legacy Office conversion is disabled")
  }
  switch (measuredModality ?? classifyFilePayload(file, engine.env)) {
    case "image": {
      const parsed = await engine.parsers.parseImage(file)
      // Tagged by the modality of the original, not by `source_type`: an image may have been stored as a generic file.
      return { ...parsed, meta: { ...(parsed.meta ?? {}), modality: "image",
        ...(isMirabaseAnswerSelfReference(parsed.content) ? { self_reference: true } : {}),
      } }
    }
    case "pdf":
      return parsePdfOrNotConfigured(engine, file)
    case "audio":
      return transcribe(engine, job, file)
    case "video":
      throw new Error("video original must be processed from a streamed file")
    case "ebook":
      return isolatedEbookFile(file)
    case "office":
      return parseOfficeFileIsolated(file, engine.env)
    case "email":
      return isolatedEmailFile(file)
    case "text":
      // Web page files go through content extraction so tags and scripts stay out of the text. Other files use
      // `parseTextFile`, which records encoding fallbacks in meta. Both run in the isolated parser thread
      // (`adapters/extraction.ts`).
      return isolatedTextFile(file)
  }
}

/**
 * Parses a PDF. A scanned PDF in an environment without OCR becomes the job's `not_configured` terminal state, the same
 * channel as images and audio, so a retry after OCR is configured can recover it.
 */
async function parsePdfOrNotConfigured(engine: Engine, file: FilePayload): Promise<ParsedDocument> {
  try {
    return await engine.parsers.parsePdf(file)
  } catch (error) {
    if (error instanceof ParsingNotConfiguredError) throw new JobNotConfiguredError(error.slot)
    throw error
  }
}

/**
 * Verifies a directly uploaded original the first time its bytes are read, before parsing:
 *
 * 1. Checksum: the declared SHA-256. A single-part upload has it signed into the presigned PUT; completing a multipart
 *    upload cannot verify the whole-object checksum (`object-store/s3.ts`).
 * 2. Type: the declared mime and filename against the magic bytes (`declaredTypeMismatch`), because routing relies on
 *    the declaration.
 *
 * A mismatch fails permanently without parsing or publishing; a retry would read the same bytes. Only after both pass
 * is the source hash recorded in lineage: until then it is only a declared value (`entries/entry-version.ts`, `object`
 * branch).
 */
async function verifyObjectCapture(engine: Engine, job: JobRow, capture: LoadedCapture, file: FilePayload, actual = hashBytes(file.bytes)): Promise<void> {
  const recorded = await engine.db.query<{ readonly content_hash: string }>(
    `SELECT content_hash FROM artifacts
      WHERE kind = 'capture' AND source_table = 'captures' AND source_id = $1
      LIMIT 1`,
    [capture.id],
  )
  const declaredInMeta = capture.meta["declared_checksum_sha256"]
  // Entries created before the declared value was stored in meta recorded it in lineage instead.
  const declared = typeof declaredInMeta === "string" ? declaredInMeta : recorded.rows[0]?.content_hash
  if (declared !== undefined && declared !== actual) {
    throw new PermanentProcessingError(
      "upload_integrity_mismatch: the uploaded file does not match the declared checksum_sha256; upload it again",
    )
  }
  const looksLike = declaredTypeMismatch(file, engine.env)
  if (looksLike !== undefined) {
    throw new PermanentProcessingError(
      `upload_type_mismatch: the uploaded file is declared as ${file.mime || "an unknown type"}, but its content is ${looksLike}; check the file and upload it again`,
    )
  }
  if (recorded.rows[0] !== undefined) return
  // Recorded while holding the `jobs` row lock: nothing is written after the lease changes hands, and two concurrent
  // parses of one version record it once.
  await engine.db.transaction(async (tx) => {
    await assertActiveLease(tx, job)
    await recordCaptureStage(tx, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
      captureId: capture.id,
      contentHash: actual,
      ...(file.mime === "" ? {} : { mediaType: file.mime }),
    })
  })
}

/**
 * Transcribes audio or video and records one `transcribe` usage row per lease. Usage is recorded as soon as the result
 * arrives, not at commit: the provider has been paid even if the lease is lost or the commit fails.
 *
 * An empty file is never sent and not recorded. An unconfigured or failed transcription throws and is not recorded. A
 * transcription that finds no speech is recorded.
 */
async function transcribe(engine: Engine, job: JobRow, file: FilePayload): Promise<ParsedDocument> {
  const parsed = await engine.parsers.parseAudio(file)
  if (file.bytes.byteLength > 0) await recordTranscriptionUsage(engine, job, parsed, (await measureMediaMs(file)) ?? transcriptEndMs(parsed) ?? 0)
  return parsed
}

async function transcribeVideo(engine: Engine, job: JobRow, file: VideoFile, hints?: AsrHints): Promise<ParsedDocument> {
  const result = await ingestVideo(file, (audio) => engine.parsers.parseAudio({ ...audio, ...(hints === undefined ? {} : { asr_hints: hints }) }))
  // A video that is too long or has no audio track never reaches ASR; only real transcriptions are billed. Uses the
  // duration of the original video, not the end time of the last sentence.
  if (result.transcribed) await recordTranscriptionUsage(engine, job, result.document, result.durationMs ?? transcriptEndMs(result.document) ?? 0)
  return result.document
}

async function recordTranscriptionUsage(
  engine: Engine,
  job: JobRow,
  parsed: ParsedDocument,
  mediaMs: number,
): Promise<void> {
  await engine.db.query(
    `INSERT INTO llm_usage_events (
       id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens, media_ms
     ) VALUES ($1, $2, 'transcribe', $3, 1, 0, $4, 0, $5)
     ON CONFLICT (id) DO NOTHING`,
    [`transcribe_${job.leaseToken}`, job.tenant, job.id, parsed.content.length, mediaMs],
  )
}

/**
 * Measures the media duration with the same ffprobe the transcription adapter uses (`probeMediaDurationMs`). Returns
 * undefined when it cannot be measured; the caller falls back to the transcript timeline.
 */
async function measureMediaMs(file: FilePayload): Promise<number | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "mirabase-media-length-"))
  try {
    const path = join(dir, "media")
    await writeFile(path, file.bytes)
    return await probeMediaDurationMs(path)
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function transcriptEndMs(parsed: ParsedDocument): number | undefined {
  const audio = parsed.meta?.["audio_segments"]
  if (typeof audio !== "object" || audio === null) return undefined
  const segments = (audio as { readonly segments?: unknown }).segments
  if (!Array.isArray(segments) || segments.length === 0) return undefined
  const end = (segments.at(-1) as { readonly end_ms?: unknown } | undefined)?.end_ms
  return typeof end === "number" && Number.isSafeInteger(end) && end >= 0 ? end : undefined
}

/**
 * Meta keys recorded at parse time that are bound to text offsets. Every offset-bound key must be listed here: when
 * cleaning changes the text they are all dropped, because a shifted offset is worse than none.
 */
const POSITIONAL_META_KEYS = ["page_ranges", "dom_anchor", "ocr_regions", "audio_segments"]

/**
 * Returns the value for `documents.title`: the title the caller declared wins; otherwise the parser's first-line guess
 * (`firstLineTitle` in `adapters/parsers.ts`).
 *
 * The declared title is stored in `captures.provenance.title` and shown to users, while `documents.title` is added to
 * the index text of every chunk (`chunkIndexText`). If they differ, the words of the visible title never reach
 * full-text search or embeddings.
 *
 * Only the title is affected, never the content. An empty or whitespace-only declared title counts as not declared,
 * because provenance is free-form JSON. The declared title is not truncated, so it stays equal to
 * `captures.provenance.title`.
 */
export function resolveDocumentTitle(
  provenance: Record<string, unknown>,
  parsed: ParsedDocument,
): string | null {
  const raw = provenance["title"]
  const declared = typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined
  const guessed = parsed.title?.trim() === "" ? undefined : parsed.title
  // A URL used as a title does not override the parser's title. When the declared title is only the filename and the
  // PDF carries its own title, the PDF title wins. A title the user edited still wins.
  if (declared !== undefined && !isUrlLikeTitle(declared) && !isBareFilename(declared, parsed)) return declared
  if (guessed !== undefined && !isUrlLikeTitle(guessed)) return guessed
  const fallback = declared ?? guessed
  return fallback === undefined ? null : isUrlLikeTitle(fallback) ? readableUrlTitle(fallback) : fallback
}

function isBareFilename(declared: string, parsed: ParsedDocument): boolean {
  if (parsed.meta?.["title_source"] !== "metadata") return false
  const filename = parsed.meta["filename"]
  if (typeof filename !== "string" || filename.trim() === "") return false
  const name = filename.trim()
  return declared === name || declared === name.replace(/\.[^.]+$/u, "")
}

function cleanContent(document: ParsedDocument): ParsedDocument {
  const content = normalizeDocumentText(document.content)
  if (content === document.content) return document
  const meta = document.meta ?? {}
  if (!POSITIONAL_META_KEYS.some((key) => key in meta)) return { ...document, content }
  const kept = Object.fromEntries(Object.entries(meta).filter(([key]) => !POSITIONAL_META_KEYS.includes(key)))
  const downgrades = Array.isArray(meta["downgrades"]) ? (meta["downgrades"] as unknown[]) : []
  return {
    ...document,
    content,
    meta: {
      ...kept,
      downgrades: [...downgrades, "content cleaning changed the parser output; position structure dropped (offsets are no longer reliable)"],
    },
  }
}

export async function runParse(engine: Engine, job: JobRow, runId: ProcessingRunId): Promise<void> {
  await markVersionProcessing(engine, job)
  let parsed = cleanContent(await parseCapture(engine, job))
  // The chunker excludes citation pointers, so having no content is normal here. The text is kept for reading and not
  // reported as an index failure.
  if (parsed.noRecallableContent === undefined && isCitationReferenceText(parsed.content)) {
    const reason = "the content is only internal reference links; nothing can be recalled on its own"
    const downgrades = Array.isArray(parsed.meta?.["downgrades"]) ? parsed.meta["downgrades"] : []
    parsed = { ...parsed, noRecallableContent: reason,
      meta: { ...(parsed.meta ?? {}), outcome: "no_recallable_content", downgrades: [...downgrades, reason] },
    }
  }
  // When the parser declares no recallable content, empty content is expected, not a failure. The document is stored
  // (meta keeps each downgrade reason) but not chunked or published, no next stage is scheduled, and the version stays
  // in this terminal state.
  const noRecallableContent = parsed.noRecallableContent
  if (noRecallableContent === undefined && parsed.content === "") {
    throw new LineageStateError("EMPTY_OUTPUT", "parse produced empty content")
  }
  const capture = await loadCapture(engine, job.version_id)
  if (capture === undefined) {
    throw new LineageStateError(
      "MATERIALIZED_SOURCE_MISSING",
      `capture missing for version ${job.version_id}`,
    )
  }
  const documentId = newId("doc")
  const entryResult = await engine.db.query<{
    readonly tier: "knowledge" | "memory" | "footprint"
    readonly memory_confirmed: boolean
  }>("SELECT tier, memory_confirmed FROM entries WHERE id = $1 AND tenant = $2", [job.entry_id, job.tenant])
  const entry = entryResult.rows[0]
  if (entry === undefined) throw new LineageStateError("MATERIALIZED_SOURCE_MISSING", "entry missing for parse")
  const nextStage = durableIndexEligible(entry.tier, entry.memory_confirmed) ? "index" : "publish"
  // The character limit is checked before storing, with the same number and error string as intake, text parsing and
  // index. Only tiers that will be indexed are checked: the limit protects chunking and embedding, and unconfirmed
  // memories and footprints go straight to publish.
  if (nextStage === "index" && parsed.content.length > CONTENT_MAX_CHARS) {
    throw new PermanentProcessingError(
      `document_too_large: document has ${parsed.content.length} characters, limit is ${CONTENT_MAX_CHARS}; split it into smaller documents`,
    )
  }
  parsed = await prepareTableGrids(engine, job, runId, parsed)
  await commitFencedJob(engine.db, job, async (tx) => {
    // The entry is deleted and its derived data cleaned: do not reinsert the text (see `entryRetiredForProcessing`).
    if (await entryRetiredForProcessing(tx, job, runId)) return
    parsed = await storeTableGrids(engine, tx, job, runId, capture.id, parsed)
    await tx.query("DELETE FROM documents WHERE version_id = $1", [job.version_id])
    await tx.query(
      "INSERT INTO documents (id, version_id, title, content, content_format, meta) VALUES ($1, $2, $3, $4, $5, $6)",
      [
        documentId,
        job.version_id,
        resolveDocumentTitle(capture.provenance, parsed),
        parsed.content,
        parsed.format,
        // The outline (`documents.meta.outline`) is taken from the stored text, after cleaning and table rendering.
        JSON.stringify(withDocumentOutline(parsed.meta, parsed.content)),
      ],
    )
    await recordDocumentStage(tx, {
      tenant: job.tenant,
      entryId: job.entry_id,
      versionId: job.version_id,
      captureId: capture.id,
      documentId,
      contentHash: hashBytes(parsed.content),
      mediaType: parsed.format === "text" ? "text/plain" : `text/${parsed.format}`,
      runId,
    })
    if (noRecallableContent === undefined) {
      await insertJob(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id, stage: nextStage, after: job.id })
      return
    }
    // `error` stays NULL: this is not an error. The downgrade reasons are in `documents.meta.downgrades`.
    await tx.query(
      "UPDATE versions SET status = 'no_recallable_content', error = NULL, updated_at = now() WHERE id = $1",
      [job.version_id],
    )
    await adoptEmptiedEdit(tx, engine, job)
    await settleFreshText(tx, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id })
    recordProcessingEvent(tx, {
      entryId: job.entry_id, versionId: job.version_id, op: "processed", detail: { state: "no_content", degraded: false },
    })
  })
}

/**
 * Makes an edit that ends as no recallable content the current version and takes down the search data of the previous
 * one.
 *
 * An emptied note is the user's content: parsing completed and the result is nothing. Otherwise the old version would
 * stay current and searchable.
 *
 * All four conditions must hold:
 * - The version is an edit: the capture's provenance has `updated_from` (written by `writeEntryUpdate`).
 * - It is not the target of a reprocess, which copies the source version's provenance including `updated_from`.
 * - It is still the latest version; otherwise the newer edit decides.
 * - A current version exists and is a different version.
 *
 * Failures do not take this path: after a transient parse failure the old version stays current, because a failure
 * proves nothing about the content.
 *
 * After the switch the same follow-up as a publish runs: the summary is invalidated by content fingerprint, chunks,
 * vectors and centroids of versions that are neither current nor latest are deleted, highlights are marked stale
 * against the new text, and the external projection is removed.
 */
async function adoptEmptiedEdit(tx: Transaction, engine: Engine, job: JobRow): Promise<void> {
  const before = await tx.query<{ readonly current_version_id: string | null }>(
    "SELECT current_version_id FROM entries WHERE id = $1 FOR UPDATE",
    [job.entry_id],
  )
  const switched = await tx.query<{ readonly id: string }>(
    `UPDATE entries e
        SET current_version_id = $1, updated_at = now()
      WHERE e.id = $2
        AND e.latest_version_id = $1
        AND e.current_version_id IS NOT NULL
        AND e.current_version_id <> $1
        AND EXISTS (
          SELECT 1 FROM captures c
           WHERE c.version_id = $1 AND c.provenance ->> 'updated_from' IS NOT NULL
        )
        AND NOT EXISTS (SELECT 1 FROM reprocess_requests rr WHERE rr.target_version_id = $1)
      RETURNING e.id`,
    [job.version_id, job.entry_id],
  )
  if (switched.rows.length === 0) return
  await clearSummaryIfContentChanged(tx, { entryId: job.entry_id, versionId: job.version_id })
  await reconcileDistillationWithoutPublish(tx, engine, { tenant: job.tenant, entryId: job.entry_id, versionId: job.version_id })
  await pruneSupersededVersionSearchData(tx, job.entry_id)
  await markHighlightsAgainstVersion(tx, {
    tenant: job.tenant,
    entryId: job.entry_id,
    versionId: job.version_id,
    previousVersionId: before.rows[0]?.current_version_id ?? null,
  })
  await scheduleProjectionRemoval(tx, engine, { tenant: job.tenant, entryIds: [job.entry_id] })
  // Also releases the supersessions decided for the previous version, as a publish does (`stage-publish.ts`). This
  // version recalls nothing, and no relate will run later to restore the entries it hides.
  await releaseSupersededBy(tx, engine, { tenant: job.tenant, entryId: job.entry_id, keepMemoryCorrections: true })
}
