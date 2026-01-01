import { afterEach, expect, test } from "vitest"

import { createRequestLogSink, flushRequestLogs, requestLogSinkStats, requestLogTenantDailyRows, type RequestLogRecord } from "../request-logs/sink.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

// One tenant must not be able to grow the request log table. A 429 is stored once per key, route and minute (the rest
// is counted hourly by request metering), each tenant has a daily row cap, and each tenant has a share of the in-memory
// queue.

const TENANT = "tenant-acme"
let fixture: ApiKeyFixture | undefined

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

async function rowsByStatus(opened: ApiKeyFixture, keyId: string): Promise<readonly { status: number; count: number }[]> {
  await flushRequestLogs()
  return (await opened.admin.query<{ status: number; count: number }>(
    "SELECT status, count(*)::int AS count FROM api_request_logs WHERE key_id = $1 GROUP BY status ORDER BY status", [keyId],
  )).rows
}

test("60 requests at 1 per minute: 59 responses of 429 store 1 row and the rest are only counted", async () => {
  const env = { ...FILE_ENV, MIRABASE_DEVELOPER_READ_RPM: "1" }
  fixture = await createApiKeyFixture({ engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  const key = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(env)
  const before = requestLogSinkStats().skipped.rate_limited
  const statuses: number[] = []
  for (let index = 0; index < 60; index += 1) statuses.push((await app.request("/v2/whoami", { headers: keyHeaders(key.token) })).status)
  expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(58)
  expect(await rowsByStatus(fixture, key.id)).toEqual([{ status: 200, count: 1 }, { status: 429, count: 1 }])
  expect(requestLogSinkStats().skipped.rate_limited - before).toBeGreaterThanOrEqual(57)
})

test("each tenant stores at most the daily cap, counting rows already in the database today (restarts, other replicas); the excess is counted", async () => {
  const env = { ...FILE_ENV, MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS: "5" }
  fixture = await createApiKeyFixture({ engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  const key = await fixture.seedKey({ principalId: "principal-alice" })
  // Another replica, or this process before a restart, has already stored 3 rows today.
  for (let index = 0; index < 3; index += 1) {
    await fixture.admin.query(
      `INSERT INTO api_request_logs (tenant, id, created_at, method, route, status, duration_ms, auth_kind, principal_id, key_id, request_id, client)
       VALUES ($1, $2, now(), 'GET', 'GET /v2/whoami', 200, 1, 'api_key', 'principal-alice', $3, $2, 'other')`,
      [TENANT, `rql_seed_${String(index)}`, key.id],
    )
  }
  const app = fixture.appWithEnv(env)
  for (let index = 0; index < 12; index += 1) expect((await app.request("/v2/whoami", { headers: keyHeaders(key.token) })).status).toBe(200)
  expect(await rowsByStatus(fixture, key.id)).toEqual([{ status: 200, count: 5 }])
  expect(requestLogSinkStats(TENANT).droppedToday).toBe(10)
})

test("each tenant has a share of the in-memory queue: one tenant cannot push out another tenant's rows", async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  const sink = createRequestLogSink(fixture.engine.db, { flushIntervalMs: 60_000, maxBatch: 1_000, maxPending: 20, maxPendingPerTenant: 2 })
  const record = (tenant: string, index: number): RequestLogRecord => ({
    tenant, id: `rql_${tenant}_${String(index)}`, createdAt: new Date().toISOString(), method: "GET", route: "GET /v2/whoami", status: 200,
    durationMs: 1, authKind: "api_key", principalId: "principal-alice", requestId: `req_${String(index)}`, client: "other",
  })
  for (let index = 0; index < 5; index += 1) sink.push(record("tenant-noisy", index))
  sink.push(record(TENANT, 0))
  expect(sink.pending).toBe(3)
  expect(sink.skipped.tenant_share).toBe(3)
  await sink.close()
})

test("each tenant has a share of the 429 sampling table: a tenant that fills its share with many keys and routes does not stop other tenants' 429 rows", async () => {
  fixture = await createApiKeyFixture({ engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex() })
  const createdAt = new Date().toISOString()
  const refused = (tenant: string, key: number, route: number): RequestLogRecord => ({
    tenant, id: `rql_${tenant}_${String(key)}_${String(route)}`, createdAt, method: "GET", route: `GET /v2/route-${String(route)}`, status: 429,
    errorCode: "rate_limited", durationMs: 1, authKind: "api_key", principalId: "principal-alice", keyId: `key_${String(key)}`,
    requestId: `req_${tenant}_${String(key)}_${String(route)}`, client: "other",
  })

  // Default caps are ten thousand combinations in total and one thousand per tenant. The noisy tenant hits 60 routes
  // with each of 200 keys: twelve thousand combinations.
  const sink = createRequestLogSink(fixture.engine.db, { flushIntervalMs: 60_000, maxBatch: 100_000, maxPending: 100_000, maxPendingPerTenant: 100_000 })
  for (let key = 0; key < 200; key += 1) for (let route = 0; route < 60; route += 1) sink.push(refused("tenant-noisy", key, route))
  // It stores only its own share; the rest is only counted.
  expect(sink.pending).toBe(1_000)
  expect(sink.skipped.rate_limited).toBe(11_000)
  // Other tenants' 429 rows in the same minute are still stored.
  sink.push(refused(TENANT, 1, 1))
  sink.push(refused("tenant-quiet", 1, 1))
  expect(sink.pending).toBe(1_002)
  // A second 429 for the same key and route in the same minute is only counted.
  sink.push({ ...refused(TENANT, 1, 1), id: "rql_again" })
  expect(sink.pending).toBe(1_002)
  expect(sink.skipped.rate_limited).toBe(11_001)

  // The total cap, which bounds memory, still holds: once several tenants fill it, new combinations are not sampled.
  const small = createRequestLogSink(fixture.engine.db, {
    flushIntervalMs: 60_000, maxBatch: 1_000, maxPending: 1_000, maxPendingPerTenant: 1_000, maxRateLimitSamples: 6, maxRateLimitSamplesPerTenant: 2,
  })
  for (const tenant of ["t1", "t2", "t3"]) for (let key = 0; key < 5; key += 1) small.push(refused(tenant, key, 0))
  expect(small.pending).toBe(6)
  small.push(refused("t4", 0, 0))
  expect(small.pending).toBe(6)
  expect(small.skipped.rate_limited).toBe(10)
  // Counting restarts in the next minute.
  small.push({ ...refused("t4", 0, 0), id: "rql_next_minute", createdAt: new Date(Date.parse(createdAt) + 60_000).toISOString() })
  expect(small.pending).toBe(7)
  await Promise.all([sink.close(), small.close()])
})

test("daily cap setting: defaults to 100,000 and an invalid value fails at startup", () => {
  expect(requestLogTenantDailyRows({})).toBe(100_000)
  expect(requestLogTenantDailyRows({ MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS: "250" })).toBe(250)
  for (const bad of ["0", "-1", "1.5", "abc", "100000000"]) {
    expect(() => requestLogTenantDailyRows({ MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS: bad })).toThrow("MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS")
  }
})
