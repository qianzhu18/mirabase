import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { hashParts } from "../processing/lineage-hash.js"
import { filterPayloadOf, OPTIONAL_FILTER_COLUMNS, PATH_NODE_JOIN } from "./materialize.js"
import { centroidEmbeddingArtifactId } from "./materialize-centroid.js"
import type { ProjectionDrift } from "./reconciliation.js"
import { optionalFilterParts } from "./search-index.js"
import type { EntryCentroidIndex } from "./qdrant/centroid-store.js"
import { entryCentroidPointId } from "./qdrant/centroid-point.js"
import type { EntryCentroidPointState } from "./qdrant/centroid-point.js"

/**
 * Reconciliation of the centroid collection, with the same classes as `classifyProjectionDrift` in `reconciliation.ts`
 * (missing, stale, orphan, affected).
 *
 * It is computed separately because centroids and chunks drift independently: the two vector index writes share no
 * transaction (`applyProjectionJob` in `worker.ts`), so a crash can leave the chunks clean and the centroid drifted.
 * `reconcileSearchProjection` in `service.ts` repairs the union of both `affected` sets.
 *
 * `vectorHash` is compared through the same `md5(...)` SQL expression as in `materialize-centroid.ts`, so the vectors
 * are never read into JS. The two expressions must stay identical, or unchanged centroids are reported as drift.
 */

const ProjectionVersionSchema = z.coerce.number().int().positive().safe()

type DesiredCentroidRow = {
  readonly entry_id: string
  readonly source_version_id: string
  readonly projection_version: string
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

async function loadDesiredCentroids(
  db: Queryable,
  tenant: string,
): Promise<ReadonlyMap<string, EntryCentroidPointState>> {
  const result = await db.query<DesiredCentroidRow>(
    // The expected state follows the entry's current version, not the version recorded in the ledger (as in
    // `reconciliation.ts`).
    `SELECT outbox.entry_id,
            en.current_version_id AS source_version_id,
            outbox.projection_version::text AS projection_version,
            -- The same expression as loadCentroidPoint in materialize-centroid.ts (only vec_f32;
            -- the legacy vec column went away with migration 0039).
            -- If the two diverge, reconciliation computes drift while the content has not changed.
            md5(array_to_json(de.vec_f32)::text) AS vector_hash,
            de.model AS model_id,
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
       JOIN doc_embeddings de
         ON de.entry_id = outbox.entry_id
        AND de.version_id = en.current_version_id
       LEFT JOIN documents lang ON lang.version_id = en.current_version_id
       LEFT JOIN event_tags et ON et.tenant = en.tenant AND et.entry_id = en.id
       ${PATH_NODE_JOIN}
      WHERE outbox.tenant = $1 AND outbox.action = 'upsert'
      ORDER BY outbox.entry_id`,
    [tenant],
  )
  const desired = new Map<string, EntryCentroidPointState>()
  for (const row of result.rows) {
    const pointId = entryCentroidPointId({ tenant, entryId: row.entry_id })
    desired.set(pointId, {
      pointId,
      tenant,
      entryId: row.entry_id,
      sourceVersionId: row.source_version_id,
      projectionVersion: ProjectionVersionSchema.parse(row.projection_version),
      vectorHash: row.vector_hash,
      modelId: row.model_id,
      embeddingArtifactId: centroidEmbeddingArtifactId({ versionId: row.source_version_id, modelId: row.model_id }),
      filter: filterPayloadOf(row),
    })
  }
  return desired
}

export function centroidStateFingerprint(point: EntryCentroidPointState): string {
  return hashParts([
    point.tenant,
    point.entryId,
    point.sourceVersionId,
    point.projectionVersion,
    point.vectorHash,
    point.modelId,
    point.embeddingArtifactId,
    point.filter.tier,
    point.filter.collectionId ?? "",
    point.filter.sourceType,
    point.filter.language ?? "",
    point.filter.tagCollection ?? "",
    [...point.filter.topics].sort().join(" "),
    point.filter.entryTime,
    ...optionalFilterParts(point.filter),
  ])
}

export async function classifyCentroidDrift(
  db: Queryable,
  entryCentroidIndex: EntryCentroidIndex,
  tenant: string,
): Promise<ProjectionDrift> {
  const desired = await loadDesiredCentroids(db, tenant)
  const actual = await entryCentroidIndex.listPoints(tenant)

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
    if (centroidStateFingerprint(want) !== centroidStateFingerprint(point)) {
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
