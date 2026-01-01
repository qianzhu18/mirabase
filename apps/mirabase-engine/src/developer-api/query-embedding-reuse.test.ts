import { resolveRecallPolicy } from "@mirabase/retrieval-policy"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { REFERENCE_REQUESTS } from "../recall/applicable-memory.js"
import { clearReferenceCentersForTests } from "../recall/applicable-memory-read.js"
import { collectCloudCandidates } from "../recall/retrieval-candidates.js"
import { processUntilIdle } from "../ingest.js"
import { clearQueryEmbeddingCache } from "../recall/query-embedding-cache.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Query embedding reuse (`embedQueryShared` in `recall/query-embedding-cache.ts`): developer API retrieval embeds the
// same query once. Callers without the option (`/v1`, the App) embed on every call. The context route also embeds the
// reference requests of the task-memory block, once per process and model (`referenceCenterFor`); that call is counted
// apart from the queries.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let queries: string[]
let centerEmbeddings: number
const references: ReadonlySet<string> = new Set(REFERENCE_REQUESTS)

beforeEach(async () => {
  clearQueryEmbeddingCache()
  clearReferenceCentersForTests()
  queries = []
  centerEmbeddings = 0
  const hash = createHashEmbedder()
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      embedder: {
        model: hash.model,
        embed(texts, kind, signal) {
          if (kind === "query" && texts.length === references.size && texts.every((text) => references.has(text))) centerEmbeddings += 1
          else if (kind === "query") queries.push(...texts)
          return hash.embed(texts, kind, signal)
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
  await fileClient(app, () => admin.token).write("/notes/plan.md", "蓝莓协议定在周五发布，负责人是小林。\n")
  await processUntilIdle(fixture.engine)
  queries = []
}, 120_000)

afterEach(async () => {
  clearQueryEmbeddingCache()
  await fixture.close()
})

async function post(route: string, body: unknown, token = admin.token): Promise<void> {
  const response = await app.request(route, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) })
  expect(response.status, await response.clone().text()).toBe(200)
}

test("/v2: search, context, then search with the same query embeds once; a new query embeds again", async () => {
  await post("/v2/retrieval/search", { query: "蓝莓协议什么时候发布" })
  await post("/v2/retrieval/context", { task: "蓝莓协议什么时候发布" })
  await post("/v2/retrieval/search", { query: "蓝莓协议什么时候发布" })
  expect(queries).toEqual(["蓝莓协议什么时候发布"])
  await post("/v2/retrieval/search", { query: "负责人是谁" })
  expect(queries).toEqual(["蓝莓协议什么时候发布", "负责人是谁"])
  expect(centerEmbeddings).toBe(1)
})

test("callers without the option embed every time (`/v1` is unchanged) and do not read the developer API cache", async () => {
  const collect = (shared: boolean) => collectCloudCandidates({
    engine: fixture.engine, traceId: "trc_embed", query: "蓝莓协议什么时候发布",
    policy: resolveRecallPolicy({ profile: "knowledge" }, {}),
    filter: { tenant: "tenant-acme", tiers: ["knowledge"], libraries: { ids: [TREE_SPACE], includeUncollected: false } },
    ...(shared ? { sharedQueryEmbedding: { partition: "tenant-acme" } } : {}),
  })
  await collect(true)
  await collect(true)
  expect(queries).toHaveLength(1)
  await collect(false)
  await collect(false)
  expect(queries).toHaveLength(3)
})

test("the cache is per credential: another key or another member of the same account does not hit, so a hit cannot tell what they asked", async () => {
  // A hit skips the model round trip, which shows in the response time. A key narrowed to one Space must not learn
  // whether an unnarrowed key of the same account, or a colleague, asked a given question.
  const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
  await fixture.admin.query("INSERT INTO space_acl (tenant, space_id, principal_id, role) VALUES ('tenant-acme', $1, 'principal-carol', 'viewer')", [TREE_SPACE])
  const colleague = await fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
  await post("/v2/retrieval/search", { query: "蓝莓协议什么时候发布" })
  await post("/v2/retrieval/search", { query: "蓝莓协议什么时候发布" }, narrowed.token)
  await post("/v2/retrieval/context", { task: "蓝莓协议什么时候发布" }, colleague.token)
  expect(queries).toEqual(["蓝莓协议什么时候发布", "蓝莓协议什么时候发布", "蓝莓协议什么时候发布"])
  // Each credential still reuses its own embedding.
  await post("/v2/retrieval/search", { query: "蓝莓协议什么时候发布" }, narrowed.token)
  await post("/v2/retrieval/search", { query: "蓝莓协议什么时候发布" }, colleague.token)
  expect(queries).toHaveLength(3)
})
