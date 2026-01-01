import { z } from "zod"

import type { Queryable } from "@mirabase/database"
import { log } from "../observability/logger.js"
import { hashParts } from "../processing/lineage-hash.js"
import { filterPayloadOf, OPTIONAL_FILTER_COLUMNS, PATH_NODE_JOIN } from "./materialize.js"
import type { ProjectionWork } from "./outbox.js"
import type { EntryCentroidMutation } from "./qdrant/centroid-store.js"
import type { EntryCentroidPoint } from "./qdrant/centroid-point.js"

const VectorSchema = z.array(z.number())

type CentroidRow = {
  readonly vector_text: string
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

/**
 * Derives a synthetic embedding artifact id for a centroid.
 *
 * It has the same shape as the ids from `stableArtifactId` but no row in `artifacts`: centroids (`doc_embeddings`) have
 * no lineage record. It is a stable identity that changes with (version, model), used in the payload and the
 * reconciliation fingerprint. It is not a joinable foreign key.
 */
export function centroidEmbeddingArtifactId(input: { readonly versionId: string; readonly modelId: string }): string {
  return `art_${hashParts(["centroid", "doc_embeddings", input.versionId, input.modelId]).slice(0, 32)}`
}

/**
 * The three filter joins (current-version language, ownership and source type, event tags) must stay identical to
 * `FILTER_COLUMNS` in `materialize.ts`, or reconciliation computes different filter payloads for the two collections.
 *
 * `vector_hash` is computed in SQL with `md5(...)` so that `reconciliation-centroid.ts` can recompute the expected hash
 * with the same expression without reading the vectors.
 */
async function loadCentroidPoint(
  db: Queryable,
  work: Extract<ProjectionWork, { readonly action: "upsert" }>,
): Promise<EntryCentroidPoint | undefined> {
  const result = await db.query<CentroidRow>(
    `SELECT array_to_json(de.vec_f32)::text AS vector_text,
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
       FROM doc_embeddings de
       JOIN entries en ON en.id = $2 AND en.tenant = $1
       LEFT JOIN documents lang ON lang.version_id = en.current_version_id
       LEFT JOIN event_tags et ON et.tenant = en.tenant AND et.entry_id = en.id
       ${PATH_NODE_JOIN}
      WHERE de.entry_id = $2 AND de.version_id = $3`,
    [work.tenant, work.entryId, work.sourceVersionId],
  )
  const row = result.rows[0]
  if (row === undefined) {
    // `runIndex` and `reembedStaleEmbeddings` always write chunks, embeddings and `doc_embeddings` together, so this
    // branch means another path broke that invariant. The chunk projection still proceeds; the warning records why the
    // centroid is missing.
    log.warn("projection.centroid_source_missing", {
      tenant: work.tenant,
      entry_id: work.entryId,
      version_id: work.sourceVersionId,
    })
    return undefined
  }
  return {
    tenant: work.tenant,
    entryId: work.entryId,
    sourceVersionId: work.sourceVersionId,
    projectionVersion: work.projectionVersion,
    vector: VectorSchema.parse(JSON.parse(row.vector_text)),
    vectorHash: row.vector_hash,
    modelId: row.model_id,
    embeddingArtifactId: centroidEmbeddingArtifactId({ versionId: work.sourceVersionId, modelId: row.model_id }),
    filter: filterPayloadOf(row),
  }
}

/**
 * Builds the `EntryCentroidMutation` for a `ProjectionWork`. It shares the outbox intent and `projectionVersion` with
 * the chunk mutation, so both collections advance under one fence.
 *
 * Returns `undefined` for an upsert whose source version has no centroid row; the caller then applies only the chunk
 * side.
 */
export async function materializeCentroidMutation(
  db: Queryable,
  work: ProjectionWork,
): Promise<EntryCentroidMutation | undefined> {
  switch (work.action) {
    case "upsert": {
      const point = await loadCentroidPoint(db, work)
      if (point === undefined) return undefined
      return {
        kind: "upsert",
        tenant: work.tenant,
        entryId: work.entryId,
        projectionVersion: work.projectionVersion,
        point,
      }
    }
    case "delete":
      return { kind: "delete", tenant: work.tenant, entryId: work.entryId, projectionVersion: work.projectionVersion }
    default: {
      const unreachable: never = work
      return unreachable
    }
  }
}
