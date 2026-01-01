import { DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "../recall/recall-scope.js"
import { createHash } from "node:crypto"
import { captureOriginOf } from "./capture-origin.js"
import { readFile } from "node:fs/promises"
import { chunkSpans } from "@mirabase/chunking"
import { chunkIndexText } from "@mirabase/lexical"
import { type Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { CreateEntryRequest } from "../contract.js"
import type { WriteActor } from "../authority/write-authority.js"
import type { PreparedVersion, CaptureInput } from "./entry-version.js"
import type { VersionWriteMetadata } from "./entry-create.js"
import { agentMemoryVisibilitySql } from "./agent-memory-policy.js"
import { SUPERSEDE_SIM_NO_IDENTITY, SUPERSEDE_NO_IDENTITY_MIN_CHARS } from "../ingest/stage-relate.js"
import { classifyFilePayload, parseOfficeFileIsolated } from "../adapters/parsers.js"
import { isolatedEbookFile, isolatedEmailFile, isolatedTextFile } from "../adapters/extraction.js"
import { withCaptureFile } from "./capture-file.js"
import { versionAuthorship } from "./version-metadata.js"
import type { EmbeddedTexts } from "./embedding-handoff.js"

export type DeduplicationReason = "same_source" | "same_original" | "same_filename" | "near_duplicate"
export type DeduplicatedInto = { readonly entry_id: string; readonly version_id: string; readonly reason: DeduplicationReason }
export type DuplicateResolution = { readonly action: "keep_both" } | {
  readonly action: "replace"; readonly entry_id: string; readonly base_version_id: string
}

/** Identity hash of the captured input, not a claim about parsed document text. */
export function dedupeInputHash(input: CaptureInput): string | undefined {
  if (input.kind === "content") return createHash("sha256").update(input.content.normalize("NFC").replace(/\r\n?/gu, "\n").trim()).digest("hex")
  if (input.kind === "url") return createHash("sha256").update(JSON.stringify({ html: input.html ?? null, fallback_text: input.fallback_text ?? null })).digest("hex")
  return undefined
}

type DuplicateRow = {
  id: string; version_id: string; fingerprint: string | null; original_sha256: string | null;
  input_kind: string; l0_path: string | null; object_ref: string | null;
  external_id: string | null; canonical_url: string | null; source_type: string; content_length: number
}
export type WriteDuplicate = { readonly row: DuplicateRow; readonly reason: DeduplicationReason; readonly identical: boolean }

/** Select identifiers under the existing write authority. Neither hidden text nor metadata escapes. */
export async function findWriteDuplicate(tx: Transaction, engine: Engine, input: {
  readonly actor: WriteActor; readonly spaceId: string; readonly source: CreateEntryRequest["source"];
  readonly captureInput: CaptureInput; readonly prepared: PreparedVersion; readonly metadata?: VersionWriteMetadata
  /**
   * Receives the chunks embedded by the near-duplicate check so they can be stored for the index stage
   * (`embedding-handoff.ts`).
   */
  readonly onEmbedded?: (embedded: EmbeddedTexts) => void
}): Promise<WriteDuplicate | undefined> {
  const source = input.source, meta = input.metadata, prepared = input.prepared
  if (source?.source_type === DOCUMENT_ATTACHMENT_SOURCE_TYPE || source?.source_type === "agent_profile" || input.captureInput.kind === "native-note") return undefined
  const grant = versionAuthorship(input.actor)
  const params: unknown[] = [engine.tenant, input.spaceId, meta?.memoryKind ?? null, meta?.memoryScope ?? null]
  const visibility = agentMemoryVisibilitySql("e", params, input.actor.principalId, grant.kind === "agent" ? grant.ref ?? undefined : undefined)
  const base = `FROM entries e JOIN versions v ON v.id = e.latest_version_id
    JOIN captures c ON c.id = v.capture_id
    WHERE e.tenant = $1 AND e.collection_id = $2 AND e.deleted = FALSE AND e.tier = 'knowledge'
      AND e.memory_kind IS NOT DISTINCT FROM $3 AND e.memory_scope IS NOT DISTINCT FROM $4
      AND e.source_type NOT IN ('agent_profile', '${DOCUMENT_ATTACHMENT_SOURCE_TYPE}') AND v.index_state = 'indexed' AND ${visibility}`
  const columns = `e.id, v.id AS version_id, c.meta ->> 'dedupe_input_sha256' AS fingerprint,
    COALESCE(v.original_sha256, (SELECT a.content_hash FROM artifacts a WHERE a.version_id = v.id AND a.kind = 'capture' LIMIT 1)) AS original_sha256,
    c.kind AS input_kind, c.l0_path, c.object_ref, e.external_id, e.canonical_url, e.source_type,
    COALESCE((SELECT length(d.content) FROM documents d WHERE d.version_id = v.id LIMIT 1),0) AS content_length`
  const select = async (predicate: string, extra: unknown[]) => (await tx.query<DuplicateRow>(
    `SELECT ${columns} ${base} AND (${predicate}) ORDER BY e.created_at, e.id LIMIT 1`, [...params, ...extra])).rows[0]
  const first = params.length + 1
  const fingerprint = dedupeInputHash(input.captureInput)
  let row = await select(`(e.external_id = $${first} AND e.source_type = $${first + 1})
    OR (mirabase_canonical_source(e.canonical_url) = mirabase_canonical_source($${first + 2}))`,
    [source?.external_id ?? null, source?.source_type ?? "api", source?.canonical_url ?? null])
  if (row !== undefined) {
    let previous = row.fingerprint
    if (previous === null && (row.input_kind === "content" || row.input_kind === "url")) {
      const kind = row.input_kind
      previous = await withCaptureFile(engine, engine.tenant, captureOriginOf(row), 20 * 1024 * 1024, async original => {
        const raw = await readFile(original.path, "utf8")
        if (kind === "content") return dedupeInputHash({ kind: "content", content: raw }) ?? null
        const stored: unknown = JSON.parse(raw)
        if (typeof stored !== "object" || stored === null) return null
        const data = stored as { url?: unknown; html?: unknown; fallback_text?: unknown }
        if (typeof data.url !== "string") return null
        return dedupeInputHash({ kind: "url", url: data.url,
          ...(typeof data.html === "string" ? { html: data.html } : {}),
          ...(typeof data.fallback_text === "string" ? { fallback_text: data.fallback_text } : {}) }) ?? null
      })
    }
    return { row, reason: "same_source", identical: fingerprint !== undefined && previous === fingerprint }
  }
  if (prepared.capture.kind === "file" && prepared.capture.contentHash !== undefined) {
    row = await select(`c.kind = 'file' AND (v.original_sha256 = $${first} OR EXISTS (SELECT 1 FROM artifacts a WHERE a.version_id = v.id AND a.kind = 'capture' AND a.content_hash = $${first}))`, [prepared.capture.contentHash])
    if (row !== undefined) return { row, reason: "same_original", identical: true }
    const name = prepared.capture.meta["filename"]
    if (typeof name === "string") {
      row = await select(`c.kind = 'file' AND normalize(c.meta ->> 'filename', NFC) = $${first}`, [name.normalize("NFC")])
      if (row !== undefined) return { row, reason: "same_filename", identical: false }
    }
  }
  if (meta?.duplicateResolution?.action === "keep_both") return undefined
  const index = engine.entryCentroidCandidateIndex
  if (index === undefined || await select("e.current_version_id = v.id AND e.superseded_by IS NULL", []) === undefined) return undefined
  const text = await duplicateText(engine, input.captureInput, prepared)
  if (text === undefined || text.length < SUPERSEDE_NO_IDENTITY_MIN_CHARS) return undefined
  const chunks = chunkSpans(text).map(span => chunkIndexText(meta?.title ?? "", span.text))
  if (chunks.length === 0) return undefined
  const vectors = await engine.embedder.embed(chunks, "document")
  input.onEmbedded?.({ texts: chunks, vectors })
  const centroid = vectors[0]!.map((_, i) => vectors.reduce((sum, v) => sum + (v[i] ?? 0), 0) / vectors.length)
  const candidates = await index.searchCentroids({ modelId: engine.embedder.model, vector: centroid,
    filter: { tenant: engine.tenant, tiers: ["knowledge"], libraries: { ids: [input.spaceId], includeUncollected: false } }, limit: 50 })
  for (const candidate of candidates.filter(c => c.score >= SUPERSEDE_SIM_NO_IDENTITY).sort((a,b) => b.score - a.score)) {
    row = await select(`e.id = $${first} AND v.id = $${first + 1} AND e.current_version_id = v.id AND e.superseded_by IS NULL
      AND (e.source_type = $${first + 2} OR c.kind = 'file' OR $${first + 4}::boolean)
      AND EXISTS (SELECT 1 FROM doc_embeddings de WHERE de.version_id = v.id AND de.model = $${first + 3})`,
      [candidate.entryId, candidate.sourceVersionId, source?.source_type ?? "api", engine.embedder.model, prepared.capture.kind === "file"])
    if (row === undefined || row.content_length < SUPERSEDE_NO_IDENTITY_MIN_CHARS || row.content_length > text.length * 2) continue
    if (row.external_id !== null && source?.external_id !== undefined && row.external_id !== source.external_id) continue
    if (row.canonical_url !== null && source?.canonical_url !== undefined) {
      const same = await tx.query<{ same: boolean }>("SELECT mirabase_canonical_source($1) = mirabase_canonical_source($2) AS same", [row.canonical_url, source.canonical_url])
      if (same.rows[0]?.same !== true) continue
    }
    return { row, reason: "near_duplicate", identical: false }
  }
  return undefined
}

async function duplicateText(engine: Engine, input: CaptureInput, prepared: PreparedVersion): Promise<string | undefined> {
  if (input.kind === "content") return input.content
  if (input.kind === "url") return input.fallback_text
  if (prepared.capture.kind !== "file") return undefined
  // Parsing remains best-effort for this heuristic; original integrity was already proved. A
  // parser outage must retain the ordinary retryable ingest path, never silently drop the upload.
  try {
    return await withCaptureFile(engine, engine.tenant, prepared.capture.origin, 100 * 1024 * 1024, async original => {
      const file = { bytes: await readFile(original.path), filename: String(prepared.capture.meta["filename"] ?? "upload.bin"), mime: String(prepared.capture.meta["mime"] ?? "application/octet-stream") }
      switch (classifyFilePayload(file)) {
        // Parsing runs in an isolated thread (`adapters/extraction.ts`): this is still inside the write request's
        // transaction and a crafted file must not stall it.
        case "text": return (await isolatedTextFile(file)).content
        case "pdf": return (await engine.parsers.parsePdf(file)).content
        case "office": return (await parseOfficeFileIsolated(file, engine.env)).content
        case "email": return (await isolatedEmailFile(file)).content
        case "ebook": return (await isolatedEbookFile(file)).content
        case "image": return (await engine.parsers.parseImage(file)).content
        case "audio": return (await engine.parsers.parseAudio(file)).content
        case "video": return undefined
      }
    })
  } catch { return undefined }
}

export function assertDuplicateResolution(resolution: DuplicateResolution | undefined, duplicate: WriteDuplicate): void {
  if (resolution?.action === "replace" && (resolution.entry_id !== duplicate.row.id || resolution.base_version_id !== duplicate.row.version_id)) {
    throw new EngineError("conflict", 409, "Duplicate target changed; review the current version", "duplicate_resolution")
  }
}
