import { afterEach, beforeEach, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { captureLogs } from "../observability/logger.js"
import {
  DISABLED_DENSE_CANDIDATE_INDEX,
  DISABLED_ENTRY_CENTROID_CANDIDATE_INDEX,
  denseSearchDisabled,
} from "../search-projection/dense-search-disabled.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// `MIRABASE_SEARCH_PROJECTION_STORE=off` (and `pg` without `MIRABASE_PG_DENSE_SEARCH=on`) are documented text-only
// configurations. They get the empty read ports of `search-projection/dense-search-disabled.ts`, so a search is
// text-only by design: no `cloud_retrieval.branch_failed` error per search, no `stage_relate.supersede_skipped`
// warning per entry. A port missing for any other reason still reads as an outage (covered by the recall tests).

let fixture: ApiKeyFixture | undefined
let admin: SeededApiKey

async function open(env: Readonly<Record<string, string>>): Promise<ApiKeyFixture> {
  fixture = await createApiKeyFixture({ engineEnv: { ...FILE_ENV, ...env } })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  return fixture
}

beforeEach(() => { fixture = undefined })
afterEach(async () => { await fixture?.close() })

test("store off: the engine gets the disabled ports, and write, process and search log no dense errors", async () => {
  const opened = await open({ MIRABASE_SEARCH_PROJECTION_STORE: "off" })
  expect(opened.engine.candidateIndex).toBe(DISABLED_DENSE_CANDIDATE_INDEX)
  expect(opened.engine.entryCentroidCandidateIndex).toBe(DISABLED_ENTRY_CENTROID_CANDIDATE_INDEX)
  expect(denseSearchDisabled(opened.engine.candidateIndex)).toBe(true)

  const app = opened.appWithEnv(FILE_ENV)
  const logs = captureLogs()
  try {
    await fileClient(app, () => admin.token).write("/notes/refunds.md", "Refunds above 500 EUR need approval from Priya.\n")
    await fileClient(app, () => admin.token).write("/notes/refunds-copy.md", "Refunds above 500 EUR need approval from Priya.\n")
    await processUntilIdle(opened.engine)
    for (let round = 0; round < 2; round += 1) {
      const response = await app.request("/v2/retrieval/search", {
        method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ query: "who approves refunds" }),
      })
      expect(response.status, await response.clone().text()).toBe(200)
      // `partial` stays as it was: without a reranker it is true either way (`recall/context.ts`).
      const body = await response.json() as { data: { path?: string }[] }
      expect(body.data.map((hit) => hit.path)).toContain("/notes/refunds.md")
    }
    const context = await app.request("/v2/retrieval/context", {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ task: "who approves refunds" }),
    })
    expect(context.status, await context.clone().text()).toBe(200)
    const events = logs.lines().map((line) => line["event"])
    expect(events).not.toContain("cloud_retrieval.branch_failed")
    expect(events).not.toContain("stage_relate.supersede_skipped")
    expect(logs.lines().filter((line) => line["level"] === "error" || line["level"] === 50)).toEqual([])
  } finally {
    logs.restore()
  }
}, 120_000)

test("pg without the dense switch is text-only by configuration too; pg with it keeps exact dense search", async () => {
  const lexical = await open({ MIRABASE_SEARCH_PROJECTION_STORE: "pg" })
  expect(denseSearchDisabled(lexical.engine.candidateIndex)).toBe(true)
  await lexical.close()
  fixture = undefined
  const dense = await open({ MIRABASE_SEARCH_PROJECTION_STORE: "pg", MIRABASE_PG_DENSE_SEARCH: "on" })
  expect(dense.engine.candidateIndex).toBeDefined()
  expect(denseSearchDisabled(dense.engine.candidateIndex)).toBe(false)
}, 120_000)

test("without the developer API the ports stay absent, so recall still counts not_configured", async () => {
  fixture = await createApiKeyFixture({ engineEnv: { MIRABASE_SEARCH_PROJECTION_STORE: "off" } })
  expect(fixture.engine.candidateIndex).toBeUndefined()
  expect(fixture.engine.entryCentroidCandidateIndex).toBeUndefined()
}, 120_000)
