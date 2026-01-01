import { expect, test } from "vitest"

import type { EntryCentroidPoint } from "./centroid-point.js"
import {
  entryCentroidPointId,
  fromQdrantCentroidPayload,
  qdrantCentroidPointId,
  toQdrantCentroidPoint,
} from "./centroid-point.js"

function samplePoint(overrides: Partial<EntryCentroidPoint> = {}): EntryCentroidPoint {
  return {
    tenant: "tenant_a",
    entryId: "ent_1",
    sourceVersionId: "ver_1",
    projectionVersion: 7,
    vector: [0.1, 0.2, 0.3],
    vectorHash: "b".repeat(64),
    modelId: "hash:v1",
    embeddingArtifactId: "art_embedding",
    filter: {
      tier: "knowledge",
      collectionId: null,
      sourceType: "markdown",
      language: "zh",
      tagCollection: null,
      topics: ["架构"],
      entryTime: "2026-08-12 03:04:05.123456+00",
    },
    ...overrides,
  }
}

test("the centroid point id derives from (tenant, entryId) only, so a new version overwrites the point", () => {
  const id = entryCentroidPointId({ tenant: "tenant_a", entryId: "ent_1" })
  expect(id).toMatch(/^cnt_[0-9a-f]{32}$/)
  expect(entryCentroidPointId({ tenant: "tenant_a", entryId: "ent_1" })).toBe(id)
  expect(entryCentroidPointId({ tenant: "tenant_a", entryId: "ent_2" })).not.toBe(id)
  expect(entryCentroidPointId({ tenant: "tenant_b", entryId: "ent_1" })).not.toBe(id)
})

test("centroid and chunk point ids have different prefixes", () => {
  const id = entryCentroidPointId({ tenant: "tenant_a", entryId: "ent_1" })
  expect(id.startsWith("cnt_")).toBe(true)
  expect(id.startsWith("spp_")).toBe(false)
})

test("mapping a point id to a UUID is deterministic", () => {
  const pointId = entryCentroidPointId({ tenant: "tenant_a", entryId: "ent_1" })
  const mapped = qdrantCentroidPointId(pointId)
  expect(mapped).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  expect(qdrantCentroidPointId(pointId)).toBe(mapped)
  expect(mapped.replaceAll("-", "")).toBe(pointId.slice("cnt_".length))
})

test("a malformed point id throws", () => {
  expect(() => qdrantCentroidPointId("chk_1")).toThrow(/cannot be mapped to a Qdrant UUID/)
  expect(() => qdrantCentroidPointId("spp_" + "a".repeat(32))).toThrow(/cannot be mapped to a Qdrant UUID/)
  expect(() => qdrantCentroidPointId("cnt_XYZ")).toThrow(/cannot be mapped to a Qdrant UUID/)
  expect(() => qdrantCentroidPointId(`cnt_${"a".repeat(31)}`)).toThrow(/cannot be mapped to a Qdrant UUID/)
})

test("a centroid point has a single dense channel", () => {
  const encoded = toQdrantCentroidPoint(samplePoint(), 1) as {
    readonly vector: Record<string, unknown>
  }
  expect(Object.keys(encoded.vector)).toEqual(["dense"])
  expect(encoded.vector["dense"]).toEqual([0.1, 0.2, 0.3])
})

test("state fields round-trip, with entry_time as text and as microseconds", () => {
  const point = samplePoint()
  const encoded = toQdrantCentroidPoint(point, 1_786_000_000_000_000)
  const payload = (encoded as { readonly payload: Record<string, unknown> }).payload
  expect(payload["entry_time"]).toBe("2026-08-12 03:04:05.123456+00")
  expect(payload["entry_time_us"]).toBe(1_786_000_000_000_000)
  expect(payload["projection_version"]).toBe(7)
  expect(payload["point_id"]).toBe(entryCentroidPointId({ tenant: point.tenant, entryId: point.entryId }))

  expect(fromQdrantCentroidPayload(payload)).toEqual({
    pointId: entryCentroidPointId({ tenant: point.tenant, entryId: point.entryId }),
    tenant: point.tenant,
    entryId: point.entryId,
    sourceVersionId: point.sourceVersionId,
    projectionVersion: point.projectionVersion,
    vectorHash: point.vectorHash,
    modelId: point.modelId,
    embeddingArtifactId: point.embeddingArtifactId,
    filter: point.filter,
  })
})

test("reading a payload with a missing field throws", () => {
  const payload = (toQdrantCentroidPoint(samplePoint(), 1) as { readonly payload: Record<string, unknown> }).payload
  const { model_id: _dropped, ...missing } = payload
  expect(() => fromQdrantCentroidPayload(missing)).toThrow()
  expect(() => fromQdrantCentroidPayload({ ...payload, projection_version: "7" })).toThrow()
  expect(() => fromQdrantCentroidPayload(null)).toThrow()
})

test("reading rejects a non-positive projection version", () => {
  const payload = (toQdrantCentroidPoint(samplePoint(), 1) as { readonly payload: Record<string, unknown> })
    .payload
  expect(() => fromQdrantCentroidPayload({ ...payload, projection_version: 0 })).toThrow()
  expect(() => fromQdrantCentroidPayload({ ...payload, projection_version: -1 })).toThrow()
})
