import { z } from "zod"

import { hashBytes, hashParts } from "../processing/lineage-hash.js"
import { CorruptManifestError, MissingLifecycleReferenceError } from "./errors.js"

const HashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const TimestampSchema = z.string().datetime({ offset: true })
const JsonSchema = z.json()

export const ExportOptionsSchema = z.object({
  include_version_history: z.boolean().default(false),
  include_citation_history: z.boolean().default(false),
  include_footprint: z.boolean().default(false),
  include_pending: z.boolean().default(false),
  include_rejected: z.boolean().default(false),
}).strict()
export type ExportOptions = z.infer<typeof ExportOptionsSchema>

const BlobSchema = z.object({
  hash: HashSchema,
  media_type: z.string().nullable(),
  bytes_base64: z.string(),
}).strict()

const CaptureSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  blob_hash: HashSchema,
  meta: JsonSchema,
  provenance: JsonSchema,
  created_at: TimestampSchema,
}).strict()

const DocumentSchema = z.object({
  id: z.string().min(1),
  title: z.string().nullable(),
  content: z.string(),
  content_format: z.string().min(1),
  meta: JsonSchema,
  content_hash: HashSchema,
  created_at: TimestampSchema,
}).strict()

/**
 * Version statuses that can be imported: only terminal states that need no job.
 *
 * An imported `accepted` or `processing` version would be an orphan: no job advances it, reclaim scans only running
 * jobs and retry requires failed, so its content would never become retrievable.
 */
export const TERMINAL_VERSION_STATUSES = [
  "published",
  "no_recallable_content",
  "failed",
  "rejected",
  "deleted",
] as const

/**
 * In-flight statuses. They may appear in a manifest (an `include_pending` export carries them) but import always
 * rejects them, because nothing on the importing engine is processing them. `parseCanonicalManifest` reports
 * corrupt_manifest and names the version.
 */
const IN_FLIGHT_VERSION_STATUSES = ["accepted", "processing", "indexed", "pending"] as const

export const VersionStatusSchema = z.enum([...TERMINAL_VERSION_STATUSES, ...IN_FLIGHT_VERSION_STATUSES])

const VersionSchema = z.object({
  id: z.string().min(1),
  status: VersionStatusSchema,
  content_hash: HashSchema,
  capture: CaptureSchema,
  documents: z.array(DocumentSchema),
  created_at: TimestampSchema,
  published_at: TimestampSchema.nullable(),
}).strict()

const HighlightSchema = z.object({
  id: z.string().min(1),
  variant: z.string(),
  start_offset: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  quote: z.string(),
  color: z.string(),
  note: z.string().nullable(),
  created_at: TimestampSchema,
  // Optional: bundles exported before migration 0060 lack this key; absent means not stale.
  stale_at: TimestampSchema.nullable().optional(),
}).strict()

const TagSchema = z.object({
  collection: z.string(),
  topics: JsonSchema,
  content_role: z.string().nullable(),
  user_relation: z.string().nullable(),
  relation_reason: z.string().nullable(),
  // Optional, not just nullable: bundles exported before migration 0040 lack this key and must still import.
  confidence: z.number().nullable().optional(),
  source_metadata: JsonSchema,
  analysis_version: z.number().int(),
  created_at: TimestampSchema,
}).strict()

const CollectionSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().nullable(),
  metadata: JsonSchema,
  created_at: TimestampSchema,
}).strict()

const FolderSchema = z.object({
  id: z.string().min(1),
  collection_id: z.string().min(1).nullable().optional(),
  name: z.string(),
  parent_id: z.string().min(1).nullable(),
  position: z.number().int(),
  system_key: z.string().nullable().optional(),
  agent_disconnected: z.boolean().optional(),
  created_at: TimestampSchema,
}).strict()

const UserTagSchema = z.object({
  id: z.string().min(1),
  collection_id: z.string().min(1).nullable().optional(),
  name: z.string(),
  created_at: TimestampSchema,
}).strict()

const ReadingStateSchema = z.object({
  progress: z.number(),
  archived: z.boolean(),
  archived_at: TimestampSchema.nullable(),
}).strict()

// New fields are always optional: older manifests must still import, and `canonicalManifestHash` hashes only the keys
// present, so an absent key does not change an old file's hash.
const EntrySchema = z.object({
  id: z.string().min(1),
  tier: z.enum(["knowledge", "memory", "footprint"]),
  write_intent: z.enum(["append", "upsert", "publish", "propose", "confirm", "promote", "correct", "session"]).optional(),
  memory_confirmed: z.boolean().optional(),
  owner_actor: z.string().regex(/^(user|agent:.+)$/).optional(),
  memory_kind: z.enum(["preference", "decision", "progress"]).nullable().optional(),
  memory_scope: z.string().regex(/^(project|owner|agent:.+)$/).nullable().optional(),
  collection_id: z.string().min(1).nullable().optional(),
  source_id: z.string().min(1).nullable().optional(),
  idempotency_key: z.string().min(1).nullable().optional(),
  superseded_by: z.string().min(1).nullable().optional(),
  folder_id: z.string().min(1).nullable().optional(),
  user_tag_ids: z.array(z.string().min(1)).optional(),
  reading: ReadingStateSchema.nullable().optional(),
  source_type: z.string(),
  external_id: z.string().nullable(),
  canonical_url: z.string().nullable(),
  occurred_at: TimestampSchema.nullable(),
  input_hash: HashSchema,
  current_version_id: z.string().min(1),
  latest_version_id: z.string().min(1),
  versions: z.array(VersionSchema).min(1),
  highlights: z.array(HighlightSchema),
  tag: TagSchema.nullable(),
  created_at: TimestampSchema,
}).strict()

export const CitationSchema = z.object({
  entry_id: z.string().min(1),
  version: z.string().min(1),
  source_id: z.string(),
  title: z.string(),
  anchor: z.string(),
  tier: z.enum(["knowledge", "memory", "footprint"]).optional(),
}).strict()

const CitationHistorySchema = z.object({
  id: z.string().min(1),
  question: z.string(),
  mode: z.string(),
  answer: z.string().nullable(),
  citations: z.array(CitationSchema).min(1),
  retrieval: JsonSchema,
  created_at: TimestampSchema,
}).strict()

export const CanonicalManifestSchema = z.object({
  format: z.literal("evo-canonical-export"),
  format_version: z.literal(1),
  manifest_hash: HashSchema,
  exported_at: TimestampSchema,
  options: ExportOptionsSchema,
  entries: z.array(EntrySchema),
  blobs: z.array(BlobSchema),
  citation_history: z.array(CitationHistorySchema).optional(),
  // The user's manual organization. `collection_id`, `folder_id` and `user_tag_ids` on an entry are meaningful only
  // together with these three tables.
  collections: z.array(CollectionSchema).optional(),
  folders: z.array(FolderSchema).optional(),
  user_tags: z.array(UserTagSchema).optional(),
}).strict()
export type CanonicalManifest = z.infer<typeof CanonicalManifestSchema>

type JsonValue = z.infer<typeof JsonSchema>

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`
  return `{${Object.entries(value)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`
}

/**
 * Hashes an immutable snapshot outside the lifecycle manifest with the same canonical JSON. Space publication uses it
 * to hash the canonical manifest, index material and scoped list together, so no second key-ordering rule can diverge
 * on edge values.
 */
export function canonicalValueHash(value: unknown): string {
  return hashBytes(canonicalJson(JsonSchema.parse(value)))
}

export function canonicalManifestHash(manifest: CanonicalManifest): string {
  const payload = JsonSchema.parse({
    ...manifest,
    exported_at: "",
    manifest_hash: "",
  })
  return hashBytes(canonicalJson(payload))
}

function validateUnique(values: readonly string[], kind: string): void {
  if (new Set(values).size !== values.length) throw new CorruptManifestError(`duplicate ${kind}`)
}

/**
 * Referential integrity of the organization layer: the Space, folders and tags an entry points at must be in the same
 * manifest.
 *
 * A dangling reference does not fail the import, since these columns have no foreign keys, but it breaks behavior
 * silently: an entry pointing at a missing collection is visible in no Space. The exporter nulls unselected references;
 * this is the check on the import side.
 */
function validateOrganizationReferences(manifest: CanonicalManifest): void {
  const collections = new Set((manifest.collections ?? []).map((collection) => collection.id))
  const folders = new Set((manifest.folders ?? []).map((folder) => folder.id))
  const tags = new Set((manifest.user_tags ?? []).map((tag) => tag.id))
  validateUnique([...collections], "collection")
  validateUnique((manifest.folders ?? []).map((folder) => folder.id), "folder")
  validateUnique((manifest.user_tags ?? []).map((tag) => tag.id), "user tag")
  for (const folder of manifest.folders ?? []) {
    const collectionId = folder.collection_id ?? null
    if (collectionId !== null && !collections.has(collectionId)) {
      throw new MissingLifecycleReferenceError("folder collection", collectionId)
    }
    if (folder.parent_id !== null && !folders.has(folder.parent_id)) {
      throw new MissingLifecycleReferenceError("folder parent", folder.parent_id)
    }
  }
  for (const tag of manifest.user_tags ?? []) {
    const collectionId = tag.collection_id ?? null
    if (collectionId !== null && !collections.has(collectionId)) {
      throw new MissingLifecycleReferenceError("user tag collection", collectionId)
    }
  }
  const entryIds = new Set(manifest.entries.map((entry) => entry.id))
  for (const entry of manifest.entries) {
    const collectionId = entry.collection_id ?? null
    if (collectionId !== null && !collections.has(collectionId)) {
      throw new MissingLifecycleReferenceError("collection", collectionId)
    }
    const folderId = entry.folder_id ?? null
    if (folderId !== null && !folders.has(folderId)) {
      throw new MissingLifecycleReferenceError("folder", folderId)
    }
    for (const tagId of entry.user_tag_ids ?? []) {
      if (!tags.has(tagId)) throw new MissingLifecycleReferenceError("user tag", tagId)
    }
    const supersededBy = entry.superseded_by ?? null
    if (supersededBy !== null && !entryIds.has(supersededBy)) {
      throw new MissingLifecycleReferenceError("superseding entry", supersededBy)
    }
  }
}

export function validateManifestReferences(manifest: CanonicalManifest): void {
  validateUnique(manifest.entries.map((entry) => entry.id), "entry")
  validateUnique(manifest.blobs.map((blob) => blob.hash), "blob")
  validateOrganizationReferences(manifest)
  const blobHashes = new Set(manifest.blobs.map((blob) => blob.hash))
  const entryVersions = new Map<string, Set<string>>()
  const versionIds: string[] = []
  const captureIds: string[] = []
  const documentIds: string[] = []
  for (const entry of manifest.entries) {
    const versions = new Set(entry.versions.map((version) => version.id))
    entryVersions.set(entry.id, versions)
    versionIds.push(...versions)
    if (!versions.has(entry.current_version_id)) {
      throw new MissingLifecycleReferenceError("current version", entry.current_version_id)
    }
    if (!versions.has(entry.latest_version_id)) {
      throw new MissingLifecycleReferenceError("latest version", entry.latest_version_id)
    }
    for (const version of entry.versions) {
      captureIds.push(version.capture.id)
      documentIds.push(...version.documents.map((document) => document.id))
      if (!blobHashes.has(version.capture.blob_hash)) {
        throw new MissingLifecycleReferenceError("blob", version.capture.blob_hash)
      }
    }
  }
  validateUnique(versionIds, "version")
  validateUnique(captureIds, "capture")
  validateUnique(documentIds, "document")
  for (const trace of manifest.citation_history ?? []) {
    for (const citation of trace.citations) {
      const versions = entryVersions.get(citation.entry_id)
      if (versions === undefined) throw new MissingLifecycleReferenceError("entry", citation.entry_id)
      if (!versions.has(citation.version)) {
        throw new MissingLifecycleReferenceError("citation version", citation.version)
      }
    }
  }
}

export function parseCanonicalManifest(value: unknown): CanonicalManifest {
  let manifest: CanonicalManifest
  try {
    manifest = CanonicalManifestSchema.parse(value)
  } catch (error) {
    if (error instanceof z.ZodError) throw new CorruptManifestError(error.issues[0]?.message ?? "schema")
    throw error
  }
  validateManifestReferences(manifest)
  if (canonicalManifestHash(manifest) !== manifest.manifest_hash) {
    throw new CorruptManifestError("manifest hash mismatch")
  }
  for (const blob of manifest.blobs) {
    const bytes = Buffer.from(blob.bytes_base64, "base64")
    if (bytes.toString("base64") !== blob.bytes_base64 || hashBytes(bytes) !== blob.hash) {
      throw new CorruptManifestError(`blob hash mismatch: ${blob.hash}`)
    }
  }
  const terminal = new Set<string>(TERMINAL_VERSION_STATUSES)
  for (const entry of manifest.entries) {
    for (const version of entry.versions) {
      if (!terminal.has(version.status)) {
        throw new CorruptManifestError(`version ${version.id} is still in flight: ${version.status}`)
      }
      const expectedVersionHash = hashParts([
        version.id,
        version.status,
        version.capture.blob_hash,
        ...version.documents.flatMap((document) => [document.id, document.content_hash]),
      ])
      if (version.content_hash !== expectedVersionHash) {
        throw new CorruptManifestError(`version hash mismatch: ${version.id}`)
      }
      for (const document of version.documents) {
        if (hashBytes(document.content) !== document.content_hash) {
          throw new CorruptManifestError(`document hash mismatch: ${document.id}`)
        }
      }
    }
  }
  return manifest
}
