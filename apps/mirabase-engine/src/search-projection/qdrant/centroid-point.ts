import { z } from "zod"

import { hashParts } from "../../processing/lineage-hash.js"
import type { SearchProjectionFilterPayload } from "../search-index.js"
import { DENSE_VECTOR, FIELD } from "./collection.js"
import { optionalFilterPayload, optionalFilterState, OPTIONAL_FILTER_SHAPE } from "./point.js"

/**
 * Entry centroid point and its Qdrant encoding.
 *
 * An entry has exactly one centroid point: `doc_embeddings` has one row per `version_id`, and readers use the row of
 * the current version. The point id derives from (tenant, entryId) without the version, so a new version upserts the
 * same point and Qdrant overwrites it in place. No cleanup of stale points is needed.
 *
 * A centroid is the mean of chunk vectors and has no text.
 */

export type EntryCentroidPoint = {
  readonly tenant: string
  readonly entryId: string
  readonly sourceVersionId: string
  readonly projectionVersion: number
  readonly vector: readonly number[]
  readonly vectorHash: string
  readonly modelId: string
  readonly embeddingArtifactId: string
  readonly filter: SearchProjectionFilterPayload
}

export type EntryCentroidPointState = Omit<EntryCentroidPoint, "vector"> & {
  readonly pointId: string
}

const CENTROID_ID_PREFIX = "cnt_"
const CENTROID_ID_SHAPE = /^cnt_([0-9a-f]{32})$/

/**
 * Returns the backend-independent centroid point id: `cnt_` plus a 32-digit hex digest of (tenant, entryId). The prefix
 * differs from the chunk prefix `spp_` so that logs tell the two kinds apart.
 */
export function entryCentroidPointId(input: { readonly tenant: string; readonly entryId: string }): string {
  return `${CENTROID_ID_PREFIX}${hashParts([input.tenant, input.entryId]).slice(0, 32)}`
}

/**
 * Rewrites a centroid point id as a Qdrant UUID (hyphens inserted as 8-4-4-4-12). Throws on a malformed id: that means
 * `entryCentroidPointId` changed and the collection must be rebuilt. The adapter must not pick another encoding and
 * orphan the old points.
 */
export function qdrantCentroidPointId(pointId: string): string {
  const match = CENTROID_ID_SHAPE.exec(pointId)
  if (match === null) {
    throw new TypeError(`entry centroid point id ${pointId} is not cnt_ + 32 hex digits and cannot be mapped to a Qdrant UUID`)
  }
  const hex = match[1] ?? ""
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function toQdrantCentroidPoint(point: EntryCentroidPoint, entryTimeMicros: number): unknown {
  const pointId = entryCentroidPointId({ tenant: point.tenant, entryId: point.entryId })
  return {
    id: qdrantCentroidPointId(pointId),
    // A single dense channel: centroids have no lexical channel.
    vector: { [DENSE_VECTOR]: [...point.vector] },
    payload: {
      [FIELD.pointId]: pointId,
      [FIELD.tenant]: point.tenant,
      [FIELD.entryId]: point.entryId,
      [FIELD.sourceVersionId]: point.sourceVersionId,
      [FIELD.projectionVersion]: point.projectionVersion,
      [FIELD.vectorHash]: point.vectorHash,
      [FIELD.modelId]: point.modelId,
      [FIELD.embeddingArtifactId]: point.embeddingArtifactId,
      [FIELD.tier]: point.filter.tier,
      [FIELD.collectionId]: point.filter.collectionId,
      [FIELD.sourceType]: point.filter.sourceType,
      [FIELD.language]: point.filter.language,
      [FIELD.tagCollection]: point.filter.tagCollection,
      [FIELD.topics]: [...point.filter.topics],
      [FIELD.entryTime]: point.filter.entryTime,
      [FIELD.entryTimeMicros]: entryTimeMicros,
      ...optionalFilterPayload(point.filter),
    },
  }
}

/**
 * Validates every field on read. Qdrant responses are untrusted input, and a missing field folded to `undefined` would
 * make reconciliation report every point as drift.
 */
const CentroidPayloadSchema = z.object({
  [FIELD.pointId]: z.string(),
  [FIELD.tenant]: z.string(),
  [FIELD.entryId]: z.string(),
  [FIELD.sourceVersionId]: z.string(),
  [FIELD.projectionVersion]: z.number().int().positive(),
  [FIELD.vectorHash]: z.string(),
  [FIELD.modelId]: z.string(),
  [FIELD.embeddingArtifactId]: z.string(),
  [FIELD.tier]: z.string(),
  [FIELD.collectionId]: z.string().nullable(),
  [FIELD.sourceType]: z.string(),
  [FIELD.language]: z.string().nullable(),
  [FIELD.tagCollection]: z.string().nullable(),
  [FIELD.topics]: z.array(z.string()),
  [FIELD.entryTime]: z.string(),
  ...OPTIONAL_FILTER_SHAPE,
})

export function fromQdrantCentroidPayload(payload: unknown): EntryCentroidPointState {
  const parsed = CentroidPayloadSchema.parse(payload)
  return {
    pointId: parsed[FIELD.pointId],
    tenant: parsed[FIELD.tenant],
    entryId: parsed[FIELD.entryId],
    sourceVersionId: parsed[FIELD.sourceVersionId],
    projectionVersion: parsed[FIELD.projectionVersion],
    vectorHash: parsed[FIELD.vectorHash],
    modelId: parsed[FIELD.modelId],
    embeddingArtifactId: parsed[FIELD.embeddingArtifactId],
    filter: {
      tier: parsed[FIELD.tier],
      collectionId: parsed[FIELD.collectionId],
      sourceType: parsed[FIELD.sourceType],
      language: parsed[FIELD.language],
      tagCollection: parsed[FIELD.tagCollection],
      topics: parsed[FIELD.topics],
      entryTime: parsed[FIELD.entryTime],
      ...optionalFilterState(parsed),
    },
  }
}

/** The payload fields `listPoints` requests. The vector is omitted; reconciliation does not use it. */
export const CENTROID_STATE_PAYLOAD_FIELDS: readonly string[] = Object.keys(CentroidPayloadSchema.shape)
