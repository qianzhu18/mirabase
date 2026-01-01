import { afterAll, beforeAll, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { captureLogs } from "../observability/logger.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The retrieval completion log line carries the milliseconds of each stage (`stageLogFields` in
// `retrieval-service.ts`), so one line shows whether embedding, the vector index, rerank or the authorization recheck
// is slow.

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey

beforeAll(async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(FILE_ENV)
})

afterAll(async () => { await fixture.close() })

test("the search completion log has one numeric field per stage and no text", async () => {
  const put = await app.request(`/v2/spaces/${TREE_SPACE}/files?path=%2Fnotes%2Fplan.md`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body: "# Plan\n\nWe ship the stage timing on Friday.",
  })
  expect(put.status).toBeLessThan(300)
  await processUntilIdle(fixture.engine)
  const logs = captureLogs()
  try {
    const response = await app.request("/v2/retrieval/search", {
      method: "POST", headers: keyHeaders(admin.token, { "content-type": "application/json" }), body: JSON.stringify({ query: "stage timing Friday", space_ids: [TREE_SPACE] }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    const line = logs.lines().find((entry) => entry.event === "cloud_retrieval.completed")
    expect(line).toBeDefined()
    const stages = Object.entries(line ?? {}).filter(([key]) => key.endsWith("_ms") && key !== "duration_ms")
    expect(stages.length).toBeGreaterThan(0)
    for (const [key, value] of stages) expect(typeof value, key).toBe("number")
    expect(stages.map(([key]) => key)).toEqual(expect.arrayContaining(["fts_ms", "authorize_ms"]))
    expect(logs.text()).not.toContain("stage timing Friday")
  } finally {
    logs.restore()
  }
})
