import { bindDbToScope } from "@mirabase/database"
import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { captureLogs } from "../observability/logger.js"
import { createRequestMeter, OVERFLOW_ROUTE, sweepExpiredRequestUsage } from "./request-meter.js"

// Review: one tenant with many keys × routes used to fill the shared bucket cap of a flush window, and the
// other tenants' requests in that window were dropped. Each tenant now has its own share; past it, its new
// (route, key) pairs fold into one overflow bucket, so its request count stays exact and nobody else loses a request.

test("a flooding tenant folds into its overflow bucket; a quiet tenant in the same window keeps every bucket", async () => {
  const db = await openDb()
  const logs = captureLogs()
  try {
    const meter = createRequestMeter(db, { flushIntervalMs: 60_000, maxKeys: 20, maxKeysPerTenant: 5 })
    for (let index = 0; index < 100; index += 1) {
      meter.record({ tenant: "tenant-flood", route: `GET /v2/r${index % 50}`, apiKeyId: `key_${index % 2}`, status: index % 10 === 0 ? 429 : 200 })
    }
    for (const route of ["GET /v2/whoami", "POST /v2/retrieval/search", "GET /v2/usage"]) {
      meter.record({ tenant: "tenant-quiet", route, apiKeyId: "key_q", status: 200 })
      meter.record({ tenant: "tenant-quiet", route, apiKeyId: "key_q", status: 200 })
    }
    await meter.flush()
    expect(meter.dropped).toBe(0)
    const admin = bindDbToScope(db, { kind: "all", reason: "request-meter-test" })
    const rows = (await admin.query<{ tenant: string; route: string; requests: number; client_errors: number }>(
      `SELECT tenant, route, requests::int, client_errors::int FROM request_usage_hourly ORDER BY tenant, route, api_key_id`,
    )).rows
    const quiet = rows.filter((row) => row.tenant === "tenant-quiet")
    expect(quiet.map((row) => [row.route, row.requests])).toEqual([
      ["GET /v2/usage", 2], ["GET /v2/whoami", 2], ["POST /v2/retrieval/search", 2],
    ])
    const flood = rows.filter((row) => row.tenant === "tenant-flood")
    expect(flood.filter((row) => row.route !== OVERFLOW_ROUTE)).toHaveLength(5)
    expect(flood.reduce((sum, row) => sum + row.requests, 0)).toBe(100)
    expect(flood.reduce((sum, row) => sum + row.client_errors, 0)).toBe(10)
    // 50 distinct (route, key) pairs, each hit twice: the first five keep their own buckets (10 requests).
    expect(flood.find((row) => row.route === OVERFLOW_ROUTE)?.requests).toBe(90)
    const overflow = logs.lines().filter((line) => line["event"] === "request_usage.tenant_overflow")
    expect(overflow).toEqual([expect.objectContaining({ tenant: "tenant-flood", requests: 90, cap: 5 })])
    await meter.close()
  } finally {
    logs.restore()
    await db.close()
  }
})

test("the overflow buckets have a hard cap of their own; what does not fit is dropped and counted per tenant", async () => {
  const db = await openDb()
  const logs = captureLogs()
  try {
    const meter = createRequestMeter(undefined, { flushIntervalMs: 60_000, maxKeys: 2, maxKeysPerTenant: 1 })
    for (let index = 0; index < 5; index += 1) {
      meter.record({ tenant: `tenant-${index}`, route: "GET /v2/a", apiKeyId: undefined, status: 200 })
      meter.record({ tenant: `tenant-${index}`, route: "GET /v2/b", apiKeyId: undefined, status: 200 })
    }
    // Two ordinary buckets (tenants 0 and 1), two overflow buckets, the rest dropped.
    expect(meter.pending).toBe(4)
    expect(meter.dropped).toBe(6)
    meter.attach(db)
    await meter.flush()
    const dropped = logs.lines().filter((line) => line["event"] === "request_usage.record_dropped")
    expect(dropped.map((line) => [line["tenant"], line["rows"]])).toEqual([["tenant-2", 2], ["tenant-3", 2], ["tenant-4", 2]])
    await meter.close()
  } finally {
    logs.restore()
    await db.close()
  }
})

test("the retention sweep deletes expired buckets in batches and keeps recent ones", async () => {
  const db = await openDb()
  try {
    const admin = bindDbToScope(db, { kind: "all", reason: "request-meter-test" })
    // 25 expired hourly buckets and 3 recent ones for one tenant; a batch of 10 needs three rounds.
    await admin.query(
      `INSERT INTO request_usage_hourly (tenant, hour, route, api_key_id, requests)
       SELECT 'tenant-old', date_trunc('hour', now()) - make_interval(days => 401, hours => g), 'GET /v2/whoami', '', 1
         FROM generate_series(0, 24) AS g
       UNION ALL
       SELECT 'tenant-old', date_trunc('hour', now()) - make_interval(hours => g), 'GET /v2/whoami', '', 1
         FROM generate_series(0, 2) AS g`,
    )
    expect(await sweepExpiredRequestUsage(db, { batchSize: 10 })).toBe(25)
    const left = (await admin.query<{ readonly n: number }>(
      "SELECT count(*)::int AS n FROM request_usage_hourly WHERE tenant = 'tenant-old'")).rows[0]?.n
    expect(left).toBe(3)
    expect(await sweepExpiredRequestUsage(db, { batchSize: 10 })).toBe(0)
  } finally {
    await db.close()
  }
})
