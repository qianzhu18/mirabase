import { expect, test } from "vitest"

import { sparseTermId, sparseVectorFor } from "../../recall/sparse.js"
import type { SearchProjectionPoint } from "../search-index.js"
import { projectionPointId } from "../search-index.js"
import { fromQdrantPayload, qdrantPointId, STATE_PAYLOAD_FIELDS, toQdrantPoint } from "./point.js"

const SECRET = "用户正文，一个字都不该出现在外部索引里"

function samplePoint(overrides: Partial<SearchProjectionPoint> = {}): SearchProjectionPoint {
  return {
    pointId: projectionPointId({ tenant: "tenant_a", entryId: "ent_1", sequence: 3 }),
    tenant: "tenant_a",
    entryId: "ent_1",
    sourceVersionId: "ver_1",
    projectionVersion: 7,
    chunkId: "chk_1",
    sequence: 3,
    text: SECRET,
    textHash: "a".repeat(64),
    vector: [0.1, 0.2, 0.3],
    vectorHash: "b".repeat(64),
    modelId: "hash:v1",
    chunkArtifactId: "art_chunk",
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
    sparseVector: { indices: [3, 9], values: [1, 2] },
    ...overrides,
  }
}

test("mapping a point id to a UUID is deterministic, so a logical chunk always maps to the same point", () => {
  const pointId = projectionPointId({ tenant: "tenant_a", entryId: "ent_1", sequence: 3 })
  const mapped = qdrantPointId(pointId)
  expect(mapped).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  expect(qdrantPointId(pointId)).toBe(mapped)
  expect(mapped.replaceAll("-", "")).toBe(pointId.slice("spp_".length))

  const other = projectionPointId({ tenant: "tenant_a", entryId: "ent_1", sequence: 4 })
  expect(qdrantPointId(other)).not.toBe(mapped)
})

test("a malformed point id throws instead of switching to another encoding", () => {
  expect(() => qdrantPointId("chk_1")).toThrow(/cannot be mapped to a Qdrant UUID/)
  expect(() => qdrantPointId("spp_XYZ")).toThrow(/cannot be mapped to a Qdrant UUID/)
  expect(() => qdrantPointId(`spp_${"a".repeat(31)}`)).toThrow(/cannot be mapped to a Qdrant UUID/)
})

test("the payload never contains the chunk text", () => {
  const encoded = toQdrantPoint(samplePoint(), 1_786_000_000_000_000)
  expect(JSON.stringify(encoded)).not.toContain(SECRET)
  const payload = (encoded as { readonly payload: Record<string, unknown> }).payload
  expect(Object.values(payload)).not.toContain(SECRET)
  expect(payload["text"]).toBeUndefined()
})

test("the multiset of terms is still recoverable from the sparse vector", () => {
  const point = samplePoint({ sparseVector: sparseVectorFor("绝密 预算 绝密") })
  const encoded = toQdrantPoint(point, 1) as {
    readonly vector: { readonly lexical: { readonly indices: readonly number[]; readonly values: readonly number[] } }
  }
  const bag = new Map(encoded.vector.lexical.indices.map((id, index) => [id, encoded.vector.lexical.values[index]]))
  expect(bag.get(sparseTermId("绝密"))).toBe(2)
  expect(bag.get(sparseTermId("预算"))).toBe(1)
})

test("state fields round-trip, with entry_time as text and as microseconds", () => {
  // The text form feeds the reconciliation fingerprint (`stateFingerprint`); the microseconds are only for filtering.
  // Both are required.
  const point = samplePoint()
  const encoded = toQdrantPoint(point, 1_786_000_000_000_000)
  const payload = (encoded as { readonly payload: Record<string, unknown> }).payload
  expect(payload["entry_time"]).toBe("2026-08-12 03:04:05.123456+00")
  expect(payload["entry_time_us"]).toBe(1_786_000_000_000_000)

  expect(fromQdrantPayload(payload)).toEqual({
    pointId: point.pointId,
    tenant: point.tenant,
    entryId: point.entryId,
    sourceVersionId: point.sourceVersionId,
    projectionVersion: point.projectionVersion,
    chunkId: point.chunkId,
    sequence: point.sequence,
    textHash: point.textHash,
    vectorHash: point.vectorHash,
    modelId: point.modelId,
    chunkArtifactId: point.chunkArtifactId,
    embeddingArtifactId: point.embeddingArtifactId,
    filter: point.filter,
  })
})

test("both vector channels are written: dense as a list, sparse as indices and values", () => {
  const encoded = toQdrantPoint(samplePoint(), 1) as {
    readonly vector: { readonly dense: unknown; readonly lexical: unknown }
  }
  expect(encoded.vector.dense).toEqual([0.1, 0.2, 0.3])
  expect(encoded.vector.lexical).toEqual({ indices: [3, 9], values: [1, 2] })
})

test("an empty sparse vector is still written", () => {
  const encoded = toQdrantPoint(
    samplePoint({ sparseVector: { indices: [], values: [] } }),
    1,
  ) as { readonly vector: { readonly lexical: unknown } }
  expect(encoded.vector.lexical).toEqual({ indices: [], values: [] })
})

test("reading a payload with a missing field throws", () => {
  const payload = (toQdrantPoint(samplePoint(), 1) as { readonly payload: Record<string, unknown> }).payload
  const { model_id: _dropped, ...missing } = payload
  expect(() => fromQdrantPayload(missing)).toThrow()
  expect(() => fromQdrantPayload({ ...payload, seq: "3" })).toThrow()
  expect(() => fromQdrantPayload(null)).toThrow()
})

test("empty path ancestors and labels omit both keys, so App points stay byte-identical", () => {
  const payload = (toQdrantPoint(samplePoint(), 1) as { readonly payload: Record<string, unknown> }).payload
  expect(Object.keys(payload)).not.toContain("path_ancestors")
  expect(Object.keys(payload)).not.toContain("labels")
  expect(Object.keys(fromQdrantPayload(payload).filter)).not.toContain("pathAncestors")
  expect(Object.keys(fromQdrantPayload(payload).filter)).not.toContain("labels")
})

test("non-empty path ancestors and labels are written and round-trip", () => {
  const filter = { ...samplePoint().filter, pathAncestors: ["pnd_a", "pnd_b"], labels: ["status=draft"] }
  const payload = (toQdrantPoint(samplePoint({ filter }), 1) as { readonly payload: Record<string, unknown> }).payload
  expect(payload["path_ancestors"]).toEqual(["pnd_a", "pnd_b"])
  expect(payload["labels"]).toEqual(["status=draft"])
  expect(fromQdrantPayload(payload).filter).toEqual(filter)
  expect(STATE_PAYLOAD_FIELDS).toEqual(expect.arrayContaining(["path_ancestors", "labels"]))
})
