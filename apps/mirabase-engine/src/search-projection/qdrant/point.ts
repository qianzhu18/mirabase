import { z } from "zod"

import type { SearchProjectionFilterPayload, SearchProjectionPoint, SearchProjectionPointState } from "../search-index.js"
import { DENSE_VECTOR, FIELD, SPARSE_VECTOR } from "./collection.js"

/**
 * Projection point and its Qdrant encoding.
 *
 * The chunk text (`SearchProjectionPoint.text`) is not written. Qdrant is an external service and nothing here needs
 * the text: reconciliation compares `text_hash`, and the candidate layer returns no text fields.
 *
 * This does not make the content unrecoverable. The sparse vector is written, and it is a bag of term frequencies keyed
 * by `sparseTermId` (FNV-1a): anyone holding the collection can hash a candidate vocabulary and recover the multiset of
 * terms of a chunk, without their order. Dense vectors are open to embedding inversion. The sparse vector is written
 * anyway because the lexical channel is half of hybrid retrieval. Do not describe this as content never leaving the
 * deployment.
 */

const UUID_SHAPE = /^spp_([0-9a-f]{32})$/

/**
 * Rewrites a point id as a Qdrant UUID.
 *
 * Qdrant accepts only unsigned integers or UUIDs as point ids, while `projectionPointId` yields `spp_` plus 32 hex
 * digits. The digits are hyphenated as 8-4-4-4-12. The mapping is deterministic and injective, so replaying a logical
 * chunk always hits the same point, which is what lets an upsert replace it without orphans.
 *
 * Throws on a malformed id instead of falling back to another encoding: that means `projectionPointId` changed and the
 * projection must be rebuilt.
 */
export function qdrantPointId(pointId: string): string {
  const match = UUID_SHAPE.exec(pointId)
  if (match === null) {
    throw new TypeError(`projection point id ${pointId} is not spp_ + 32 hex digits and cannot be mapped to a Qdrant UUID`)
  }
  const hex = match[1] ?? ""
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function toQdrantPoint(point: SearchProjectionPoint, entryTimeMicros: number): unknown {
  return {
    id: qdrantPointId(point.pointId),
    vector: {
      [DENSE_VECTOR]: [...point.vector],
      // An empty sparse vector is valid (a chunk of punctuation only) and Qdrant accepts it.
      [SPARSE_VECTOR]: {
        indices: [...point.sparseVector.indices],
        values: [...point.sparseVector.values],
      },
    },
    payload: {
      [FIELD.pointId]: point.pointId,
      [FIELD.tenant]: point.tenant,
      [FIELD.entryId]: point.entryId,
      [FIELD.sourceVersionId]: point.sourceVersionId,
      [FIELD.projectionVersion]: point.projectionVersion,
      [FIELD.chunkId]: point.chunkId,
      [FIELD.sequence]: point.sequence,
      [FIELD.textHash]: point.textHash,
      [FIELD.vectorHash]: point.vectorHash,
      [FIELD.modelId]: point.modelId,
      [FIELD.chunkArtifactId]: point.chunkArtifactId,
      [FIELD.embeddingArtifactId]: point.embeddingArtifactId,
      [FIELD.tier]: point.filter.tier,
      [FIELD.collectionId]: point.filter.collectionId,
      [FIELD.sourceType]: point.filter.sourceType,
      [FIELD.language]: point.filter.language,
      [FIELD.tagCollection]: point.filter.tagCollection,
      [FIELD.topics]: [...point.filter.topics],
      // The canonical PostgreSQL text is kept as is: the reconciliation fingerprint (`stateFingerprint`) compares it,
      // and it cannot be recovered from the microseconds.
      [FIELD.entryTime]: point.filter.entryTime,
      [FIELD.entryTimeMicros]: entryTimeMicros,
      ...optionalFilterPayload(point.filter),
    },
  }
}

/** Omits the key when the field is empty, so App points stay byte-identical. Shared by chunks and centroids. */
export function optionalFilterPayload(filter: SearchProjectionFilterPayload): Readonly<Record<string, readonly string[]>> {
  return {
    ...(filter.pathAncestors === undefined ? {} : { [FIELD.pathAncestors]: [...filter.pathAncestors] }),
    ...(filter.labels === undefined ? {} : { [FIELD.labels]: [...filter.labels] }),
  }
}

/**
 * Reads the optional fields back. A missing key stays missing and is not folded into an empty array: the reconciliation
 * fingerprint must match the written state.
 */
export function optionalFilterState(payload: {
  readonly [FIELD.pathAncestors]?: readonly string[] | undefined
  readonly [FIELD.labels]?: readonly string[] | undefined
}): Pick<SearchProjectionFilterPayload, "pathAncestors" | "labels"> {
  const pathAncestors = payload[FIELD.pathAncestors]
  const labels = payload[FIELD.labels]
  return { ...(pathAncestors === undefined ? {} : { pathAncestors }), ...(labels === undefined ? {} : { labels }) }
}

export const OPTIONAL_FILTER_SHAPE = {
  [FIELD.pathAncestors]: z.array(z.string()).optional(),
  [FIELD.labels]: z.array(z.string()).optional(),
}

/**
 * Validates every field on read.
 *
 * Qdrant responses are untrusted input: a collection written by another tool, a renamed field or a behavior change must
 * not turn into `undefined`. Reconciliation would then report every point as drift and schedule repairs that cannot
 * succeed.
 */
const PayloadSchema = z.object({
  [FIELD.pointId]: z.string(),
  [FIELD.tenant]: z.string(),
  [FIELD.entryId]: z.string(),
  [FIELD.sourceVersionId]: z.string(),
  [FIELD.projectionVersion]: z.number().int().positive(),
  [FIELD.chunkId]: z.string(),
  [FIELD.sequence]: z.number().int().nonnegative(),
  [FIELD.textHash]: z.string(),
  [FIELD.vectorHash]: z.string(),
  [FIELD.modelId]: z.string(),
  [FIELD.chunkArtifactId]: z.string(),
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

export function fromQdrantPayload(payload: unknown): SearchProjectionPointState {
  const parsed = PayloadSchema.parse(payload)
  return {
    pointId: parsed[FIELD.pointId],
    tenant: parsed[FIELD.tenant],
    entryId: parsed[FIELD.entryId],
    sourceVersionId: parsed[FIELD.sourceVersionId],
    projectionVersion: parsed[FIELD.projectionVersion],
    chunkId: parsed[FIELD.chunkId],
    sequence: parsed[FIELD.sequence],
    textHash: parsed[FIELD.textHash],
    vectorHash: parsed[FIELD.vectorHash],
    modelId: parsed[FIELD.modelId],
    chunkArtifactId: parsed[FIELD.chunkArtifactId],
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

/** The payload fields `listPoints` requests. Dense and sparse vectors are omitted; reconciliation does not use them. */
export const STATE_PAYLOAD_FIELDS: readonly string[] = Object.keys(PayloadSchema.shape)
