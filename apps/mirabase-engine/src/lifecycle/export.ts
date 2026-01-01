import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { CorruptManifestError, ExportTooLargeError } from "./errors.js"
import {
  exportEntry,
  exportPagedEntry,
  type ExportBuildContext,
  type ExportEntryRow,
  type PagedExportEntry,
} from "./export-entry.js"
import {
  canonicalManifestHash,
  type CanonicalManifest,
  CitationSchema,
  ExportOptionsSchema,
} from "./manifest-schema.js"

const EntryRowSchema = z.object({
  id: z.string(),
  tier: z.enum(["knowledge", "memory", "footprint"]),
  write_intent: z.enum(["append", "upsert", "publish", "propose", "confirm", "promote", "correct", "session"]),
  memory_confirmed: z.boolean(),
  owner_actor: z.string(),
  memory_kind: z.enum(["preference", "decision", "progress"]).nullable(),
  memory_scope: z.string().nullable(),
  collection_id: z.string().nullable(),
  source_id: z.string().nullable(),
  idempotency_key: z.string().nullable(),
  superseded_by: z.string().nullable(),
  source_type: z.string(),
  external_id: z.string().nullable(),
  canonical_url: z.string().nullable(),
  occurred_at: z.coerce.date().nullable(),
  input_hash: z.string(),
  current_version_id: z.string().nullable(),
  latest_version_id: z.string().nullable(),
  created_at: z.coerce.date(),
})

const CollectionRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  metadata: z.json().nullable(),
  created_at: z.coerce.date(),
})

const FolderRowSchema = z.object({
  id: z.string(),
  collection_id: z.string(),
  name: z.string(),
  parent_id: z.string().nullable(),
  position: z.number(),
  system_key: z.string().nullable(),
  agent_disconnected: z.boolean(),
  created_at: z.coerce.date(),
})

const UserTagRowSchema = z.object({
  id: z.string(),
  collection_id: z.string(),
  name: z.string(),
  created_at: z.coerce.date(),
})

const TraceRowSchema = z.object({
  id: z.string(),
  question: z.string(),
  mode: z.string(),
  answer: z.string().nullable(),
  citations: z.unknown(),
  retrieval: z.json().nullable(),
  created_at: z.coerce.date(),
})

const PREFLIGHT_ROOT_OVERHEAD_BYTES = 4_096n
const PREFLIGHT_ROW_OVERHEAD_BYTES = 1_024n

/**
 * Bound all relational material before PostgreSQL sends large text/JSON values to Node. Each row's
 * JSON byte length is counted in PostgreSQL; fixed per-row/root reserves cover canonical field names,
 * nesting, hashes, timestamps and the HTTP receipt wrapper. Blob base64 is budgeted separately from
 * the remaining bytes while origins are read.
 */
async function preflightMaterializedBudget(
  engine: Engine,
  options: z.infer<typeof ExportOptionsSchema>,
  spaceIds: readonly string[] | undefined,
  maxBytes: number,
  queryable: Queryable = engine.db,
): Promise<number> {
  const result = await queryable.query<{ readonly bytes: string; readonly rows: string }>(
    `WITH selected_entries AS (
       SELECT id, current_version_id
         FROM entries
        WHERE tenant = $1
          AND deleted = FALSE
          AND ($2::text[] IS NULL OR collection_id = ANY($2::text[]))
          AND ($3::boolean OR tier <> 'footprint')
          AND ($4::boolean OR tier <> 'memory' OR memory_confirmed = TRUE)
     ), selected_versions AS (
       SELECT version.id, version.entry_id
         FROM versions AS version
         JOIN selected_entries AS entry ON entry.id = version.entry_id
        WHERE (
          version.status IN ('published', 'no_recallable_content')
          OR ($4::boolean AND version.status IN ('indexed', 'accepted', 'processing', 'pending'))
          OR ($6::boolean AND version.status IN ('failed', 'rejected', 'deleted'))
        )
          AND ($7::boolean OR version.id = entry.current_version_id)
     ), sized AS (
       SELECT count(*)::bigint AS rows,
              COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint AS bytes
         FROM entries AS record JOIN selected_entries AS selected ON selected.id = record.id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM versions AS record JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM captures AS record
         JOIN versions AS version ON version.id = record.version_id
         JOIN selected_entries AS selected ON selected.id = version.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM documents AS record
         JOIN versions AS version ON version.id = record.version_id
         JOIN selected_entries AS selected ON selected.id = version.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM chunks AS record
         JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM highlights AS record JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM event_tags AS record JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM entry_folders AS record JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM entry_user_tags AS record JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM reading_states AS record JOIN selected_entries AS selected ON selected.id = record.entry_id
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM collections AS record
        WHERE record.tenant = $1 AND record.deleted = FALSE
          AND ($2::text[] IS NULL OR record.id = ANY($2::text[]))
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM folders AS record
        WHERE record.tenant = $1 AND record.deleted = FALSE
          AND ($2::text[] IS NULL OR record.collection_id = ANY($2::text[]))
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM user_tags AS record
        WHERE record.tenant = $1
          AND ($2::text[] IS NULL OR record.collection_id = ANY($2::text[]))
       UNION ALL
       SELECT count(*)::bigint, COALESCE(sum(octet_length(to_jsonb(record)::text)), 0)::bigint
         FROM recall_traces AS record
        WHERE record.tenant = $1 AND $5::boolean
          AND jsonb_typeof(record.citations) = 'array'
          AND jsonb_array_length(record.citations) > 0
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(record.citations) AS citation
             WHERE NOT EXISTS (
               SELECT 1 FROM selected_versions AS version
                WHERE version.entry_id = citation->>'entry_id'
                  AND version.id = citation->>'version'
             )
          )
     )
     SELECT COALESCE(sum(bytes), 0)::text AS bytes,
            COALESCE(sum(rows), 0)::text AS rows
       FROM sized`,
    [
      engine.tenant,
      spaceIds ?? null,
      options.include_footprint,
      options.include_pending,
      options.include_citation_history,
      options.include_rejected,
      options.include_version_history,
    ],
  )
  const row = result.rows[0]
  const relationalBytes = BigInt(row?.bytes ?? "0")
  const rowCount = BigInt(row?.rows ?? "0")
  const estimated = relationalBytes
    + PREFLIGHT_ROOT_OVERHEAD_BYTES
    + rowCount * PREFLIGHT_ROW_OVERHEAD_BYTES
  const limit = BigInt(maxBytes)
  if (estimated >= limit) throw new ExportTooLargeError()
  return Number(limit - estimated)
}

async function exportCitationHistory(
  engine: Engine,
  versions: ReadonlyMap<string, ReadonlySet<string>>,
  spaceIds: readonly string[] | undefined,
  queryable: Queryable = engine.db,
): Promise<NonNullable<CanonicalManifest["citation_history"]>> {
  const allowedPairs = [...versions].flatMap(([entryId, versionIds]) => [...versionIds].map((versionId) => ({
    entryId,
    versionId,
  })))
  const result = spaceIds === undefined
    ? await queryable.query<Record<string, unknown>>(
        `SELECT id, question, mode, answer, citations, retrieval, created_at
           FROM recall_traces WHERE tenant = $1 ORDER BY id`,
        [engine.tenant],
      )
    : allowedPairs.length === 0
      ? { rows: [] }
      : await queryable.query<Record<string, unknown>>(
          `SELECT id, question, mode, answer, citations, retrieval, created_at
             FROM recall_traces AS trace
            WHERE trace.tenant = $1
              AND jsonb_typeof(trace.citations) = 'array'
              AND jsonb_array_length(trace.citations) > 0
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(trace.citations) AS citation
                 WHERE NOT EXISTS (
                   SELECT 1
                     FROM unnest($2::text[], $3::text[]) AS allowed(entry_id, version_id)
                    WHERE allowed.entry_id = citation->>'entry_id'
                      AND allowed.version_id = citation->>'version'
                 )
              )
            ORDER BY trace.id`,
          [
            engine.tenant,
            allowedPairs.map((pair) => pair.entryId),
            allowedPairs.map((pair) => pair.versionId),
          ],
        )
  const history: NonNullable<CanonicalManifest["citation_history"]> = []
  for (const value of result.rows) {
    const row = TraceRowSchema.parse(value)
    const parsed = z.array(CitationSchema).safeParse(row.citations)
    if (!parsed.success) throw new CorruptManifestError(`trace citations: ${row.id}`)
    const citations = parsed.data
    if (citations.length === 0 || citations.some((citation) =>
      versions.get(citation.entry_id)?.has(citation.version) !== true)) continue
    history.push({
      id: row.id,
      question: row.question,
      mode: row.mode,
      answer: row.answer,
      citations,
      retrieval: row.retrieval ?? [],
      created_at: row.created_at.toISOString(),
    })
  }
  return history
}

async function exportOrganization(
  engine: Engine,
  spaceIds?: readonly string[],
  queryable: Queryable = engine.db,
): Promise<{
  readonly collections: NonNullable<CanonicalManifest["collections"]>
  readonly folders: NonNullable<CanonicalManifest["folders"]>
  readonly user_tags: NonNullable<CanonicalManifest["user_tags"]>
}> {
  const collectionResult = spaceIds === undefined
    ? await queryable.query<Record<string, unknown>>(
        `SELECT id, name, description, metadata, created_at
           FROM collections WHERE tenant = $1 AND deleted = FALSE ORDER BY id`,
        [engine.tenant],
      )
    : await queryable.query<Record<string, unknown>>(
        `SELECT id, name, description, metadata, created_at
           FROM collections
          WHERE tenant = $1 AND id = ANY($2::text[]) AND deleted = FALSE
          ORDER BY id`,
        [engine.tenant, spaceIds],
      )
  const folderResult = spaceIds === undefined
    ? await queryable.query<Record<string, unknown>>(
        `SELECT id, collection_id, name, parent_id, position, system_key, agent_disconnected, created_at
           FROM folders WHERE tenant = $1 AND deleted = FALSE ORDER BY id`,
        [engine.tenant],
      )
    : await queryable.query<Record<string, unknown>>(
        `SELECT id, collection_id, name, parent_id, position, system_key, agent_disconnected, created_at
           FROM folders
          WHERE tenant = $1 AND collection_id = ANY($2::text[]) AND deleted = FALSE
          ORDER BY id`,
        [engine.tenant, spaceIds],
      )
  const tagResult = spaceIds === undefined
    ? await queryable.query<Record<string, unknown>>(
        "SELECT id, collection_id, name, created_at FROM user_tags WHERE tenant = $1 ORDER BY id",
        [engine.tenant],
      )
    : await queryable.query<Record<string, unknown>>(
        `SELECT id, collection_id, name, created_at
           FROM user_tags WHERE tenant = $1 AND collection_id = ANY($2::text[]) ORDER BY id`,
        [engine.tenant, spaceIds],
      )
  const folders = folderResult.rows.map((value) => FolderRowSchema.parse(value))
  const folderIds = new Set(folders.map((folder) => folder.id))
  return {
    collections: collectionResult.rows.map((value) => {
      const row = CollectionRowSchema.parse(value)
      return { ...row, metadata: row.metadata ?? {}, created_at: row.created_at.toISOString() }
    }),
    // A child of a deleted folder is attached to the root: the importer requires parent_id to be in the manifest.
    folders: folders.map((row) => ({
      ...row,
      parent_id: row.parent_id !== null && folderIds.has(row.parent_id) ? row.parent_id : null,
      created_at: row.created_at.toISOString(),
    })),
    user_tags: tagResult.rows.map((value) => {
      const row = UserTagRowSchema.parse(value)
      return { ...row, created_at: row.created_at.toISOString() }
    }),
  }
}

/**
 * Nulls references to things that were not selected.
 *
 * Exports filter (footprint, pending, rejected, deleted), so an entry may point at an unselected sibling or a deleted
 * organization node. Copied as is, the import would fail with missing_reference or keep a dangling pointer. A dangling
 * `superseded_by` is the worst case: retrieval filters on `superseded_by IS NULL` and the entry would disappear from
 * search.
 */
type OrganizationIds = {
  readonly collections: readonly { readonly id: string }[]
  readonly folders: readonly { readonly id: string }[]
  readonly user_tags: readonly { readonly id: string }[]
}

function pruneDanglingReferences<Entry extends PagedExportEntry>(
  entries: readonly Entry[],
  organization: OrganizationIds,
): Entry[] {
  const entryIds = new Set(entries.map((entry) => entry.id))
  const collectionIds = new Set(organization.collections.map((collection) => collection.id))
  const folderIds = new Set(organization.folders.map((folder) => folder.id))
  const tagIds = new Set(organization.user_tags.map((tag) => tag.id))
  return entries.map((entry) => ({
    ...entry,
    collection_id: entry.collection_id != null && collectionIds.has(entry.collection_id)
      ? entry.collection_id
      : null,
    superseded_by: entry.superseded_by != null && entryIds.has(entry.superseded_by)
      ? entry.superseded_by
      : null,
    folder_id: entry.folder_id != null && folderIds.has(entry.folder_id) ? entry.folder_id : null,
    user_tag_ids: (entry.user_tag_ids ?? []).filter((tagId) => tagIds.has(tagId)),
  }))
}

export async function exportCanonicalManifest(
  engine: Engine,
  input: unknown = {},
  spaceIds?: readonly string[],
  maxRawBytes?: number,
  maxMaterializedBytes?: number,
  queryable: Queryable = engine.db,
): Promise<CanonicalManifest> {
  const options = ExportOptionsSchema.parse(input)
  const materializedRemaining = maxMaterializedBytes === undefined
    ? undefined
    : await preflightMaterializedBudget(
        engine,
        options,
        spaceIds,
        maxMaterializedBytes,
        queryable,
      )
  const result = spaceIds === undefined
    ? await queryable.query<Record<string, unknown>>(
        `SELECT id, tier, write_intent, memory_confirmed, owner_actor, memory_kind, memory_scope, collection_id, source_id, idempotency_key,
                superseded_by, source_type, external_id, canonical_url, occurred_at,
                input_hash, current_version_id, latest_version_id, created_at
           FROM entries
          WHERE tenant = $1 AND deleted = FALSE
            AND ($2::boolean OR tier <> 'footprint')
            AND ($3::boolean OR tier <> 'memory' OR memory_confirmed = TRUE)
          ORDER BY id`,
        [engine.tenant, options.include_footprint, options.include_pending],
      )
    : await queryable.query<Record<string, unknown>>(
        `SELECT id, tier, write_intent, memory_confirmed, owner_actor, memory_kind, memory_scope, collection_id, source_id, idempotency_key,
                superseded_by, source_type, external_id, canonical_url, occurred_at,
                input_hash, current_version_id, latest_version_id, created_at
           FROM entries
          WHERE tenant = $1 AND deleted = FALSE
            AND collection_id = ANY($4::text[])
            AND ($2::boolean OR tier <> 'footprint')
            AND ($3::boolean OR tier <> 'memory' OR memory_confirmed = TRUE)
          ORDER BY id`,
        [engine.tenant, options.include_footprint, options.include_pending, spaceIds],
      )
  const blobs = new Map<string, CanonicalManifest["blobs"][number]>()
  const materializedRawLimit = materializedRemaining === undefined
    ? undefined
    : Math.floor(materializedRemaining * 3 / 4)
  const effectiveRawLimit = maxRawBytes === undefined
    ? materializedRawLimit
    : materializedRawLimit === undefined
      ? maxRawBytes
      : Math.min(maxRawBytes, materializedRawLimit)
  const context: ExportBuildContext = {
    engine,
    queryable,
    options,
    blobs,
    ...(effectiveRawLimit === undefined ? {} : { rawByteBudget: { remaining: effectiveRawLimit } }),
  }
  const built: CanonicalManifest["entries"][number][] = []
  for (const value of result.rows) {
    const row: ExportEntryRow = EntryRowSchema.parse(value)
    const entry = await exportEntry(context, row)
    if (entry !== undefined) built.push(entry)
  }
  const organization = await exportOrganization(engine, spaceIds, queryable)
  const entries = pruneDanglingReferences(built, organization)
  const manifest: CanonicalManifest = {
    format: "evo-canonical-export",
    format_version: 1,
    manifest_hash: "0".repeat(64),
    exported_at: new Date().toISOString(),
    options,
    entries,
    blobs: [...blobs.values()].sort((left, right) => left.hash.localeCompare(right.hash)),
    ...(options.include_citation_history
      ? {
          citation_history: await exportCitationHistory(
            engine,
            new Map(entries.map((entry) => [entry.id, new Set(entry.versions.map((version) => version.id))])),
            spaceIds,
            queryable,
          ),
        }
      : {}),
    ...organization,
  }
  const finalized = { ...manifest, manifest_hash: canonicalManifestHash(manifest) }
  if (maxMaterializedBytes !== undefined) {
    const receiptBytes = Buffer.byteLength(JSON.stringify({
      operation: "tenant.export",
      tenant_id: engine.tenant,
      entry_count: finalized.entries.length,
      checksum_sha256: finalized.manifest_hash,
      manifest: finalized,
    }), "utf8")
    if (receiptBytes > maxMaterializedBytes) throw new ExportTooLargeError()
  }
  return finalized
}

/**
 * One page of a paged export. Entries are in ascending id order; a missing `nextCursor` marks the last page.
 *
 * A full manifest holds every original as base64 in one object, which exhausts memory on a large library. A page holds
 * only its own entries and the originals they refer to.
 *
 * Pages are not one snapshot: entries added, deleted or changed between pages appear or not depending on the cursor
 * position. The organization layer (Spaces, folders, tags) is in the first page only. Citation history follows in the
 * pages after the last entry, under the same row and byte limits. `blobs` are deduplicated within a page; the assembler
 * deduplicates by `hash` across pages. An original over the per-entry limit is omitted and the entry is still exported
 * (the capture gets `original_omitted: "too_large"` and no `blob_hash`).
 */
export type CanonicalExportPage = {
  readonly options: CanonicalManifest["options"]
  readonly entries: readonly PagedExportEntry[]
  readonly blobs: CanonicalManifest["blobs"]
  readonly organization?: {
    readonly collections: NonNullable<CanonicalManifest["collections"]>
    readonly folders: NonNullable<CanonicalManifest["folders"]>
    readonly user_tags: NonNullable<CanonicalManifest["user_tags"]>
  }
  readonly citationHistory?: NonNullable<CanonicalManifest["citation_history"]>
  readonly nextCursor?: string
}

export type CanonicalExportPageRequest = {
  /** `nextCursor` of the previous page (the id of the last entry examined). Omit to start from the beginning. */
  readonly after?: string
  readonly maxEntries: number
  /**
   * Target size of a materialized page in bytes: after the first entry, the page ends when one more would exceed it.
   */
  readonly maxPageBytes: number
  /**
   * Limit on original bytes per entry, over all its versions with each original counted once. Originals over the limit
   * are omitted.
   */
  readonly maxEntryRawBytes: number
}

/**
 * After the last entry the cursor points into citation history. The prefix cannot be an entry id (`newId` yields only
 * letters, digits and underscores) and is followed by the id of the last answer record of the previous page (empty to
 * start).
 */
const CITATION_CURSOR_PREFIX = "~citations~"

/** Maximum answer records read per citation history page, before truncation to the page byte target. */
const CITATION_PAGE_ROWS = 200

/**
 * Selects the (entry, version) pairs that appear in the export, by the same rule as `selected_versions` in preflight.
 */
async function selectedVersionPairs(
  engine: Engine,
  options: z.infer<typeof ExportOptionsSchema>,
  spaceIds: readonly string[] | undefined,
  entryIds: readonly string[] | undefined,
  queryable: Queryable,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const result = await queryable.query<{ readonly entry_id: string; readonly version_id: string }>(
    `SELECT entry.id AS entry_id, version.id AS version_id
       FROM entries AS entry
       JOIN versions AS version ON version.entry_id = entry.id
      WHERE entry.tenant = $1
        AND entry.deleted = FALSE
        AND ($2::text[] IS NULL OR entry.collection_id = ANY($2::text[]))
        AND ($3::boolean OR entry.tier <> 'footprint')
        AND ($4::boolean OR entry.tier <> 'memory' OR entry.memory_confirmed = TRUE)
        AND (
          version.status IN ('published', 'no_recallable_content')
          OR ($4::boolean AND version.status IN ('indexed', 'accepted', 'processing', 'pending'))
          OR ($5::boolean AND version.status IN ('failed', 'rejected', 'deleted'))
        )
        AND ($6::boolean OR version.id = entry.current_version_id)
        AND ($7::text[] IS NULL OR entry.id = ANY($7::text[]))
      ORDER BY entry.id, version.id`,
    [
      engine.tenant,
      spaceIds ?? null,
      options.include_footprint,
      options.include_pending,
      options.include_rejected,
      options.include_version_history,
      entryIds ?? null,
    ],
  )
  const pairs = new Map<string, Set<string>>()
  for (const row of result.rows) {
    const versions = pairs.get(row.entry_id) ?? new Set<string>()
    versions.add(row.version_id)
    pairs.set(row.entry_id, versions)
  }
  return pairs
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8")
}

/**
 * Checks only that the organization nodes referenced by this page's entries still exist, for pages after the first.
 * Uses the same visibility conditions as `exportOrganization`.
 */
async function referencedOrganizationIds(
  engine: Engine,
  spaceIds: readonly string[] | undefined,
  entries: readonly PagedExportEntry[],
  queryable: Queryable,
): Promise<OrganizationIds> {
  const ids = (values: readonly (string | null | undefined)[]): string[] =>
    [...new Set(values.filter((value): value is string => typeof value === "string"))]
  const collectionIds = ids(entries.map((entry) => entry.collection_id))
  const folderIds = ids(entries.map((entry) => entry.folder_id))
  const tagIds = ids(entries.flatMap((entry) => entry.user_tag_ids ?? []))
  const scope = spaceIds ?? null
  const [collections, folders, tags] = await Promise.all([
    collectionIds.length === 0 ? { rows: [] } : queryable.query<{ readonly id: string }>(
      `SELECT id FROM collections
        WHERE tenant = $1 AND id = ANY($2::text[]) AND deleted = FALSE
          AND ($3::text[] IS NULL OR id = ANY($3::text[]))`,
      [engine.tenant, collectionIds, scope],
    ),
    folderIds.length === 0 ? { rows: [] } : queryable.query<{ readonly id: string }>(
      `SELECT id FROM folders
        WHERE tenant = $1 AND id = ANY($2::text[]) AND deleted = FALSE
          AND ($3::text[] IS NULL OR collection_id = ANY($3::text[]))`,
      [engine.tenant, folderIds, scope],
    ),
    tagIds.length === 0 ? { rows: [] } : queryable.query<{ readonly id: string }>(
      `SELECT id FROM user_tags
        WHERE tenant = $1 AND id = ANY($2::text[])
          AND ($3::text[] IS NULL OR collection_id = ANY($3::text[]))`,
      [engine.tenant, tagIds, scope],
    ),
  ])
  return { collections: collections.rows, folders: folders.rows, user_tags: tags.rows }
}

/**
 * One page of citation history, in ascending answer record id. Every cited (entry, version) must appear in the export;
 * this is checked in SQL with the same conditions as `selectedVersionPairs`, without loading all pairs into the
 * process.
 */
async function citationHistoryPage(
  engine: Engine,
  options: z.infer<typeof ExportOptionsSchema>,
  spaceIds: readonly string[] | undefined,
  after: string,
  page: CanonicalExportPageRequest,
  queryable: Queryable,
): Promise<{ readonly history: NonNullable<CanonicalManifest["citation_history"]>; readonly nextCursor?: string }> {
  const result = await queryable.query<Record<string, unknown>>(
    `SELECT id, question, mode, answer, citations, retrieval, created_at
       FROM recall_traces AS trace
      WHERE trace.tenant = $1
        AND ($2::text = '' OR trace.id > $2)
        AND jsonb_typeof(trace.citations) = 'array'
        AND jsonb_array_length(trace.citations) > 0
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(trace.citations) AS citation
           WHERE NOT EXISTS (
             SELECT 1
               FROM entries AS entry
               JOIN versions AS version ON version.entry_id = entry.id
              WHERE entry.tenant = $1
                AND entry.id = citation->>'entry_id'
                AND version.id = citation->>'version'
                AND entry.deleted = FALSE
                AND ($3::text[] IS NULL OR entry.collection_id = ANY($3::text[]))
                AND ($4::boolean OR entry.tier <> 'footprint')
                AND ($5::boolean OR entry.tier <> 'memory' OR entry.memory_confirmed = TRUE)
                AND (
                  version.status IN ('published', 'no_recallable_content')
                  OR ($5::boolean AND version.status IN ('indexed', 'accepted', 'processing', 'pending'))
                  OR ($6::boolean AND version.status IN ('failed', 'rejected', 'deleted'))
                )
                AND ($7::boolean OR version.id = entry.current_version_id)
           )
        )
      ORDER BY trace.id
      LIMIT $8`,
    [
      engine.tenant,
      after,
      spaceIds ?? null,
      options.include_footprint,
      options.include_pending,
      options.include_rejected,
      options.include_version_history,
      Math.min(page.maxEntries * 10, CITATION_PAGE_ROWS) + 1,
    ],
  )
  const rowLimit = Math.min(page.maxEntries * 10, CITATION_PAGE_ROWS)
  const history: NonNullable<CanonicalManifest["citation_history"]>[number][] = []
  let bytes = 0
  let last: string | undefined
  let stoppedOnBytes = false
  for (const value of result.rows.slice(0, rowLimit)) {
    const row = TraceRowSchema.parse(value)
    const parsed = z.array(CitationSchema).safeParse(row.citations)
    if (!parsed.success) throw new CorruptManifestError(`trace citations: ${row.id}`)
    const trace = {
      id: row.id,
      question: row.question,
      mode: row.mode,
      answer: row.answer,
      citations: parsed.data,
      retrieval: row.retrieval ?? [],
      created_at: row.created_at.toISOString(),
    }
    const traceBytes = serializedBytes(trace)
    if (history.length > 0 && bytes + traceBytes > page.maxPageBytes) {
      stoppedOnBytes = true
      break
    }
    history.push(trace)
    bytes += traceBytes
    last = row.id
  }
  const hasMore = stoppedOnBytes || result.rows.length > history.length
  return {
    history,
    ...(hasMore && last !== undefined ? { nextCursor: `${CITATION_CURSOR_PREFIX}${last}` } : {}),
  }
}

export async function exportCanonicalManifestPage(
  engine: Engine,
  input: unknown,
  spaceIds: readonly string[] | undefined,
  page: CanonicalExportPageRequest,
  queryable: Queryable = engine.db,
): Promise<CanonicalExportPage> {
  const options = ExportOptionsSchema.parse(input)
  if (page.after?.startsWith(CITATION_CURSOR_PREFIX) === true) {
    const citations = await citationHistoryPage(
      engine,
      options,
      spaceIds,
      page.after.slice(CITATION_CURSOR_PREFIX.length),
      page,
      queryable,
    )
    return {
      options,
      entries: [],
      blobs: [],
      citationHistory: citations.history,
      ...(citations.nextCursor === undefined ? {} : { nextCursor: citations.nextCursor }),
    }
  }
  const result = await queryable.query<Record<string, unknown>>(
    `SELECT id, tier, write_intent, memory_confirmed, owner_actor, memory_kind, memory_scope, collection_id, source_id, idempotency_key,
            superseded_by, source_type, external_id, canonical_url, occurred_at,
            input_hash, current_version_id, latest_version_id, created_at
       FROM entries
      WHERE tenant = $1 AND deleted = FALSE
        AND ($4::text[] IS NULL OR collection_id = ANY($4::text[]))
        AND ($2::boolean OR tier <> 'footprint')
        AND ($3::boolean OR tier <> 'memory' OR memory_confirmed = TRUE)
        AND ($5::text IS NULL OR id > $5)
      ORDER BY id
      LIMIT $6`,
    [
      engine.tenant,
      options.include_footprint,
      options.include_pending,
      spaceIds ?? null,
      page.after ?? null,
      page.maxEntries + 1,
    ],
  )
  // The organization layer is read and returned only in the first page and counts toward its bytes.
  const organization = page.after === undefined ? await exportOrganization(engine, spaceIds, queryable) : undefined
  const built: PagedExportEntry[] = []
  const pageBlobs = new Map<string, CanonicalManifest["blobs"][number]>()
  let pageBytes = organization === undefined ? 0 : serializedBytes(organization)
  let examined = 0
  let lastExamined: string | undefined
  let stoppedOnBytes = false
  for (const value of result.rows.slice(0, page.maxEntries)) {
    const row: ExportEntryRow = EntryRowSchema.parse(value)
    const entryBlobs = new Map<string, CanonicalManifest["blobs"][number]>()
    // Each entry has its own original budget, with each original counted once. An original over budget is omitted while
    // text, versions and highlights are still exported; skipping the whole entry would drop the user's own writing.
    const entry = await exportPagedEntry({
      engine,
      queryable,
      options,
      blobs: entryBlobs,
      rawByteBudget: { remaining: page.maxEntryRawBytes },
      omitOversizedOriginals: true,
    }, row)
    if (entry !== undefined) {
      const freshBlobs = [...entryBlobs.values()].filter((blob) => !pageBlobs.has(blob.hash))
      const entryBytes = serializedBytes(entry)
        + freshBlobs.reduce((total, blob) => total + serializedBytes(blob), 0)
      // Each page examines at least one entry so the cursor advances. After that the page ends when one more entry
      // would exceed the byte target.
      if (examined > 0 && pageBytes + entryBytes > page.maxPageBytes) {
        stoppedOnBytes = true
        break
      }
      built.push(entry)
      for (const blob of freshBlobs) pageBlobs.set(blob.hash, blob)
      pageBytes += entryBytes
    }
    examined += 1
    lastExamined = row.id
  }
  const hasMore = stoppedOnBytes || result.rows.length > examined
  // A `superseded_by` that crosses pages is judged by whether the target appears in the export, not in this page.
  const supersedeTargets = [...new Set(built
    .map((entry) => entry.superseded_by)
    .filter((id): id is string => typeof id === "string"))]
  const exportable = supersedeTargets.length === 0
    ? new Map<string, ReadonlySet<string>>()
    : await selectedVersionPairs(engine, options, spaceIds, supersedeTargets, queryable)
  const references = organization ?? await referencedOrganizationIds(engine, spaceIds, built, queryable)
  const entries = pruneDanglingReferences(built, references).map((entry, index) => ({
    ...entry,
    superseded_by: built[index]?.superseded_by != null && exportable.has(built[index]?.superseded_by ?? "")
      ? built[index]?.superseded_by ?? null
      : null,
  }))
  const nextCursor = hasMore && lastExamined !== undefined
    ? lastExamined
    : options.include_citation_history ? CITATION_CURSOR_PREFIX : undefined
  return {
    options,
    entries,
    blobs: [...pageBlobs.values()].sort((left, right) => left.hash.localeCompare(right.hash)),
    ...(organization === undefined ? {} : { organization }),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  }
}
