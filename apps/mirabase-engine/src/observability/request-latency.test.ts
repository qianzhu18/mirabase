import { Hono } from "hono"
import { afterEach, describe, expect, test } from "vitest"

import { requestObservability } from "./http.js"
import { noteRequestAttribution } from "./provider-calls.js"
import {
  createRequestLatencyRecorder,
  percentileOf,
  REQUEST_METRIC_NAMESPACE,
  REQUEST_METRICS,
  REQUEST_ROUTE_GROUPS,
  requestLatency,
  requestLatencyRecords,
  requestRouteGroup,
  resolveRequestMetricsConfig,
  startRequestMetricsEmitter,
} from "./request-latency.js"

afterEach(() => { requestLatency.disable() })

describe("route groups", () => {
  test("answers form one group, retrieval another, the rest split by read and write; paths outside /v2 are not subdivided", () => {
    expect(requestRouteGroup("POST /v2/retrieval/answer")).toBe("answer")
    expect(requestRouteGroup("POST /v2/retrieval/search")).toBe("retrieval")
    expect(requestRouteGroup("POST /v2/retrieval/context")).toBe("retrieval")
    expect(requestRouteGroup("POST /v2/retrieval/context/pack_1/feedback")).toBe("write")
    expect(requestRouteGroup("GET /v2/retrieval/traces/trc_1")).toBe("read")
    expect(requestRouteGroup("GET /v2/spaces/col_1/files")).toBe("read")
    expect(requestRouteGroup("HEAD /v2/spaces/col_1/files")).toBe("read")
    expect(requestRouteGroup("PUT /v2/spaces/col_1/files")).toBe("write")
    expect(requestRouteGroup("DELETE /v2/entries/ent_1")).toBe("write")
    expect(requestRouteGroup("POST /mcp")).toBe("mcp")
    expect(requestRouteGroup("POST /mcp/@owner/repo")).toBe("mcp")
    expect(requestRouteGroup("GET /health")).toBe("ops")
    expect(requestRouteGroup("GET /metrics")).toBe("ops")
    expect(requestRouteGroup("POST /v1/retrieval/answer")).toBe("other")
    expect(requestRouteGroup("GET /llms.txt")).toBe("other")
    expect(requestRouteGroup("unmatched")).toBe("other")
  })

  test("dimensions are bounded: any path maps to a value in the fixed table", () => {
    const seen = new Set<string>()
    for (let index = 0; index < 5000; index += 1) {
      seen.add(requestRouteGroup(`${["GET", "POST", "PUT", "X"][index % 4] ?? "GET"} /v2/spaces/col_${index}/files/${"a".repeat(index % 50)}`))
      seen.add(requestRouteGroup(`GET /${index}/whatever`))
      seen.add(requestRouteGroup(String(index)))
    }
    for (const group of seen) expect(REQUEST_ROUTE_GROUPS).toContain(group)
    expect(REQUEST_ROUTE_GROUPS).toHaveLength(7)
    expect(Object.keys(REQUEST_METRICS)).toHaveLength(5)
  })
})

describe("percentiles", () => {
  test("uses the nearest-rank method", () => {
    const hundred = Array.from({ length: 100 }, (_unused, index) => index + 1)
    expect(percentileOf(hundred, 0.5)).toBe(50)
    expect(percentileOf(hundred, 0.95)).toBe(95)
    expect(percentileOf(hundred, 0.99)).toBe(99)
    expect(percentileOf([7], 0.99)).toBe(7)
    expect(percentileOf([1, 2], 0.5)).toBe(1)
  })

  test("computes each group separately so slow answers do not raise other groups; draining resets", () => {
    const recorder = createRequestLatencyRecorder()
    recorder.enable()
    for (let index = 1; index <= 100; index += 1) recorder.record("GET /v2/spaces", index === 100 ? 503 : 200, index * 10)
    for (const ms of [4000, 9000, 20_000]) recorder.record("POST /v2/retrieval/answer", 200, ms)
    recorder.record("POST /v2/retrieval/search", 500, 120)
    const snapshot = recorder.drain()
    expect(snapshot.get("read")).toEqual({ count: 100, serverErrors: 1, p50: 0.5, p95: 0.95, p99: 0.99 })
    expect(snapshot.get("answer")).toEqual({ count: 3, serverErrors: 0, p50: 9, p95: 20, p99: 20 })
    expect(snapshot.get("retrieval")).toEqual({ count: 1, serverErrors: 1, p50: 0.12, p95: 0.12, p99: 0.12 })
    expect(snapshot.has("write")).toBe(false)
    expect(recorder.drain().size).toBe(0)
  })

  test("more requests than the reservoir: memory stays bounded, the count is exact and percentiles are sampled estimates", () => {
    let seed = 42
    const random = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
    const recorder = createRequestLatencyRecorder(random)
    recorder.enable()
    for (let index = 1; index <= 50_000; index += 1) recorder.record("GET /v2/entries", 200, index % 1000)
    const stats = recorder.drain().get("read")
    expect(stats?.count).toBe(50_000)
    // Uniform over 0–0.999 s: with 2000 samples the median stays near 0.5.
    expect(stats?.p50).toBeGreaterThan(0.44)
    expect(stats?.p50).toBeLessThan(0.56)
    expect(stats?.p99).toBeGreaterThan(0.95)
  })

  test("stores nothing when disabled and skips invalid durations", () => {
    const recorder = createRequestLatencyRecorder()
    recorder.record("GET /v2/spaces", 200, 10)
    expect(recorder.drain().size).toBe(0)
    recorder.enable()
    recorder.record("GET /v2/spaces", 200, Number.NaN)
    recorder.record("GET /v2/spaces", 200, -1)
    expect(recorder.drain().size).toBe(0)
  })
})

describe("EMF", () => {
  test("emits one line per route group with only the Deployment and RouteGroup dimensions and skips groups without requests", () => {
    const recorder = createRequestLatencyRecorder()
    const lines: string[] = []
    const emitter = startRequestMetricsEmitter({
      config: { intervalMs: 60_000, deployment: "mirabase-developer-test" }, recorder, sink: (line) => lines.push(line), now: () => 1_700_000_000_000,
    })
    recorder.record("POST /v2/retrieval/answer", 200, 2500)
    recorder.record("POST /v2/retrieval/answer", 502, 7500)
    recorder.record("GET /v2/spaces/col_secret_1/files", 200, 40)
    emitter.emit()
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      {
        _aws: {
          Timestamp: 1_700_000_000_000,
          CloudWatchMetrics: [{
            Namespace: REQUEST_METRIC_NAMESPACE,
            Dimensions: [["Deployment", "RouteGroup"]],
            Metrics: [
              { Name: "RequestDurationP50", Unit: "Seconds" }, { Name: "RequestDurationP95", Unit: "Seconds" },
              { Name: "RequestDurationP99", Unit: "Seconds" }, { Name: "RequestCount", Unit: "Count" },
              { Name: "RequestServerErrors", Unit: "Count" },
            ],
          }],
        },
        Deployment: "mirabase-developer-test", RouteGroup: "answer",
        RequestDurationP50: 2.5, RequestDurationP95: 7.5, RequestDurationP99: 7.5, RequestCount: 2, RequestServerErrors: 1,
      },
      expect.objectContaining({ RouteGroup: "read", RequestDurationP50: 0.04, RequestCount: 1, RequestServerErrors: 0 }),
    ])
    // The real path never leaves the process.
    expect(lines.join("\n")).not.toContain("col_secret_1")
    lines.length = 0
    emitter.emit()
    expect(lines).toEqual([])
    void emitter.stop()
    expect(recorder.enabled).toBe(false)
  })

  test("snapshot to records", () => {
    const records = requestLatencyRecords(new Map([["write", { count: 4, serverErrors: 0, p50: 0.123_456, p95: 1, p99: 2 }]]), "d", 5)
    expect(records).toHaveLength(1)
    expect(records[0]?.dimensions).toEqual({ Deployment: "d", RouteGroup: "write" })
    expect(records[0]?.metrics[0]).toEqual({ name: "RequestDurationP50", unit: "Seconds", value: 0.1235 })
  })
})

describe("configuration", () => {
  test("off by default: unset, off, or only a deployment name emit nothing", () => {
    expect(resolveRequestMetricsConfig({})).toBeUndefined()
    expect(resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "off" })).toBeUndefined()
    expect(resolveRequestMetricsConfig({ MIRABASE_METRICS_DEPLOYMENT: "svc" })).toBeUndefined()
    expect(resolveRequestMetricsConfig({ MIRABASE_METRICS_DEPLOYMENT: "svc", MIRABASE_QUEUE_METRICS_EMF: "on" })).toBeUndefined()
  })

  test("on requires a deployment name; an invalid value fails at startup", () => {
    expect(resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "on", MIRABASE_METRICS_DEPLOYMENT: "svc" }))
      .toEqual({ intervalMs: 60_000, deployment: "svc" })
    expect(resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: " on ", MIRABASE_METRICS_DEPLOYMENT: "svc", MIRABASE_REQUEST_METRICS_INTERVAL_SECONDS: "10" }))
      .toEqual({ intervalMs: 10_000, deployment: "svc" })
    expect(() => resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "on" })).toThrow(/MIRABASE_METRICS_DEPLOYMENT/u)
    expect(() => resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "yes" })).toThrow(/expected on or off/u)
    expect(() => resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "On", MIRABASE_METRICS_DEPLOYMENT: "svc" })).toThrow(/expected on or off/u)
    expect(() => resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "on", MIRABASE_METRICS_DEPLOYMENT: "bad name" })).toThrow(/letters, digits/u)
    for (const seconds of ["5", "61", "1.5", "x"]) {
      expect(() => resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "on", MIRABASE_METRICS_DEPLOYMENT: "svc", MIRABASE_REQUEST_METRICS_INTERVAL_SECONDS: seconds }))
        .toThrow(/expected an integer from 10 to 60/u)
    }
    // An invalid value throws even when the feature is off; otherwise a mistyped `on` would be read as off.
    expect(() => resolveRequestMetricsConfig({ MIRABASE_REQUEST_METRICS_EMF: "true" })).toThrow()
  })
})

describe("request middleware integration", () => {
  /** `authed` routes set the authenticated mark the way the auth middleware does; other routes have no identity. */
  function app(): Hono<{ Variables: { requestId: string } }> {
    const hono = new Hono<{ Variables: { requestId: string } }>()
    hono.use("*", requestObservability("tnt_test"))
    const authenticated = (): void => { noteRequestAttribution({ tenant: "tnt_test", metered: true }) }
    hono.post("/v2/retrieval/answer", (context) => { authenticated(); return context.json({ ok: true }) })
    hono.post("/v2/retrieval/search", (context) => {
      if (context.req.header("authorization") === undefined) return context.json({ error: "unauthorized" }, 401)
      authenticated()
      if (context.req.header("x-limited") !== undefined) return context.json({ error: "rate_limited" }, 429)
      if (context.req.header("x-missing") !== undefined) return context.json({ error: "not_found" }, 404)
      return context.json({ ok: true })
    })
    hono.get("/v2/spaces/:space_id", (context) => { authenticated(); return context.json({ ok: true }) })
    hono.get("/v2/broken", () => { throw new Error("boom") })
    return hono
  }
  const key = { authorization: "Bearer mb_live_x" }

  test("disabled: requests pass through and nothing is recorded", async () => {
    expect((await app().request("/v2/spaces/col_1")).status).toBe(200)
    requestLatency.enable()
    expect(requestLatency.drain().size).toBe(0)
  })

  test("enabled: records authenticated requests by group", async () => {
    requestLatency.enable()
    const hono = app()
    await hono.request("/v2/retrieval/answer", { method: "POST" })
    await hono.request("/v2/spaces/col_1")
    await hono.request("/v2/spaces/col_2")
    const snapshot = requestLatency.drain()
    expect(snapshot.get("answer")?.count).toBe(1)
    expect(snapshot.get("read")).toMatchObject({ count: 2, serverErrors: 0 })
    expect(snapshot.get("answer")?.p99).toBeGreaterThanOrEqual(0)
  })

  test("skips unauthenticated requests: 3000 401s without credentials do not swamp the percentiles of real requests", async () => {
    requestLatency.enable()
    const hono = app()
    for (let index = 0; index < 5; index += 1) await hono.request("/v2/retrieval/search", { method: "POST", headers: key })
    const honest = requestLatency.drain().get("retrieval")
    expect(honest?.count).toBe(5)

    for (let index = 0; index < 5; index += 1) await hono.request("/v2/retrieval/search", { method: "POST", headers: key })
    for (let index = 0; index < 3000; index += 1) await hono.request("/v2/retrieval/search", { method: "POST" })
    const flooded = requestLatency.drain().get("retrieval")
    expect(flooded?.count).toBe(5)
    // Unmatched routes and unknown paths have no identity either and are not recorded.
    await hono.request("/nowhere")
    await hono.request("/v2/nowhere")
    expect(requestLatency.drain().size).toBe(0)
  })

  test("skips an authenticated 429 and records a 404", async () => {
    requestLatency.enable()
    const hono = app()
    for (let index = 0; index < 50; index += 1) await hono.request("/v2/retrieval/search", { method: "POST", headers: { ...key, "x-limited": "1" } })
    expect(requestLatency.drain().size).toBe(0)
    await hono.request("/v2/retrieval/search", { method: "POST", headers: { ...key, "x-missing": "1" } })
    expect(requestLatency.drain().get("retrieval")).toMatchObject({ count: 1, serverErrors: 0 })
  })

  test("records every 5xx with or without an identity, because auth itself returns 500 when the database is down", async () => {
    requestLatency.enable()
    const hono = app()
    await hono.request("/v2/broken")
    await hono.request("/v2/broken")
    expect(requestLatency.drain().get("read")).toMatchObject({ count: 2, serverErrors: 2 })
  })
})
