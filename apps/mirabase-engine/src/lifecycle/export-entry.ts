import { z } from "zod"

import { captureOriginOf, readCaptureBytes } from "../entries/capture-origin.js"
import { ObjectStoreError } from "../object-store/index.js"
import type { Queryable } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { L0ReadError } from "../entries/l0.js"
import { hashBytes, hashParts } from "../processing/lineage-hash.js"
import { ExportTooLargeError, MissingLifecycleReferenceError } from "./errors.js"
import { VersionStatusSchema, type CanonicalManifest, type ExportOptions } from "./manifest-schema.js"

const JsonSchema = z.json()

const VersionRowSchema = z.object({
  id: z.string(),
  status: z.string(),
  capture_id: z.string().nullable(),
  created_at: z.coerce.date(),
  published_at: z.coerce.date().nullable(),
})

const CaptureRowSchema = z.object({
  id: z.string(),
  kind: z.string(),
  // Exactly one is non-null (`captures_origin_ck`, migration 0030); `captureOriginOf` discriminates.
  l0_path: z.string().nullable(),
  object_ref: z.string().nullable(),
  meta: JsonSchema.nullable(),
  provenance: JsonSchema.nullable(),
  created_at: z.coerce.date(),
})

const DocumentRowSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  content: z.string(),
  content_format: z.string(),
  meta: JsonSchema.nullable(),
  created_at: z.coerce.date(),
})

const HighlightRowSchema = z.object({
  id: z.string(),
  variant: z.string(),
  start_offset: z.number(),
  length: z.number(),
  quote: z.string(),
  color: z.string(),
  note: z.string().nullable(),
  created_at: z.coerce.date(),
  stale_at: z.coerce.date().nullable(),
})

const TagRowSchema = z.object({
  collection: z.string(),
  topics: JsonSchema.nullable(),
  content_role: z.string().nullable(),
  user_relation: z.string().nullable(),
  relation_reason: z.string().nullable(),
  confidence: z.number().nullable(),
  source_metadata: JsonSchema,
  analysis_version: z.number(),
  created_at: z.coerce.date(),
})

const ReadingStateRowSchema = z.object({
  progress: z.number(),
  archived: z.boolean(),
  archived_at: z.coerce.date().nullable(),
})

export type ExportEntryRow = {
  readonly id: string
  readonly tier: "knowledge" | "memory" | "footprint"
  readonly write_intent: "append" | "upsert" | "publish" | "propose" | "confirm" | "promote" | "correct" | "session"
  readonly memory_confirmed: boolean
  readonly owner_actor: string
  readonly memory_kind: "preference" | "decision" | "progress" | null
  readonly memory_scope: string | null
  readonly collection_id: string | null
  readonly source_id: string | null
  readonly idempotency_key: string | null
  readonly superseded_by: string | null
  readonly source_type: string
  readonly external_id: string | null
  readonly canonical_url: string | null
  readonly occurred_at: Date | null
  readonly input_hash: string
  readonly current_version_id: string | null
  readonly latest_version_id: string | null
  readonly created_at: Date
}

export type ExportBuildContext = {
  readonly engine: Engine
  /** A publication is frozen inside one REPEATABLE READ transaction; a plain export defaults to `engine.db`. */
  readonly queryable?: Queryable
  readonly options: ExportOptions
  readonly blobs: Map<string, CanonicalManifest["blobs"][number]>
  readonly rawByteBudget?: { remaining: number }
  /**
   * Paged export: an original that does not fit the original budget is omitted while the entry's text, versions and
   * highlights are exported as usual (the capture gets `original_omitted` and no `blob_hash`). Off for a full export
   * and for publications, whose manifest must be self-contained.
   */
  readonly omitOversizedOriginals?: boolean
}

type ManifestEntry = CanonicalManifest["entries"][number]
type ManifestVersion = ManifestEntry["versions"][number]
/** A version whose original was omitted. Appears only in paged exports. */
export type VersionWithoutOriginal = Omit<ManifestVersion, "capture"> & {
  readonly capture: Omit<ManifestVersion["capture"], "blob_hash"> & { readonly original_omitted: "too_large" }
}
export type PagedExportEntry = Omit<ManifestEntry, "versions"> & {
  readonly versions: readonly (ManifestVersion | VersionWithoutOriginal)[]
}

/**
 * Maps an original's location to its exported blob hash, per `blobs` map so its lifetime follows one build. A
 * reprocessed version reuses the same original reference, which is then read once and counted once against the original
 * budget.
 */
const exportedOrigins = new WeakMap<ExportBuildContext["blobs"], Map<string, string>>()

function originHashes(context: ExportBuildContext): Map<string, string> {
  const known = exportedOrigins.get(context.blobs)
  if (known !== undefined) return known
  const created = new Map<string, string>()
  exportedOrigins.set(context.blobs, created)
  return created
}

function stringField(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const field = (value as Record<string, unknown>)[key]
  return typeof field === "string" ? field : null
}

function statusEligible(status: string, options: ExportOptions): boolean {
  switch (status) {
    case "published":
    // No retrievable content is a normal terminal state: the image itself is real user content and is exported.
    case "no_recallable_content":
      return true
    // `indexed` is an in-flight state, not a terminal one, and import rejects in-flight states. It belongs to the
    // `include_pending` group so a default export can always be imported again.
    case "indexed":
    case "accepted":
    case "processing":
    case "pending":
      return options.include_pending
    case "failed":
    case "rejected":
    case "deleted":
      return options.include_rejected
    default:
      return false
  }
}

/**
 * Reads the original, records it in `blobs` and returns its hash. A location already exported is reused; identical
 * content from another location is not counted against the budget again. In a paged export an original over budget
 * returns undefined; a full export still fails with 413.
 */
async function exportOriginal(
  context: ExportBuildContext,
  capture: z.infer<typeof CaptureRowSchema>,
): Promise<string | undefined> {
  const origin = captureOriginOf(capture)
  const originKey = origin.location === "l0" ? `l0:${origin.l0Path}` : `object:${origin.objectRef}`
  const known = originHashes(context).get(originKey)
  if (known !== undefined && context.blobs.has(known)) return known
  if (origin.location === "l0" && !context.engine.l0.has(origin.l0Path)) {
    throw new MissingLifecycleReferenceError("blob", origin.l0Path)
  }
  const tooLarge = (): undefined => {
    if (context.omitOversizedOriginals === true) return undefined
    throw new ExportTooLargeError()
  }
  const remaining = context.rawByteBudget?.remaining
  if (remaining !== undefined && remaining <= 0) return tooLarge()
  let bytes: Uint8Array
  try {
    bytes = await readCaptureBytes(context.engine, context.engine.tenant, origin, remaining)
  } catch (error) {
    if (context.rawByteBudget !== undefined
      && ((error instanceof ObjectStoreError && error.status === 413)
        || (error instanceof L0ReadError && error.code === "too_large"))) {
      return tooLarge()
    }
    throw error
  }
  const blobHash = hashBytes(bytes)
  if (!context.blobs.has(blobHash)) {
    if (context.rawByteBudget !== undefined) {
      if (bytes.byteLength > context.rawByteBudget.remaining) return tooLarge()
      context.rawByteBudget.remaining -= bytes.byteLength
    }
    const l0Meta = origin.location === "l0" ? await context.engine.l0.getMeta(origin.l0Path) : undefined
    // An external original has no L0 meta file; its mime is in `capture.meta`, set from the upload declaration.
    const mediaType = stringField(l0Meta, "mime") ?? stringField(capture.meta, "mime")
    context.blobs.set(blobHash, {
      hash: blobHash,
      media_type: mediaType,
      bytes_base64: Buffer.from(bytes).toString("base64"),
    })
  }
  originHashes(context).set(originKey, blobHash)
  return blobHash
}

async function loadVersion(
  context: ExportBuildContext,
  row: z.infer<typeof VersionRowSchema>,
): Promise<ManifestVersion | VersionWithoutOriginal> {
  const db = context.queryable ?? context.engine.db
  if (row.capture_id === null) throw new MissingLifecycleReferenceError("capture", row.id)
  const captureResult = await db.query<Record<string, unknown>>(
    "SELECT id, kind, l0_path, object_ref, meta, provenance, created_at FROM captures WHERE id = $1",
    [row.capture_id],
  )
  const captureValue = captureResult.rows[0]
  if (captureValue === undefined) throw new MissingLifecycleReferenceError("capture", row.capture_id)
  const capture = CaptureRowSchema.parse(captureValue)
  // An export must carry the original's bytes: the manifest is self-contained and the importer has only blob_hash and
  // base64. An external original is therefore downloaded once here. After import it becomes an ordinary local L0
  // capture, so an export never requires the same object store.
  const blobHash = await exportOriginal(context, capture)
  const documentResult = await db.query<Record<string, unknown>>(
    `SELECT id, title, content, content_format, meta, created_at
       FROM documents WHERE version_id = $1 ORDER BY id`,
    [row.id],
  )
  const documents = documentResult.rows.map((value) => {
    const document = DocumentRowSchema.parse(value)
    return {
      id: document.id,
      title: document.title,
      content: document.content,
      content_format: document.content_format,
      meta: document.meta ?? {},
      content_hash: hashBytes(document.content),
      created_at: document.created_at.toISOString(),
    }
  })
  // The default branch of `statusEligible` has already rejected unknown statuses, so this narrows to the manifest enum.
  // An unknown value here is corrupt data and should fail the export.
  const captureView = {
    id: capture.id,
    kind: capture.kind,
    meta: capture.meta ?? {},
    provenance: capture.provenance ?? {},
    created_at: capture.created_at.toISOString(),
  }
  const version = {
    id: row.id,
    status: VersionStatusSchema.parse(row.status),
    content_hash: hashParts([
      row.id,
      row.status,
      blobHash ?? "original_omitted",
      ...documents.flatMap((document) => [document.id, document.content_hash]),
    ]),
    documents,
    created_at: row.created_at.toISOString(),
    published_at: row.published_at?.toISOString() ?? null,
  }
  return blobHash === undefined
    ? { ...version, capture: { ...captureView, original_omitted: "too_large" as const } }
    : { ...version, capture: { ...captureView, blob_hash: blobHash } }
}

function hasOriginal(version: ManifestVersion | VersionWithoutOriginal): version is ManifestVersion {
  return "blob_hash" in version.capture
}

export async function exportEntry(
  context: ExportBuildContext,
  entry: ExportEntryRow,
): Promise<ManifestEntry | undefined> {
  const exported = await exportPagedEntry({ ...context, omitOversizedOriginals: false }, entry)
  if (exported === undefined) return undefined
  const versions = exported.versions.filter(hasOriginal)
  if (versions.length !== exported.versions.length) {
    throw new MissingLifecycleReferenceError("blob", entry.id)
  }
  return { ...exported, versions }
}

export async function exportPagedEntry(
  context: ExportBuildContext,
  entry: ExportEntryRow,
): Promise<PagedExportEntry | undefined> {
  const db = context.queryable ?? context.engine.db
  const versionResult = await db.query<Record<string, unknown>>(
    `SELECT id, status, capture_id, created_at, published_at
       FROM versions WHERE entry_id = $1 ORDER BY created_at, id`,
    [entry.id],
  )
  const eligible = versionResult.rows
    .map((value) => VersionRowSchema.parse(value))
    .filter((version) => statusEligible(version.status, context.options))
  const selected = context.options.include_version_history
    ? eligible
    : eligible.filter((version) => version.id === entry.current_version_id).slice(-1)
  if (selected.length === 0) return undefined
  const versions = []
  for (const version of selected) versions.push(await loadVersion(context, version))
  const versionIds = new Set(versions.map((version) => version.id))
  const currentVersionId = entry.current_version_id !== null && versionIds.has(entry.current_version_id)
    ? entry.current_version_id
    : versions.at(-1)?.id
  const latestVersionId = entry.latest_version_id !== null && versionIds.has(entry.latest_version_id)
    ? entry.latest_version_id
    : versions.at(-1)?.id
  if (currentVersionId === undefined || latestVersionId === undefined) return undefined

  const highlightResult = await db.query<Record<string, unknown>>(
    `SELECT id, variant, start_offset, length, quote, color, note, created_at, stale_at
       FROM highlights WHERE tenant = $1 AND entry_id = $2 ORDER BY id`,
    [context.engine.tenant, entry.id],
  )
  const highlights = highlightResult.rows.map((value) => {
    const { stale_at: staleAt, ...row } = HighlightRowSchema.parse(value)
    // `stale` is emitted only when set. A highlight marked stale after a text rewrite must stay stale after import,
    // because its offsets may point at unrelated text; other highlights gain no key, so existing export digests are
    // unchanged.
    return {
      ...row,
      created_at: row.created_at.toISOString(),
      ...(staleAt === null ? {} : { stale_at: staleAt.toISOString() }),
    }
  })
  const tagResult = await db.query<Record<string, unknown>>(
    `SELECT collection, topics, content_role, user_relation, relation_reason,
            confidence, source_metadata, analysis_version, created_at
       FROM event_tags WHERE tenant = $1 AND entry_id = $2`,
    [context.engine.tenant, entry.id],
  )
  const tagValue = tagResult.rows[0]
  const tag = tagValue === undefined ? null : TagRowSchema.parse(tagValue)

  // The user's manual organization: folder membership, tags, read-later state. No processing stage can rebuild it, so a
  // round trip must carry it.
  const folderResult = await db.query<{ readonly folder_id: string }>(
    "SELECT folder_id FROM entry_folders WHERE tenant = $1 AND entry_id = $2",
    [context.engine.tenant, entry.id],
  )
  const tagLinkResult = await db.query<{ readonly tag_id: string }>(
    "SELECT tag_id FROM entry_user_tags WHERE tenant = $1 AND entry_id = $2 ORDER BY tag_id",
    [context.engine.tenant, entry.id],
  )
  const readingResult = await db.query<Record<string, unknown>>(
    "SELECT progress, archived, archived_at FROM reading_states WHERE tenant = $1 AND entry_id = $2",
    [context.engine.tenant, entry.id],
  )
  const readingValue = readingResult.rows[0]
  const reading = readingValue === undefined ? null : ReadingStateRowSchema.parse(readingValue)

  return {
    id: entry.id,
    tier: entry.tier,
    write_intent: entry.write_intent,
    memory_confirmed: entry.memory_confirmed,
    owner_actor: entry.owner_actor,
    memory_kind: entry.memory_kind,
    memory_scope: entry.memory_scope,
    collection_id: entry.collection_id,
    source_id: entry.source_id,
    idempotency_key: entry.idempotency_key,
    superseded_by: entry.superseded_by,
    folder_id: folderResult.rows[0]?.folder_id ?? null,
    user_tag_ids: tagLinkResult.rows.map((row) => row.tag_id),
    reading: reading === null
      ? null
      : { ...reading, archived_at: reading.archived_at?.toISOString() ?? null },
    source_type: entry.source_type,
    external_id: entry.external_id,
    canonical_url: entry.canonical_url,
    occurred_at: entry.occurred_at?.toISOString() ?? null,
    input_hash: entry.input_hash,
    current_version_id: currentVersionId,
    latest_version_id: latestVersionId,
    versions,
    highlights,
    tag: tag === null ? null : { ...tag, topics: tag.topics ?? [], created_at: tag.created_at.toISOString() },
    created_at: entry.created_at.toISOString(),
  }
}
