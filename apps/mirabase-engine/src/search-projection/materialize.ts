import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { sparseVectorFor } from "../recall/sparse.js"
import { chunkIndexText } from "@mirabase/lexical"
import type { ProjectionWork } from "./outbox.js"
import type {
  SearchProjectionFilterPayload,
  SearchProjectionMutation,
  SearchProjectionPoint,
} from "./search-index.js"
import { projectionPointId } from "./search-index.js"

const VectorSchema = z.array(z.number())

const TopicsSchema = z.array(z.string())

type PointRow = {
  readonly chunk_id: string
  readonly sequence: number
  readonly text: string
  readonly model_id: string
  readonly vector_text: string
  readonly chunk_artifact_id: string
  readonly text_hash: string
  readonly embedding_artifact_id: string
  readonly vector_hash: string
  readonly index_title: string | null
  readonly tier: string
  readonly collection_id: string | null
  readonly source_type: string
  readonly language: string | null
  readonly tag_collection: string | null
  readonly topics: string | null
  readonly entry_time: string
  readonly path_ancestors: readonly string[] | null
  readonly labels: readonly string[]
}

/**
 * The filter payload must come from the same sources as `compileCandidateFilter`:
 *
 * - `entry_time` uses the same `COALESCE(occurred_at, created_at)`.
 * - `language` is `documents.meta->>'language'` of the current version, not of the projected source version; the two
 *   differ after a re-embed.
 * - `tag_collection` and `topics` come from `event_tags` through a LEFT JOIN, so untagged entries are still projected.
 * - `path_ancestors` comes from `path_nodes` and `labels` is `entries.labels`.
 *
 * These joins must stay identical to `loadDesiredPoints` in `reconciliation.ts`, or reconciliation reports drift
 * forever.
 *
 * Timestamps are selected as `::text`: a JS Date keeps only milliseconds while `timestamptz` has microseconds, and a
 * time-window boundary would lose a row.
 */
export const OPTIONAL_FILTER_COLUMNS = "pn.ancestor_ids AS path_ancestors, en.labels"

/**
 * Only developer API files have path nodes. LEFT JOIN: entries without a path are still projected and simply do not
 * match the path dimension.
 */
export const PATH_NODE_JOIN = "LEFT JOIN path_nodes pn ON pn.tenant = en.tenant AND pn.entry_id = en.id"

const FILTER_COLUMNS = `en.tier,
            en.collection_id,
            en.source_type,
            lang.meta->>'language' AS language,
            et.collection AS tag_collection,
            et.topics::text AS topics,
            COALESCE(en.occurred_at, en.created_at)::text AS entry_time,
            ${OPTIONAL_FILTER_COLUMNS}`

async function loadPoints(db: Queryable, work: Extract<ProjectionWork, { readonly action: "upsert" }>): Promise<readonly SearchProjectionPoint[]> {
  const result = await db.query<PointRow>(
    `SELECT c.id AS chunk_id,
            c.seq AS sequence,
            c.text,
            embedding.model AS model_id,
            -- Source of the values: only vec_f32. The legacy vec column was dropped with
            -- migration 0039, whose authorisation gate checked live before the DROP that
            -- no row had vec set while vec_f32 was empty, so the narrowing never reads an empty value.
            array_to_json(embedding.vec_f32)::text AS vector_text,
            chunk_artifact.id AS chunk_artifact_id,
            chunk_artifact.content_hash AS text_hash,
            embedding_artifact.id AS embedding_artifact_id,
            embedding_artifact.content_hash AS vector_hash,
            src.title AS index_title,
            ${FILTER_COLUMNS}
       FROM chunks c
       -- Entries that cannot be retrieved (deleted or superseded) materialise no points: the ledger should hold a delete anyway,
       -- and this is the last gate: if some path failed to record the delete intent, this still writes an empty point set
       -- (a whole replacement, which withdraws it) instead of projecting the old text into the external index again.
       JOIN entries en ON en.id = $2 AND en.tenant = $1 AND en.deleted = FALSE AND en.superseded_by IS NULL
       -- src is the document of **the version this projection is for**, not the current one: the sparse vector must use the same input text
       -- (title and text) as the fts of that version. lang below uses the current version, because the scope
       -- compiler decides the language by the current version. The two JOINs read different versions on purpose.
       LEFT JOIN documents src ON src.version_id = $3
       LEFT JOIN documents lang ON lang.version_id = en.current_version_id
       LEFT JOIN event_tags et ON et.tenant = en.tenant AND et.entry_id = en.id
       ${PATH_NODE_JOIN}
       JOIN embeddings embedding ON embedding.chunk_id = c.id
       JOIN artifacts chunk_artifact
         ON chunk_artifact.tenant = $1
        AND chunk_artifact.entry_id = $2
        AND chunk_artifact.version_id = $3
        AND chunk_artifact.kind = 'chunk'
        AND chunk_artifact.source_table = 'chunks'
        AND chunk_artifact.source_id = c.id
       JOIN artifacts embedding_artifact
         ON embedding_artifact.tenant = $1
        AND embedding_artifact.entry_id = $2
        AND embedding_artifact.version_id = $3
        AND embedding_artifact.kind = 'embedding'
        AND embedding_artifact.source_table = 'embeddings'
        AND embedding_artifact.source_id = embedding.chunk_id
        AND embedding_artifact.model_id = embedding.model
      WHERE c.entry_id = $2 AND c.version_id = $3
      ORDER BY c.seq, c.id`,
    [work.tenant, work.entryId, work.sourceVersionId],
  )
  return result.rows.map((row) => ({
    pointId: projectionPointId({ tenant: work.tenant, entryId: work.entryId, sequence: row.sequence }),
    tenant: work.tenant,
    entryId: work.entryId,
    sourceVersionId: work.sourceVersionId,
    projectionVersion: work.projectionVersion,
    chunkId: row.chunk_id,
    sequence: row.sequence,
    text: row.text,
    textHash: row.text_hash,
    vector: VectorSchema.parse(JSON.parse(row.vector_text)),
    vectorHash: row.vector_hash,
    modelId: row.model_id,
    chunkArtifactId: row.chunk_artifact_id,
    embeddingArtifactId: row.embedding_artifact_id,
    filter: filterPayloadOf(row),
    // Same input as `fts`: `chunkIndexText` is the single implementation of that rule, so the lexical channel also sees
    // title words.
    sparseVector: sparseVectorFor(chunkIndexText(row.index_title, row.text)),
  }))
}

/** Maps a row to the filter payload. `topics` is a JSONB array and is NULL for untagged entries. */
export function filterPayloadOf(row: {
  readonly tier: string
  readonly collection_id: string | null
  readonly source_type: string
  readonly language: string | null
  readonly tag_collection: string | null
  readonly topics: string | null
  readonly entry_time: string
  readonly path_ancestors: readonly string[] | null
  readonly labels: readonly string[]
}): SearchProjectionFilterPayload {
  return {
    tier: row.tier,
    collectionId: row.collection_id,
    sourceType: row.source_type,
    language: row.language,
    tagCollection: row.tag_collection,
    topics: row.topics === null ? [] : TopicsSchema.parse(JSON.parse(row.topics)),
    entryTime: row.entry_time,
    ...(row.path_ancestors === null || row.path_ancestors.length === 0 ? {} : { pathAncestors: row.path_ancestors }),
    ...(row.labels.length === 0 ? {} : { labels: row.labels }),
  }
}

export async function materializeProjectionMutation(
  db: Queryable,
  work: ProjectionWork,
): Promise<SearchProjectionMutation> {
  switch (work.action) {
    case "upsert":
      return {
        kind: "upsert",
        tenant: work.tenant,
        entryId: work.entryId,
        sourceVersionId: work.sourceVersionId,
        projectionVersion: work.projectionVersion,
        points: await loadPoints(db, work),
      }
    case "delete":
      return {
        kind: "delete",
        tenant: work.tenant,
        entryId: work.entryId,
        projectionVersion: work.projectionVersion,
      }
    default: {
      const unreachable: never = work
      return unreachable
    }
  }
}
