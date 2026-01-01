import { expect, test } from "vitest"

import { captureLogs } from "../../observability/logger.js"
import { QdrantCollectionShapeError } from "./collection.js"
import { QdrantProjectionStore } from "./projection-store.js"
import { prepareQdrantCollectionsAtStartup, VectorIndexMisconfiguredError } from "./startup.js"
import { QdrantRequestError } from "./transport.js"

// Stubs that throw pin each error class on both lines; shape errors against a real Qdrant are in
// `startup-live.test.ts`.

function storeFailingWith(error: Error): QdrantProjectionStore {
  const store = Object.create(QdrantProjectionStore.prototype) as QdrantProjectionStore & { ensureCollection: () => Promise<void> }
  store.ensureCollection = () => Promise.reject(error)
  return store
}

const shape = new QdrantCollectionShapeError("集合 chunks 的维度是 8，引擎要 1024")
const forbidden = new QdrantRequestError({ method: "PUT", path: "/collections/chunks/index" }, { status: 403, body: { status: { error: "forbidden" } } })
const badRequest = new QdrantRequestError({ method: "PUT", path: "/collections/chunks/index" }, { status: 400, body: { status: { error: "bad index" } } })
const unavailable = new QdrantRequestError({ method: "GET", path: "/collections/chunks" }, { status: 503, body: {} })

test("developer API: configuration errors (shape, 403, 400) fail startup and transient errors (503) only warn", async () => {
  const env = { MIRABASE_DEVELOPER_API: "on" }
  for (const error of [shape, forbidden, badRequest]) {
    await expect(prepareQdrantCollectionsAtStartup({ searchIndex: storeFailingWith(error), env })).rejects.toBeInstanceOf(VectorIndexMisconfiguredError)
  }
  await expect(prepareQdrantCollectionsAtStartup({ searchIndex: storeFailingWith(unavailable), env })).resolves.toBeUndefined()
})

test("developer API off: any error logs one collections_unprepared warning and startup continues", async () => {
  for (const env of [{}, { MIRABASE_DEVELOPER_API: "off" }]) {
    for (const error of [shape, forbidden, badRequest, unavailable]) {
      const logs = captureLogs()
      try {
        await expect(prepareQdrantCollectionsAtStartup({ searchIndex: storeFailingWith(error), env })).resolves.toBeUndefined()
      } finally {
        logs.restore()
      }
      expect(logs.lines().map((line) => [line["level"], line["event"]])).toEqual([["warn", "search_projection.collections_unprepared"]])
    }
  }
})
