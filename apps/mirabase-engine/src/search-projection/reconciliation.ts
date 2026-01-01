import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { hashParts } from "../processing/lineage-hash.js"
import { filterPayloadOf, OPTIONAL_FILTER_COLUMNS, PATH_NODE_JOIN } from "./materialize.js"
import type { SearchIndex, SearchProjectionPointState } from "./search-index.js"
import { optionalFilterParts, projectionPointId } from "./search-index.js"

/**
 * Reconciliation compares state, not content.
 *
 * The expected state is computed from PostgreSQL without text or vectors: the artifact `content_hash` of chunk and
 * embedding is a stable digest of the content. This is therefore a narrower query than `loadPoints` in
 * `materialize.ts`, and the JOIN conditions of the two must stay identical (chunks of the same version, embeddings of
 * the same model, each with a registered artifact).
 */

const ProjectionVersionSchema = z.coerce.number().int().positive().safe()

type DesiredPointRow = {
  readonly entry_id: string
  // The JOIN requires `c.version_id = en.current_version_id`, so this column is never NULL in the result.
  readonly source_version_id: string
  readonly projection_version: string
  readonly chunk_id: string
  readonly sequence: number
  readonly chunk_artifact_id: string
  readonly text_hash: string
  readonly embedding_artifact_id: string
  readonly vector_hash: string
  readonly model_id: string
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

export type ProjectionDrift = {
  /** Points the database expects that the index lacks. */
  readonly missing: number
  /**
   * Points present on both sides whose index state differs from the expected state in any field (older version, content
   * hash drift, model or source version mismatch).
   */
  readonly stale: number
  /** Points in the index that the database no longer expects (entry purged, version replaced, or an unknown id). */
  readonly orphan: number
  /** Entries to replay, mapped to their current version watermark in the index. */
  readonly affected: ReadonlyMap<string, number>
}

async function loadDesiredPoints(
  db: Queryable,
  tenant: string,
): Promise<ReadonlyMap<string, SearchProjectionPointState>> {
  // The expected state follows the entry's current version, not the version recorded in the ledger. A late publish of
  // an old version can move the ledger and the index to the old version together; comparing only those two would never
  // show that dense retrieval points at text that is no longer current. A ledger that disagrees with the current
  // version is itself drift. `scheduleRepairJob` realigns the ledger with the current version before the replay, so
  // `materialize.ts` projects what is expected here.
  const result = await db.query<DesiredPointRow>(
    `SELECT outbox.entry_id,
            en.current_version_id AS source_version_id,
            outbox.projection_version::text AS projection_version,
            c.id AS chunk_id,
            c.seq AS sequence,
            chunk_artifact.id AS chunk_artifact_id,
            chunk_artifact.content_hash AS text_hash,
            embedding_artifact.id AS embedding_artifact_id,
            embedding_artifact.content_hash AS vector_hash,
            embedding.model AS model_id,
            en.tier,
            en.collection_id,
            en.source_type,
            lang.meta->>'language' AS language,
            et.collection AS tag_collection,
            et.topics::text AS topics,
            COALESCE(en.occurred_at, en.created_at)::text AS entry_time,
            ${OPTIONAL_FILTER_COLUMNS}
       FROM search_projection_outbox outbox
       JOIN entries en ON en.id = outbox.entry_id AND en.tenant = outbox.tenant
       JOIN chunks c
         ON c.entry_id = outbox.entry_id
        AND c.version_id = en.current_version_id
       LEFT JOIN documents lang ON lang.version_id = en.current_version_id
       LEFT JOIN event_tags et ON et.tenant = en.tenant AND et.entry_id = en.id
       ${PATH_NODE_JOIN}
       JOIN embeddings embedding ON embedding.chunk_id = c.id
       JOIN artifacts chunk_artifact
         ON chunk_artifact.tenant = outbox.tenant
        AND chunk_artifact.entry_id = outbox.entry_id
        AND chunk_artifact.version_id = en.current_version_id
        AND chunk_artifact.kind = 'chunk'
        AND chunk_artifact.source_table = 'chunks'
        AND chunk_artifact.source_id = c.id
       JOIN artifacts embedding_artifact
         ON embedding_artifact.tenant = outbox.tenant
        AND embedding_artifact.entry_id = outbox.entry_id
        AND embedding_artifact.version_id = en.current_version_id
        AND embedding_artifact.kind = 'embedding'
        AND embedding_artifact.source_table = 'embeddings'
        AND embedding_artifact.source_id = embedding.chunk_id
        AND embedding_artifact.model_id = embedding.model
      WHERE outbox.tenant = $1 AND outbox.action = 'upsert'
      ORDER BY outbox.entry_id, c.seq, c.id`,
    [tenant],
  )
  const desired = new Map<string, SearchProjectionPointState>()
  for (const row of result.rows) {
    const pointId = projectionPointId({ tenant, entryId: row.entry_id, sequence: row.sequence })
    desired.set(pointId, {
      pointId,
      tenant,
      entryId: row.entry_id,
      sourceVersionId: row.source_version_id,
      projectionVersion: ProjectionVersionSchema.parse(row.projection_version),
      chunkId: row.chunk_id,
      sequence: row.sequence,
      textHash: row.text_hash,
      vectorHash: row.vector_hash,
      modelId: row.model_id,
      chunkArtifactId: row.chunk_artifact_id,
      embeddingArtifactId: row.embedding_artifact_id,
      filter: filterPayloadOf(row),
    })
  }
  return desired
}

/**
 * Folds the state fields into one comparable scalar.
 *
 * No deep comparison: an adapter may return objects with more fields than `SearchProjectionPointState` declares (the
 * test double returns stored points with text and vector). Only the declared fields are compared.
 *
 * `hashParts` is used instead of string concatenation because it is length-framed: ["a","b"] and ["ab",""] do not
 * collide. Some fields are free text (`modelId` comes from the provider), and a collision would hide drift.
 */
export function stateFingerprint(point: SearchProjectionPointState): string {
  return hashParts([
    point.tenant,
    point.entryId,
    point.sourceVersionId,
    point.projectionVersion,
    point.sequence,
    point.chunkId,
    point.textHash,
    point.vectorHash,
    point.modelId,
    point.chunkArtifactId,
    point.embeddingArtifactId,
    // The payload is part of the fingerprint: ownership changes and tagging change it independently of content, and a
    // stale filter dimension makes the entry silently unretrievable in its new scope.
    point.filter.tier,
    point.filter.collectionId ?? "",
    point.filter.sourceType,
    point.filter.language ?? "",
    point.filter.tagCollection ?? "",
    // `topics` is a set, so it is sorted first: order is not drift.
    [...point.filter.topics].sort().join("\u0000"),
    point.filter.entryTime,
    ...optionalFilterParts(point.filter),
  ])
}

export async function classifyProjectionDrift(
  db: Queryable,
  searchIndex: SearchIndex,
  tenant: string,
): Promise<ProjectionDrift> {
  const desired = await loadDesiredPoints(db, tenant)
  const actual = await searchIndex.listPoints(tenant)

  // The watermark is taken over all points of an entry, not only the drifted ones: the replay must reach the entry's
  // highest version in the index, or the adapter rejects it as a late write.
  const observed = new Map<string, number>()
  for (const point of actual) {
    observed.set(point.entryId, Math.max(observed.get(point.entryId) ?? 0, point.projectionVersion))
  }

  const affected = new Map<string, number>()
  const markAffected = (entryId: string): void => {
    affected.set(entryId, observed.get(entryId) ?? 0)
  }

  let missing = 0
  let stale = 0
  let orphan = 0
  const indexed = new Set<string>()
  for (const point of actual) {
    indexed.add(point.pointId)
    const want = desired.get(point.pointId)
    if (want === undefined) {
      orphan += 1
      markAffected(point.entryId)
      continue
    }
    if (stateFingerprint(want) !== stateFingerprint(point)) {
      stale += 1
      markAffected(want.entryId)
    }
  }
  for (const [pointId, want] of desired) {
    if (indexed.has(pointId)) continue
    missing += 1
    markAffected(want.entryId)
  }

  return { missing, stale, orphan, affected }
}
