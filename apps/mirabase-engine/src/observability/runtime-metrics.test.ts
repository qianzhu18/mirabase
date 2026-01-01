import { afterEach, describe, expect, test } from "vitest"

import { renderPrometheus, resetMetrics } from "./metrics.js"
import {
  enableRuntimeGauges,
  recordPoolWaitSample,
  refreshRuntimeGauges,
  registerPoolStats,
  resetRuntimeMetricsForTests,
  resolveRuntimeMetricsConfig,
  startRuntimeMetrics,
} from "./runtime-metrics.js"

afterEach(() => {
  resetRuntimeMetricsForTests()
  resetMetrics()
})

test("off by default; on requires a deployment name; only on / off are accepted", () => {
  expect(resolveRuntimeMetricsConfig({}, "api")).toBeUndefined()
  expect(resolveRuntimeMetricsConfig({ MIRABASE_RUNTIME_METRICS_EMF: "off", MIRABASE_METRICS_DEPLOYMENT: "d" }, "api")).toBeUndefined()
  expect(() => resolveRuntimeMetricsConfig({ MIRABASE_RUNTIME_METRICS_EMF: "on" }, "api")).toThrow(/MIRABASE_METRICS_DEPLOYMENT/u)
  expect(() => resolveRuntimeMetricsConfig({ MIRABASE_RUNTIME_METRICS_EMF: "1" }, "api")).toThrow(/MIRABASE_RUNTIME_METRICS_EMF/u)
  expect(resolveRuntimeMetricsConfig({ MIRABASE_RUNTIME_METRICS_EMF: "on", MIRABASE_METRICS_DEPLOYMENT: "mirabase-developer-prod" }, "worker"))
    .toEqual({ deployment: "mirabase-developer-prod", role: "worker", intervalMs: 60_000 })
})

test("one EMF line: namespace, two dimensions, five metrics; the pool wait p95 uses this interval's samples and then resets", () => {
  const lines: string[] = []
  let stats = { total: 12, idle: 3, waiting: 4 }
  registerPoolStats(() => stats)
  for (let index = 1; index <= 100; index += 1) recordPoolWaitSample(index / 1000)
  const metrics = startRuntimeMetrics({ deployment: "d", role: "api", intervalMs: 60_000 }, { sink: (line) => lines.push(line), now: () => 1_000 })
  stats = { total: 12, idle: 12, waiting: 0 }
  metrics.emit()
  const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>
  expect(first["_aws"]).toMatchObject({
    Timestamp: 1000,
    CloudWatchMetrics: [{ Namespace: "Mirabase/Runtime", Dimensions: [["Deployment", "Role"]] }],
  })
  expect(first).toMatchObject({ Deployment: "d", Role: "api", DbPoolWaitP95: 0.095, DbPoolInUseMax: 9, DbPoolWaitingMax: 4 })
  metrics.emit()
  const second = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>
  // No connection was acquired in this interval: p95 is omitted and the pool maxima restart from this interval.
  expect(second["DbPoolWaitP95"]).toBeUndefined()
  expect(second).toMatchObject({ DbPoolInUseMax: 0, DbPoolWaitingMax: 0 })
  metrics.stop()
})

describe("event loop delay on /metrics covers the time since the last scrape", () => {
  const block = (ms: number): void => {
    const until = performance.now() + ms
    while (performance.now() < until) { /* Block the event loop. */ }
  }
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60))
  const scrapedMax = (): number => {
    refreshRuntimeGauges()
    const line = renderPrometheus().split("\n").find((text) => text.startsWith('mirabase_event_loop_delay_seconds{quantile="max"}'))
    return Number(line?.split(" ").at(-1))
  }

  test("each scrape resets: the scrape after a blocked interval no longer reports it", async () => {
    enableRuntimeGauges()
    await tick()
    block(200)
    await tick()
    expect(scrapedMax()).toBeGreaterThan(0.1)
    await tick()
    expect(scrapedMax()).toBeLessThan(0.1)
  })

  test("the EMF reset per interval does not affect the /metrics histogram", async () => {
    enableRuntimeGauges()
    const metrics = startRuntimeMetrics({ deployment: "d", role: "api", intervalMs: 60_000 }, { sink: () => undefined })
    await tick()
    block(200)
    await tick()
    metrics.emit()
    expect(scrapedMax()).toBeGreaterThan(0.1)
    metrics.stop()
  })
})
