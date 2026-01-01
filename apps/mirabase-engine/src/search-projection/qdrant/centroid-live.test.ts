import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeAll, beforeEach, expect, test } from "vitest"

import type { Queryable } from "@mirabase/database"
import type { Engine } from "../../engine.js"
import { createEngine, withEngineTenant } from "../../engine.js"
import { EMBED_DIM } from "../../db/db.js"
import type { CandidateFilter } from "../../recall/recall-scope.js"
import { dropTestCollection, requireTestQdrant, testCollectionName } from "../../testing/qdrant-test-config.js"
import type { EntryCentroidPoint } from "./centroid-point.js"
import { createQdrantEntryCentroidIndex } from "./centroid-candidate-index.js"
import { createQdrantEntryCentroidStore } from "./centroid-store.js"
import { ensureQdrantCollection } from "./collection.js"
import type { QdrantTransport } from "./transport.js"
import { qdrantCall } from "./transport.js"

/**
 * The entry centroid collection against a real Qdrant. The adapters are constructed directly, without the full
 * `createEngine` wiring.
 */

let transport: QdrantTransport
let collection: string
let engine: Engine
let root: string

beforeAll(async () => {
  transport = await requireTestQdrant()
})

beforeEach(async () => {
  collection = testCollectionName("task14_centroid")
  root = mkdtempSync(join(tmpdir(), "mirabase-qdrant-centroid-"))
  engine = await createEngine({ l0Dir: join(root, "l0"), env: { MIRABASE_EMBEDDING: "hash" } })
})

afterEach(async () => {
  await dropTestCollection(transport, collection)
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
})

function storeFor(tenant: string): ReturnType<typeof createQdrantEntryCentroidStore> {
  return createQdrantEntryCentroidStore({ transport, collection, db: withEngineTenant(engine, tenant).db })
}

function indexFor(db: Queryable): ReturnType<typeof createQdrantEntryCentroidIndex> {
  return createQdrantEntryCentroidIndex({ transport, collection, db })
}

const NO_PG: Queryable = {
  query: () => Promise.reject(new Error("这条路径不该碰 PostgreSQL")),
  exec: () => Promise.reject(new Error("这条路径不该碰 PostgreSQL")),
}

function knowledgeScope(tenant: string, overrides: Partial<CandidateFilter> = {}): CandidateFilter {
  return { tenant, tiers: ["knowledge"], ...overrides }
}

function unitVector(axis: number): number[] {
  const vector = new Array<number>(EMBED_DIM).fill(0)
  vector[axis % EMBED_DIM] = 1
  return vector
}

function centroidPoint(input: {
  readonly tenant: string
  readonly entryId: string
  readonly projectionVersion: number
  readonly axis: number
  readonly sourceVersionId?: string
  readonly modelId?: string
  readonly filter?: Partial<EntryCentroidPoint["filter"]>
}): EntryCentroidPoint {
  return {
    tenant: input.tenant,
    entryId: input.entryId,
    sourceVersionId: input.sourceVersionId ?? `ver_${input.entryId}`,
    projectionVersion: input.projectionVersion,
    vector: unitVector(input.axis),
    vectorHash: "b".repeat(64),
    modelId: input.modelId ?? "hash:v1",
    embeddingArtifactId: `art_embedding_${input.entryId}`,
    filter: {
      tier: "knowledge",
      collectionId: null,
      sourceType: "markdown",
      language: "zh",
      tagCollection: null,
      topics: [],
      entryTime: "2026-08-12 03:04:05.123456+00",
      ...input.filter,
    },
  }
}

test("an upsert is readable through listPoints and searchCentroids, and the payload indexes exist", async () => {
  const store = storeFor(engine.tenant)
  const applied = await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_roundtrip",
    projectionVersion: 1,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_roundtrip", projectionVersion: 1, axis: 0 }),
  })
  expect(applied).toEqual({ kind: "applied", currentProjectionVersion: 1 })

  const points = await store.listPoints(engine.tenant)
  expect(points).toHaveLength(1)
  expect(points[0]?.entryId).toBe("ent_roundtrip")
  expect(points[0]?.sourceVersionId).toBe("ver_ent_roundtrip")
  expect(points[0]?.projectionVersion).toBe(1)

  const candidates = await indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: knowledgeScope(engine.tenant),
    limit: 10,
  })
  expect(candidates).toEqual([
    { entryId: "ent_roundtrip", sourceVersionId: "ver_ent_roundtrip", score: expect.closeTo(1, 5) },
  ])

  const byWrongTier = await indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: { tenant: engine.tenant, tiers: ["memory"] },
    limit: 10,
  })
  expect(byWrongTier).toEqual([])
})

test("a new version overwrites the same point, so a centroid has zero or one point", async () => {
  const store = storeFor(engine.tenant)
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_overwrite",
    projectionVersion: 1,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_overwrite",
      projectionVersion: 1,
      axis: 0,
      sourceVersionId: "ver_1",
    }),
  })
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_overwrite",
    projectionVersion: 2,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_overwrite",
      projectionVersion: 2,
      axis: 1,
      sourceVersionId: "ver_2",
    }),
  })
  const points = await store.listPoints(engine.tenant)
  expect(points).toHaveLength(1)
  expect(points[0]?.sourceVersionId).toBe("ver_2")
  expect(points[0]?.projectionVersion).toBe(2)
})

test("a delete removes the only point", async () => {
  const store = storeFor(engine.tenant)
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_delete",
    projectionVersion: 1,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_delete", projectionVersion: 1, axis: 0 }),
  })
  expect(await store.apply({
    kind: "delete",
    tenant: engine.tenant,
    entryId: "ent_delete",
    projectionVersion: 2,
  })).toEqual({ kind: "applied", currentProjectionVersion: 2 })
  expect(await store.listPoints(engine.tenant)).toHaveLength(0)
})

test("the fence rejects a lower version, reports the current watermark and leaves the content unchanged", async () => {
  const store = storeFor(engine.tenant)
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_fence",
    projectionVersion: 5,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_fence",
      projectionVersion: 5,
      axis: 0,
      sourceVersionId: "ver_fence",
    }),
  })

  const stale = await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_fence",
    projectionVersion: 3,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_fence",
      projectionVersion: 3,
      axis: 1,
      sourceVersionId: "ver_fence_old",
    }),
  })
  expect(stale).toEqual({ kind: "stale", currentProjectionVersion: 5 })

  const points = await store.listPoints(engine.tenant)
  expect(points).toHaveLength(1)
  expect(points[0]?.sourceVersionId).toBe("ver_fence")
  expect(points[0]?.projectionVersion).toBe(5)
})

test("the fence replays the same version without reporting stale", async () => {
  const store = storeFor(engine.tenant)
  const point = centroidPoint({ tenant: engine.tenant, entryId: "ent_replay", projectionVersion: 2, axis: 0 })
  await store.apply({ kind: "upsert", tenant: engine.tenant, entryId: "ent_replay", projectionVersion: 2, point })
  const replay = await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_replay",
    projectionVersion: 2,
    point,
  })
  expect(replay).toEqual({ kind: "applied", currentProjectionVersion: 2 })
})

test("the fence keeps the watermark after a delete, so a late upsert cannot revive content", async () => {
  const store = storeFor(engine.tenant)
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_deleted",
    projectionVersion: 4,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_deleted", projectionVersion: 4, axis: 0 }),
  })
  expect(await store.apply({
    kind: "delete",
    tenant: engine.tenant,
    entryId: "ent_deleted",
    projectionVersion: 6,
  })).toEqual({ kind: "applied", currentProjectionVersion: 6 })

  const late = await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_deleted",
    projectionVersion: 4,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_deleted", projectionVersion: 4, axis: 0 }),
  })
  expect(late).toEqual({ kind: "stale", currentProjectionVersion: 6 })
  expect(await store.listPoints(engine.tenant)).toHaveLength(0)
})

test("a forged filter cannot return another tenant's centroid", async () => {
  const other = "tenant_centroid_other"
  await storeFor(engine.tenant).apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_mine",
    projectionVersion: 1,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_mine", projectionVersion: 1, axis: 0 }),
  })
  await storeFor(other).apply({
    kind: "upsert",
    tenant: other,
    entryId: "ent_theirs",
    projectionVersion: 1,
    point: centroidPoint({ tenant: other, entryId: "ent_theirs", projectionVersion: 1, axis: 0 }),
  })

  const mine = await indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: knowledgeScope(engine.tenant),
    limit: 10,
  })
  expect(mine.map((c) => c.entryId)).toEqual(["ent_mine"])

  // Every `CandidateFilter` dimension is widened to match everything. The tenant is not a dimension that can be
  // widened: `buildQdrantFilter` always writes the caller's value.
  const broadened = await indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: {
      tenant: engine.tenant,
      tiers: ["knowledge", "memory"],
      libraries: { ids: [], includeUncollected: true },
    },
    limit: 100,
  })
  expect(broadened.map((c) => c.entryId)).toEqual(["ent_mine"])
  expect(broadened.map((c) => c.entryId)).not.toContain("ent_theirs")

  const theirs = await indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: knowledgeScope(other),
    limit: 10,
  })
  expect(theirs.map((c) => c.entryId)).toEqual(["ent_theirs"])
})

test("candidates carry identity and ranking only, and points of another model are excluded", async () => {
  await storeFor(engine.tenant).apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_model_a",
    projectionVersion: 1,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_model_a",
      projectionVersion: 1,
      axis: 0,
      modelId: "hash:v1",
    }),
  })
  await storeFor(engine.tenant).apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_model_b",
    projectionVersion: 1,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_model_b",
      projectionVersion: 1,
      axis: 0,
      modelId: "dashscope:v4",
    }),
  })

  const candidates = await indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: knowledgeScope(engine.tenant),
    limit: 10,
  })
  expect(candidates.map((c) => c.entryId)).toEqual(["ent_model_a"])
})

test("candidate search throws when the collection is missing instead of returning an empty array", async () => {
  await expect(indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: knowledgeScope(engine.tenant),
    limit: 10,
  })).rejects.toThrow(/doesn't exist/)
})

test("a limit below 1 returns an empty result without sending a request to Qdrant", async () => {
  await expect(indexFor(NO_PG).searchCentroids({
    modelId: "hash:v1",
    vector: unitVector(0),
    filter: knowledgeScope(engine.tenant),
    limit: 0,
  })).resolves.toEqual([])
})

test("creating the centroid collection is idempotent and reports a dimension or distance mismatch immediately", async () => {
  await ensureQdrantCollection(transport, collection, { sparse: false })
  await ensureQdrantCollection(transport, collection, { sparse: false })

  const foreign = testCollectionName("task14_centroid_foreign")
  await qdrantCall(transport, {
    method: "PUT",
    path: `/collections/${foreign}`,
    body: { vectors: { dense: { size: 8, distance: "Cosine" } } },
  })
  try {
    await expect(ensureQdrantCollection(transport, foreign, { sparse: false })).rejects.toThrow(/has 8 dimensions/)
  } finally {
    await dropTestCollection(transport, foreign)
  }

  const wrongDistance = testCollectionName("task14_centroid_distance")
  await qdrantCall(transport, {
    method: "PUT",
    path: `/collections/${wrongDistance}`,
    body: { vectors: { dense: { size: EMBED_DIM, distance: "Dot" } } },
  })
  try {
    await expect(ensureQdrantCollection(transport, wrongDistance, { sparse: false })).rejects.toThrow(/the port contract requires Cosine/)
  } finally {
    await dropTestCollection(transport, wrongDistance)
  }
})

test("the centroid collection has no sparse channel", async () => {
  await ensureQdrantCollection(transport, collection, { sparse: false })
  const info = await qdrantCall(transport, { method: "GET", path: `/collections/${collection}` })
  const body = info.body as { readonly result: { readonly config: { readonly params: Record<string, unknown> } } }
  expect(body.result.config.params["sparse_vectors"]).toBeUndefined()
})

test("apply recreates the collection after it is dropped", async () => {
  const store = storeFor(engine.tenant)
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_rebuild",
    projectionVersion: 1,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_rebuild", projectionVersion: 1, axis: 0 }),
  })
  await dropTestCollection(transport, collection)

  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_rebuild",
    projectionVersion: 2,
    point: centroidPoint({
      tenant: engine.tenant,
      entryId: "ent_rebuild",
      projectionVersion: 2,
      axis: 0,
      sourceVersionId: "ver_rebuilt",
    }),
  })
  const points = await store.listPoints(engine.tenant)
  expect(points.map((p) => p.sourceVersionId)).toEqual(["ver_rebuilt"])
})

test("listPoints returns an empty list when the collection is missing", async () => {
  expect(await storeFor(engine.tenant).listPoints(engine.tenant)).toEqual([])
})

test("a delete against a missing collection recreates it and replays", async () => {
  const store = storeFor(engine.tenant)
  // The store has cached that the collection exists; it is then dropped externally. The delete hits a 404 and must
  // recreate and replay, not treat the delete as already done.
  await store.apply({
    kind: "upsert",
    tenant: engine.tenant,
    entryId: "ent_seed",
    projectionVersion: 1,
    point: centroidPoint({ tenant: engine.tenant, entryId: "ent_seed", projectionVersion: 1, axis: 0 }),
  })
  await dropTestCollection(transport, collection)

  await expect(store.apply({
    kind: "delete",
    tenant: engine.tenant,
    entryId: "ent_never_existed",
    projectionVersion: 1,
  })).resolves.toEqual({ kind: "applied", currentProjectionVersion: 1 })

  // Probe the collection directly: `listPoints` also returns empty when the collection is missing.
  const exists = await transport.send({ method: "GET", path: `/collections/${collection}` })
  expect(exists.status).toBe(200)
  expect(await store.listPoints(engine.tenant)).toHaveLength(0)
})
