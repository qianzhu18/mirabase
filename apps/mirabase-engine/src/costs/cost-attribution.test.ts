import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder, type Embedder } from "../adapters/embedding.js"
import { keyHeaders, createApiKeyFixture, type ApiKeyFixture, type SeededApiKey } from "../developer-api/api-key-test-support.js"
import { FILE_ENV, fileClient } from "../developer-api/file-test-support.js"
import { processUntilIdle } from "../ingest.js"
import { createProviderCallEventRecorder, type ProviderCallEventRecorder } from "../lifecycle/provider-call-events.js"
import { resolveProviderStage, safeRecord } from "../observability/provider-calls.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createRequestMeter, type RequestMeterRecorder } from "./request-meter.js"

let fixture: ApiKeyFixture
let recorder: ProviderCallEventRecorder
let meter: RequestMeterRecorder
let key: SeededApiKey

beforeEach(async () => {
  recorder = createProviderCallEventRecorder(undefined, { flushIntervalMs: 60_000 })
  meter = createRequestMeter(undefined, { flushIntervalMs: 60_000 })
  const hash = createHashEmbedder()
  const embedder: Embedder = {
    model: hash.model,
    embed(texts, kind, signal) {
      const tokens = texts.reduce((sum, text) => sum + text.length, 0)
      safeRecord(recorder, {
        stage: resolveProviderStage(kind === "query" ? "embed_query" : "embed_index"),
        provider: "dashscope", model: "text-embedding-v4",
        inputTokens: tokens, totalTokens: tokens, estimated: false, outcome: "ok", latencyMs: 7,
      })
      return hash.embed(texts, kind, signal)
    },
  }
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: { embedder, providerCalls: recorder, requestMeter: meter },
  })
  recorder.attach(fixture.engine.db)
  meter.attach(fixture.engine.db)
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  key = await fixture.seedKey({ principalId: "principal-alice" })
})

afterEach(async () => {
  await recorder.close()
  await meter.close()
  await fixture.close()
})

type LedgerRow = {
  readonly stage: string
  readonly tenant: string | null
  readonly api_key_id: string | null
  readonly principal_id: string | null
  readonly route: string | null
  readonly latency_ms: number | null
  readonly job_id: string | null
}

test("model calls in an enqueued job and in a synchronous search carry key, principal, route and latency; requests are counted per hour", async () => {
  const app = fixture.appWithEnv(FILE_ENV)
  const files = fileClient(app, () => key.token)
  await files.write("/notes/costs.md", "# Blueberry protocol\n\nThe blueberry protocol ships on Friday.")
  const queued = await fixture.admin.query<{ api_key_id: string | null; principal_id: string | null; route: string | null }>(
    "SELECT api_key_id, principal_id, route FROM jobs WHERE tenant = 'tenant-acme'",
  )
  expect(queued.rows.length).toBeGreaterThan(0)
  for (const row of queued.rows) {
    expect(row).toEqual({ api_key_id: key.id, principal_id: "principal-alice", route: "PUT /v2/spaces/:space_id/files" })
  }
  await processUntilIdle(fixture.engine)
  const searched = await app.request("/v2/retrieval/search", {
    method: "POST", headers: keyHeaders(key.token, { "content-type": "application/json" }),
    body: JSON.stringify({ query: "blueberry protocol" }),
  })
  expect(searched.status, await searched.clone().text()).toBe(200)
  // Anonymous requests are neither counted nor attributed.
  expect((await app.request("/v2/whoami")).status).toBe(401)

  await recorder.flush()
  await meter.flush()
  const ledger = (await fixture.admin.query<LedgerRow>(
    "SELECT stage, tenant, api_key_id, principal_id, route, latency_ms, job_id FROM provider_call_events ORDER BY created_at, id",
  )).rows
  const indexed = ledger.filter((row) => row.stage === "embed_index")
  const query = ledger.filter((row) => row.stage === "embed_query")
  expect(indexed.length).toBeGreaterThan(0)
  expect(query.length).toBeGreaterThan(0)
  for (const row of indexed) {
    expect(row).toMatchObject({
      tenant: "tenant-acme", api_key_id: key.id, principal_id: "principal-alice",
      route: "PUT /v2/spaces/:space_id/files", latency_ms: 7,
    })
    expect(row.job_id).not.toBeNull()
  }
  for (const row of query) {
    expect(row).toMatchObject({
      tenant: "tenant-acme", api_key_id: key.id, principal_id: "principal-alice",
      route: "POST /v2/retrieval/search", latency_ms: 7, job_id: null,
    })
  }

  const usage = (await fixture.admin.query<{ route: string; api_key_id: string; requests: string; client_errors: string; server_errors: string }>(
    "SELECT route, api_key_id, requests::text, client_errors::text, server_errors::text FROM request_usage_hourly WHERE tenant = 'tenant-acme' ORDER BY route",
  )).rows
  expect(usage).toEqual([
    { route: "POST /v2/retrieval/search", api_key_id: key.id, requests: "1", client_errors: "0", server_errors: "0" },
    { route: "PUT /v2/spaces/:space_id/files", api_key_id: key.id, requests: "1", client_errors: "0", server_errors: "0" },
  ])
})

test("requests in the same hour accumulate; client errors are counted separately; the lifecycle write gate rejects late counts for a deleted tenant", async () => {
  const app = fixture.appWithEnv(FILE_ENV)
  for (let index = 0; index < 3; index += 1) {
    expect((await app.request("/v2/whoami", { headers: keyHeaders(key.token) })).status).toBe(200)
  }
  expect((await app.request("/v2/spaces/no-such-space/files?path=%2Fx.md", { headers: keyHeaders(key.token) })).status).toBeGreaterThanOrEqual(400)
  await meter.flush()
  for (let index = 0; index < 2; index += 1) {
    expect((await app.request("/v2/whoami", { headers: keyHeaders(key.token) })).status).toBe(200)
  }
  await meter.flush()
  const rows = (await fixture.admin.query<{ route: string; requests: string; client_errors: string }>(
    "SELECT route, requests::text, client_errors::text FROM request_usage_hourly WHERE tenant = 'tenant-acme' ORDER BY route",
  )).rows
  expect(rows).toEqual([
    { route: "GET /v2/spaces/:space_id/files", requests: "1", client_errors: "1" },
    { route: "GET /v2/whoami", requests: "5", client_errors: "0" },
  ])

  // After the tenant enters deletion, its later counts are rejected by the lifecycle write gate; other tenants are
  // unaffected.
  await fixture.admin.query("INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant-acme', 'deleted') ON CONFLICT (tenant) DO UPDATE SET state = 'deleted'")
  meter.record({ tenant: "tenant-acme", route: "GET /v2/whoami", apiKeyId: key.id, status: 200 })
  meter.record({ tenant: "tenant-beta", route: "GET /v2/whoami", apiKeyId: undefined, status: 200 })
  await meter.flush()
  expect(meter.dropped).toBe(1)
  const beta = await fixture.admin.query("SELECT 1 FROM request_usage_hourly WHERE tenant = 'tenant-beta'")
  expect(beta.rows.length).toBe(1)
})

test("an MCP tool call counts once, as /mcp; the provider calls it makes land on the /v2 route it dispatches to", async () => {
  const app = fixture.appWithEnv(FILE_ENV)
  const files = fileClient(app, () => key.token)
  await files.write("/notes/mcp.md", "# Cranberry protocol\n\nThe cranberry protocol ships on Monday.")
  await processUntilIdle(fixture.engine)
  await meter.flush()
  await fixture.admin.query("DELETE FROM request_usage_hourly")
  await recorder.flush()
  await fixture.admin.query("DELETE FROM provider_call_events")

  const response = await app.request("/mcp", {
    method: "POST", headers: keyHeaders(key.token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.search", arguments: { query: "cranberry protocol" } } }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  await meter.flush()
  await recorder.flush()
  const usage = (await fixture.admin.query<{ route: string; requests: string }>(
    "SELECT route, requests::text FROM request_usage_hourly WHERE tenant = 'tenant-acme' ORDER BY route",
  )).rows
  expect(usage).toEqual([{ route: "POST /mcp", requests: "1" }])
  const ledger = (await fixture.admin.query<{ stage: string; route: string | null; api_key_id: string | null }>(
    "SELECT stage, route, api_key_id FROM provider_call_events",
  )).rows
  expect(ledger.length).toBeGreaterThan(0)
  for (const row of ledger) expect(row).toMatchObject({ api_key_id: key.id })
  expect(ledger.map((row) => row.route)).toContain("POST /v2/retrieval/search")
})
