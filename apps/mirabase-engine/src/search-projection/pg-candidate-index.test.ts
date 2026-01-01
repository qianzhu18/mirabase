import { runInTenantScope } from "@mirabase/database"
import { afterAll, beforeAll, expect, test } from "vitest"

import { createMemoryObjectStore } from "../object-store/index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { fileClient, FILE_ENV, type FileClient } from "../developer-api/file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { processUntilIdle } from "../ingest.js"
import {
  createPgCandidateIndex,
  PgCandidateIndex,
  PgDenseScopeTooLargeError,
  PgEntryCentroidCandidateIndex,
  pgDenseSearchEnabled,
  resolvePgDenseMaxPoints,
} from "./pg-candidate-index.js"

// In-database dense search, the read port of the deployment that runs PostgreSQL and nothing else. The fixture wires
// it the way the starter Compose file does: the `pg` projection store plus `MIRABASE_PG_DENSE_SEARCH=on`, no vector
// index. Embeddings are the offline `hash` mode, so similar wording gives similar vectors without a model.
//
// The engine's ports hold a database handle bound to the engine's own tenant; a request runs them inside its tenant's
// scope, and row-level security then shows that tenant's rows. Direct calls below do the same through `scoped`.

const ENV = {
  ...FILE_ENV,
  MIRABASE_EMBEDDING: "hash",
  MIRABASE_RERANK: "none",
  MIRABASE_SEARCH_PROJECTION_STORE: "pg",
  MIRABASE_PG_DENSE_SEARCH: "on",
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY: "off",
}

let fixture: ApiKeyFixture
let files: FileClient
let token: string

beforeAll(async () => {
  fixture = await createApiKeyFixture({ objectStore: createMemoryObjectStore(), engineEnv: ENV })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  token = (await fixture.seedKey({ principalId: "principal-alice" })).token
  files = fileClient(fixture.appWithEnv(ENV), () => token)
  await files.write("/notes/launch.md", "# Launch plan\nWe ship the Quokkaline release on Friday. Tina owns the launch checklist.\n")
  await files.write("/notes/travel.md", "# Travel policy\nHotels up to 180 euros a night are approved automatically.\n")
  await files.write("/notes/garden.md", "# Garden\nTomatoes need watering twice a week in summer.\n")
  await processUntilIdle(fixture.engine)
}, 120_000)

afterAll(async () => { await fixture.close() })

function scoped<T>(run: () => Promise<T>): Promise<T> {
  return runInTenantScope(TREE_TENANT, run)
}

async function queryVector(text: string): Promise<readonly number[]> {
  const [vector] = await fixture.engine.embedder.embed([text], "query")
  if (vector === undefined) throw new Error("no query vector")
  return vector
}

function filter(extra: Record<string, unknown> = {}) {
  return { tenant: TREE_TENANT, tiers: ["knowledge"], ...extra }
}

async function entryId(path: string): Promise<string> {
  const result = await fixture.admin.query<{ readonly entry_id: string }>(
    "SELECT entry_id FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND name = $3", [TREE_TENANT, TREE_SPACE, path.split("/").at(-1)],
  )
  const id = result.rows[0]?.entry_id
  if (id === undefined) throw new Error(`no entry at ${path}`)
  return id
}

test("the switch is explicit: on or off, and a typo stops startup", () => {
  expect(pgDenseSearchEnabled({})).toBe(false)
  expect(pgDenseSearchEnabled({ MIRABASE_PG_DENSE_SEARCH: "off" })).toBe(false)
  expect(pgDenseSearchEnabled({ MIRABASE_PG_DENSE_SEARCH: "on" })).toBe(true)
  expect(() => pgDenseSearchEnabled({ MIRABASE_PG_DENSE_SEARCH: "true" })).toThrow(/expected on or off/)
  expect(resolvePgDenseMaxPoints({})).toBe(50_000)
  expect(() => resolvePgDenseMaxPoints({ MIRABASE_PG_DENSE_MAX_POINTS: "12" })).toThrow(/from 100 to 1000000/)
})

test("with the pg store and the switch on, both read ports are wired to the database", () => {
  expect(fixture.engine.candidateIndex).toBeInstanceOf(PgCandidateIndex)
  expect(fixture.engine.entryCentroidCandidateIndex).toBeInstanceOf(PgEntryCentroidCandidateIndex)
})

test("chunk candidates are the exact cosine ranking over the points in scope", async () => {
  const index = fixture.engine.candidateIndex
  if (index === undefined) throw new Error("not wired")
  const vector = await queryVector("who owns the launch checklist")
  const hits = await scoped(() => index.searchDense({ modelId: fixture.engine.embedder.model, vector, filter: filter(), limit: 10 }))
  expect(hits.length).toBeGreaterThanOrEqual(3)
  expect(hits[0]?.entryId).toBe(await entryId("/notes/launch.md"))
  // Recompute every score from the stored vectors: the port must return exactly that order.
  const stored = await fixture.admin.query<{ readonly chunk_id: string; readonly vector: string }>(
    "SELECT chunk_id, vector FROM search_projection_points WHERE tenant = $1", [TREE_TENANT],
  )
  const norm = (values: readonly number[]) => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0))
  const expected = stored.rows.map((row) => {
    const point = JSON.parse(row.vector) as number[]
    const dot = point.reduce((sum, value, at) => sum + value * (vector[at] ?? 0), 0)
    return { chunkId: row.chunk_id, score: dot / (norm(point) * norm(vector)) }
  // Ties (often 0 with the sparse offline vectors) break on the chunk id, as in the port.
  }).sort((left, right) => right.score - left.score || (left.chunkId < right.chunkId ? -1 : left.chunkId > right.chunkId ? 1 : 0))
  expect(hits.map((hit) => hit.chunkId)).toEqual(expected.slice(0, hits.length).map((hit) => hit.chunkId))
  for (const [at, hit] of hits.entries()) expect(hit.score).toBeCloseTo(expected[at]?.score ?? Number.NaN, 4)
  expect((await scoped(() => index.searchDense({ modelId: fixture.engine.embedder.model, vector, filter: filter(), limit: 1 }))).length).toBe(1)
  expect(await scoped(() => index.searchDense({ modelId: fixture.engine.embedder.model, vector, filter: filter(), limit: 0 }))).toEqual([])
})

test("the scope is the caller's filter: tenant, entry set, model", async () => {
  const index = fixture.engine.candidateIndex
  if (index === undefined) throw new Error("not wired")
  const vector = await queryVector("hotel policy")
  const modelId = fixture.engine.embedder.model
  const travel = await entryId("/notes/travel.md")
  const onlyTravel = await scoped(() => index.searchDense({ modelId, vector, filter: filter({ entryIds: [travel] }), limit: 10 }))
  expect(new Set(onlyTravel.map((hit) => hit.entryId))).toEqual(new Set([travel]))
  expect(await scoped(() => index.searchDense({ modelId, vector, filter: filter({ entryIds: [] }), limit: 10 }))).toEqual([])
  expect(await scoped(() => index.searchDense({ modelId, vector, filter: { tenant: "tenant-other", tiers: ["knowledge"] }, limit: 10 }))).toEqual([])
  expect(await scoped(() => index.searchDense({ modelId: "another-model", vector, filter: filter(), limit: 10 }))).toEqual([])
})

test("an edit replaces the candidates of the old version, and a deleted file leaves the scope", async () => {
  const index = fixture.engine.candidateIndex
  if (!(index instanceof PgCandidateIndex)) throw new Error("not wired")
  const modelId = fixture.engine.embedder.model
  const garden = await entryId("/notes/garden.md")
  const before = await scoped(async () => index.searchDense({ modelId, vector: await queryVector("watering tomatoes"), filter: filter({ entryIds: [garden] }), limit: 10 }))
  await files.write("/notes/garden.md", "# Garden\nThe greenhouse heater runs on a timer from November.\n")
  await processUntilIdle(fixture.engine)
  const after = await scoped(async () => index.searchDense({ modelId, vector: await queryVector("greenhouse heater timer"), filter: filter({ entryIds: [garden] }), limit: 10 }))
  expect(after.length).toBeGreaterThan(0)
  expect(after.map((hit) => hit.chunkId)).not.toEqual(before.map((hit) => hit.chunkId))
  const current = await fixture.admin.query<{ readonly id: string }>(
    "SELECT c.id FROM chunks c JOIN entries en ON en.id = c.entry_id AND en.current_version_id = c.version_id WHERE en.id = $1", [garden],
  )
  expect(new Set(after.map((hit) => hit.chunkId))).toEqual(new Set(current.rows.map((row) => row.id)))

  const response = await fixture.appWithEnv(ENV).request(`/v2/spaces/${TREE_SPACE}/files?path=/notes/garden.md`, { method: "DELETE", headers: keyHeaders(token) })
  expect(response.status).toBeLessThan(300)
  expect(await scoped(async () => index.searchDense({ modelId, vector: await queryVector("greenhouse heater timer"), filter: filter({ entryIds: [garden] }), limit: 10 }))).toEqual([])
})

test("parsed vectors are cached and bounded; a scope beyond the bound fails loudly instead of ranking a part", async () => {
  const modelId = fixture.engine.embedder.model
  const vector = await queryVector("launch")
  const statements: string[] = []
  const counting = {
    query: ((sql: string, params?: readonly unknown[]) => {
      statements.push(sql)
      return fixture.admin.query(sql, params as unknown[])
    }) as typeof fixture.admin.query,
    exec: (sql: string) => fixture.admin.exec(sql),
  }
  const index = createPgCandidateIndex({ db: counting, maxPoints: 100 })
  const first = await scoped(() => index.searchDense({ modelId, vector, filter: filter(), limit: 10 }))
  expect(index.cachedVectorCount()).toBe(first.length)
  const fetches = statements.filter((sql) => sql.includes("point_id = ANY")).length
  expect(fetches).toBeGreaterThan(0)
  const second = await scoped(() => index.searchDense({ modelId, vector, filter: filter(), limit: 10 }))
  expect(second).toEqual(first)
  expect(statements.filter((sql) => sql.includes("point_id = ANY")).length).toBe(fetches)

  const tiny = createPgCandidateIndex({ db: fixture.admin, maxPoints: 1 })
  await expect(tiny.searchDense({ modelId, vector, filter: filter(), limit: 10 })).rejects.toBeInstanceOf(PgDenseScopeTooLargeError)
})

test("entry-level candidates rank whole documents from doc_embeddings", async () => {
  const index = fixture.engine.entryCentroidCandidateIndex
  if (index === undefined) throw new Error("not wired")
  const hits = await scoped(async () => index.searchCentroids({
    modelId: fixture.engine.embedder.model, vector: await queryVector("Quokkaline release launch checklist Tina"), filter: filter(), limit: 5,
  }))
  const launch = await entryId("/notes/launch.md")
  expect(hits[0]?.entryId).toBe(launch)
  const current = await fixture.admin.query<{ readonly current_version_id: string }>("SELECT current_version_id FROM entries WHERE id = $1", [launch])
  expect(hits[0]?.sourceVersionId).toBe(current.rows[0]?.current_version_id)
  expect(hits.every((hit, at) => at === 0 || (hits[at - 1]?.score ?? 0) >= hit.score)).toBe(true)
})

test("search over the API is not degraded: dense and document branches both answer", async () => {
  const response = await fixture.appWithEnv(ENV).request("/v2/retrieval/search", {
    method: "POST", headers: keyHeaders(token), body: JSON.stringify({ query: "who owns the launch checklist", explain: true }),
  })
  expect(response.status).toBe(200)
  const body = await response.json() as { readonly data: readonly { readonly path?: string }[]; readonly degraded?: boolean; readonly partial?: boolean }
  expect(body.data[0]?.path).toBe("/notes/launch.md")
  expect(body.degraded ?? false).toBe(false)
})
