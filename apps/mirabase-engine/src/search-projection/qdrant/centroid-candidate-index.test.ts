import { afterEach, expect, test, vi } from "vitest"

import type { Queryable } from "@mirabase/database"
import type { CandidateFilter } from "../../recall/recall-scope.js"
import { createQdrantEntryCentroidIndex } from "./centroid-candidate-index.js"
import { createQdrantTransport, QdrantUnavailableError } from "./transport.js"

/**
 * Unit tests for the centroid read path with a stubbed `fetch` and a stubbed `Queryable`. They use the real
 * `createQdrantTransport`, because the error classification lives there.
 */

const NO_PG: Queryable = {
  query: () => Promise.reject(new Error("这条路径不该碰 PostgreSQL")),
  exec: () => Promise.reject(new Error("这条路径不该碰 PostgreSQL")),
}

const KNOWLEDGE: CandidateFilter = { tenant: "tenant_a", tiers: ["knowledge"] }

afterEach(() => {
  vi.unstubAllGlobals()
})

test("returns an empty result without a network request when limit is below 1", async () => {
  let called = false
  vi.stubGlobal("fetch", () => {
    called = true
    return Promise.resolve(new Response(JSON.stringify({ result: { points: [] } }), { status: 200 }))
  })
  const index = createQdrantEntryCentroidIndex({
    transport: createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined }),
    collection: "mirabase_projection_centroid",
    db: NO_PG,
  })
  await expect(index.searchCentroids({ modelId: "hash:v1", vector: [0.1], filter: KNOWLEDGE, limit: 0 })).resolves
    .toEqual([])
  expect(called).toBe(false)
})

test("a refused connection raises QdrantUnavailableError", async () => {
  vi.stubGlobal("fetch", () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" }) })
  })
  const index = createQdrantEntryCentroidIndex({
    transport: createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined }),
    collection: "mirabase_projection_centroid",
    db: NO_PG,
  })
  const failure = await index
    .searchCentroids({ modelId: "hash:v1", vector: [0.1], filter: KNOWLEDGE, limit: 10 })
    .catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(QdrantUnavailableError)
})

test("a timeout raises QdrantUnavailableError without a retry", async () => {
  let attempts = 0
  vi.stubGlobal("fetch", () => {
    attempts += 1
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  })
  const index = createQdrantEntryCentroidIndex({
    transport: createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined }),
    collection: "mirabase_projection_centroid",
    db: NO_PG,
  })
  await expect(index.searchCentroids({ modelId: "hash:v1", vector: [0.1], filter: KNOWLEDGE, limit: 10 }))
    .rejects.toBeInstanceOf(QdrantUnavailableError)
  expect(attempts).toBe(1)
})

test("the query filter always has the tenant and model_id must conditions", async () => {
  let capturedBody: unknown
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    capturedBody = JSON.parse(init.body as string)
    return Promise.resolve(new Response(JSON.stringify({ result: { points: [] } }), { status: 200 }))
  })
  const index = createQdrantEntryCentroidIndex({
    transport: createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined }),
    collection: "mirabase_projection_centroid",
    db: NO_PG,
  })
  await index.searchCentroids({ modelId: "hash:v1", vector: [0.1, 0.2], filter: KNOWLEDGE, limit: 5 })
  const body = capturedBody as { readonly filter: { readonly must: readonly unknown[] } }
  expect(body.filter.must).toContainEqual({ key: "tenant", match: { value: "tenant_a" } })
  expect(body.filter.must).toContainEqual({ key: "model_id", match: { value: "hash:v1" } })
  expect(body.filter.must).toContainEqual({ key: "tier", match: { any: ["knowledge"] } })
})
