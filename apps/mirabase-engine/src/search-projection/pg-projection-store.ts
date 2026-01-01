import type { Db } from "../db/db.js"
import { applyUnderProjectionFence } from "./projection-watermark.js"
import type {
  SearchIndex,
  SearchProjectionApplyResult,
  SearchProjectionMutation,
  SearchProjectionPointState,
} from "./search-index.js"

/**
 * A `SearchIndex` implementation that stores materialized projection points in PostgreSQL.
 *
 * It implements only the write path. Retrieval never reads this table: without a vector index, recall falls back to
 * full-text search only. Deployments without external services and most tests use it, and it shares the fence with the
 * vector index implementation.
 */
export class PgProjectionStore implements SearchIndex {
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  /**
   * The same port reading and writing through another `db`; shared
   * caches stay shared.
   */
  withDb(db: Db): PgProjectionStore {
    return new PgProjectionStore(db)
  }

  /**
   * The fence lives in `applyUnderProjectionFence` and is shared by both `SearchIndex` implementations.
   */
  async apply(mutation: SearchProjectionMutation): Promise<SearchProjectionApplyResult> {
    return applyUnderProjectionFence(this.#db, mutation, async (tx) => {
      // Clear the entry's points first: an upsert replaces the whole set. Otherwise a new version with fewer chunks
      // leaves stale chunks searchable. A delete takes the same path; the fence keeps the watermark.
      await tx.query("DELETE FROM search_projection_points WHERE entry_id = $1 AND tenant = $2", [mutation.entryId, mutation.tenant])
      if (mutation.kind === "upsert") {
        for (const point of mutation.points) {
          await tx.query(
            `INSERT INTO search_projection_points (
               point_id, tenant, entry_id, source_version_id, projection_version,
               chunk_id, seq, text, text_hash, vector, vector_hash, model_id,
               chunk_artifact_id, embedding_artifact_id,
               filter_tier, filter_collection_id, filter_source_type, filter_language,
               filter_tag_collection, filter_topics, filter_entry_time,
               sparse_indices, sparse_values, filter_path_ancestors, filter_labels
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               $15, $16, $17, $18, $19, $20::jsonb, $21, $22::jsonb, $23::jsonb, $24::text[], $25::text[]
             )`,
            [
              point.pointId,
              point.tenant,
              point.entryId,
              point.sourceVersionId,
              point.projectionVersion,
              point.chunkId,
              point.sequence,
              point.text,
              point.textHash,
              JSON.stringify(point.vector),
              point.vectorHash,
              point.modelId,
              point.chunkArtifactId,
              point.embeddingArtifactId,
              point.filter.tier,
              point.filter.collectionId,
              point.filter.sourceType,
              point.filter.language,
              point.filter.tagCollection,
              JSON.stringify(point.filter.topics),
              point.filter.entryTime,
              JSON.stringify(point.sparseVector.indices),
              JSON.stringify(point.sparseVector.values),
              point.filter.pathAncestors ?? null,
              point.filter.labels ?? null,
            ],
          )
        }
      }
    })
  }

  async hasEntryPoints(tenant: string, entryId: string): Promise<boolean> {
    const result = await this.#db.query(
      "SELECT 1 FROM search_projection_points WHERE tenant = $1 AND entry_id = $2 LIMIT 1",
      [tenant, entryId],
    )
    return result.rows.length > 0
  }

  /**
   * Returns state only. Text, vector and sparse vector are omitted: reconciliation compares identity and hashes
   * (`stateFingerprint`).
   */
  async listPoints(tenant: string): Promise<readonly SearchProjectionPointState[]> {
    const result = await this.#db.query<{
      readonly point_id: string
      readonly entry_id: string
      readonly source_version_id: string
      readonly projection_version: string
      readonly chunk_id: string
      readonly seq: number
      readonly text_hash: string
      readonly vector_hash: string
      readonly model_id: string
      readonly chunk_artifact_id: string
      readonly embedding_artifact_id: string
      readonly filter_tier: string
      readonly filter_collection_id: string | null
      readonly filter_source_type: string
      readonly filter_language: string | null
      readonly filter_tag_collection: string | null
      readonly filter_topics: readonly string[]
      readonly filter_entry_time: string
      readonly filter_path_ancestors: readonly string[] | null
      readonly filter_labels: readonly string[] | null
    }>(
      `SELECT point_id, entry_id, source_version_id, projection_version::text,
              chunk_id, seq, text_hash, vector_hash, model_id,
              chunk_artifact_id, embedding_artifact_id,
              filter_tier, filter_collection_id, filter_source_type, filter_language,
              filter_tag_collection, filter_topics, filter_entry_time,
              filter_path_ancestors, filter_labels
         FROM search_projection_points
        WHERE tenant = $1
        ORDER BY entry_id, seq`,
      [tenant],
    )
    return result.rows.map((row) => ({
      pointId: row.point_id,
      tenant,
      entryId: row.entry_id,
      sourceVersionId: row.source_version_id,
      projectionVersion: Number(row.projection_version),
      chunkId: row.chunk_id,
      sequence: row.seq,
      textHash: row.text_hash,
      vectorHash: row.vector_hash,
      modelId: row.model_id,
      chunkArtifactId: row.chunk_artifact_id,
      embeddingArtifactId: row.embedding_artifact_id,
      filter: {
        tier: row.filter_tier,
        collectionId: row.filter_collection_id,
        sourceType: row.filter_source_type,
        language: row.filter_language,
        tagCollection: row.filter_tag_collection,
        topics: row.filter_topics,
        entryTime: row.filter_entry_time,
        ...(row.filter_path_ancestors === null ? {} : { pathAncestors: row.filter_path_ancestors }),
        ...(row.filter_labels === null ? {} : { labels: row.filter_labels }),
      },
    }))
  }

  async clear(tenant: string): Promise<void> {
    await this.#db.query("DELETE FROM search_projection_points WHERE tenant = $1", [tenant])
  }
}

export function createPgProjectionStore(db: Db): PgProjectionStore {
  return new PgProjectionStore(db)
}
