import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeAll, beforeEach, expect, test } from "vitest"

import { EMBED_DIM } from "../../db/db.js"
import { createEngine, type Engine } from "../../engine.js"
import { FakeSearchIndex } from "../../testing/fake-search-index.js"
import { dropTestCollection, requireTestQdrant, TEST_QDRANT_URL, testCollectionName } from "../../testing/qdrant-test-config.js"
import { ensureQdrantCollection } from "./collection.js"
import { QdrantProjectionStore } from "./projection-store.js"
import { prepareQdrantCollections, prepareQdrantCollectionsAtStartup, VectorIndexMisconfiguredError } from "./startup.js"
import { createQdrantTransport, qdrantCall, type QdrantTransport } from "./transport.js"

// Against a real Qdrant. On a fresh deployment the collections are created at startup (`prepareQdrantCollections`),
// because the read path fails on the 404 of a missing collection.

let transport: QdrantTransport
let collection: string
let centroidCollection: string
let engine: Engine
let root: string

beforeAll(async () => {
  transport = await requireTestQdrant()
})

beforeEach(async () => {
  collection = testCollectionName("startup")
  centroidCollection = testCollectionName("startup-centroid")
  root = mkdtempSync(join(tmpdir(), "mirabase-qdrant-startup-"))
  engine = await createEngine({
    l0Dir: join(root, "l0"),
    env: {
      MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none", MIRABASE_SEARCH_PROJECTION_STORE: "qdrant",
      MIRABASE_QDRANT_URL: TEST_QDRANT_URL, MIRABASE_QDRANT_COLLECTION: collection, MIRABASE_QDRANT_CENTROID_COLLECTION: centroidCollection,
    },
  })
})

afterEach(async () => {
  await dropTestCollection(transport, collection)
  await dropTestCollection(transport, centroidCollection)
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
})

const unitAxis = (): number[] => {
  const values = new Array<number>(EMBED_DIM).fill(0)
  values[0] = 1
  return values
}

async function exists(name: string): Promise<boolean> {
  return (await qdrantCall(transport, { method: "GET", path: `/collections/${encodeURIComponent(name)}` }, [404])).status === 200
}

test("fresh deployment: search hits 404 before startup and reads empty results after startup creates both collections, repeatably", async () => {
  const query = { modelId: "hash:v1", vector: unitAxis(), filter: { tenant: engine.tenant, tiers: ["knowledge" as const] }, limit: 5 }
  await expect(engine.candidateIndex?.searchDense(query)).rejects.toThrow(/404/)
  expect(await exists(collection)).toBe(false)

  expect(await prepareQdrantCollections(engine)).toBe(2)
  expect(await exists(collection)).toBe(true)
  expect(await exists(centroidCollection)).toBe(true)
  expect(await engine.candidateIndex?.searchDense(query)).toEqual([])
  expect(await engine.entryCentroidCandidateIndex?.searchCentroids(query)).toEqual([])

  expect(await prepareQdrantCollections(engine)).toBe(2)
  expect(await engine.candidateIndex?.searchDense(query)).toEqual([])
})

test("does nothing when the Qdrant backend is not selected (fake, pg, off)", async () => {
  expect(await prepareQdrantCollections({ searchIndex: new FakeSearchIndex() })).toBe(0)
  expect(await prepareQdrantCollections({})).toBe(0)
})

test("a wrong dimension or distance fails developer API startup with the collection named, and only warns with the developer API off", async () => {
  const developer = { searchIndex: engine.searchIndex, entryCentroidIndex: engine.entryCentroidIndex, env: { MIRABASE_DEVELOPER_API: "on" } }
  await qdrantCall(transport, { method: "PUT", path: `/collections/${collection}`, body: { vectors: { dense: { size: 8, distance: "Cosine" } } } })
  const failure = prepareQdrantCollectionsAtStartup(developer)
  await expect(failure).rejects.toBeInstanceOf(VectorIndexMisconfiguredError)
  await expect(failure).rejects.toThrow(new RegExp(`${collection}.*has 8 dimensions.*${String(EMBED_DIM)}`, "u"))
  await expect(prepareQdrantCollectionsAtStartup(engine)).resolves.toBeUndefined()
  await dropTestCollection(transport, collection)
  await qdrantCall(transport, { method: "PUT", path: `/collections/${collection}`, body: { vectors: { dense: { size: EMBED_DIM, distance: "Dot" } } } })
  await expect(prepareQdrantCollectionsAtStartup(developer)).rejects.toThrow(/uses distance Dot/u)
  await expect(prepareQdrantCollectionsAtStartup(engine)).resolves.toBeUndefined()
})

test("an unreachable Qdrant only logs a warning and startup continues", async () => {
  const unreachable = createQdrantTransport({ baseUrl: "http://127.0.0.1:1", apiKey: undefined })
  const store = Object.create(QdrantProjectionStore.prototype) as QdrantProjectionStore & { ensureCollection: () => Promise<void> }
  store.ensureCollection = () => ensureQdrantCollection(unreachable, "unreachable")
  await expect(prepareQdrantCollectionsAtStartup({ searchIndex: store, env: { MIRABASE_DEVELOPER_API: "on" } })).resolves.toBeUndefined()
})
