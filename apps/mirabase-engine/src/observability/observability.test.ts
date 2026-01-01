import { afterEach, expect, test } from "vitest"

import {
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
  runWithContext,
  runWithFields,
} from "./context.js"
import { captureLogs, contentDigest, hostOf, log } from "./logger.js"
import {
  MAX_SERIES_PER_METRIC,
  OVERFLOW_LABEL,
  counter,
  histogram,
  renderPrometheus,
  resetMetrics,
} from "./metrics.js"

afterEach(() => {
  resetMetrics()
})

test("round-trips a traceparent", () => {
  const context = { trace_id: newTraceId(), span_id: newSpanId() }
  const parsed = parseTraceparent(formatTraceparent(context))
  expect(parsed).toEqual({ traceId: context.trace_id, parentSpanId: context.span_id })
})

test("treats an invalid traceparent as absent instead of partially parsing it", () => {
  expect(parseTraceparent(`00-${"0".repeat(32)}-${"0".repeat(16)}-01`)).toBeUndefined()
  expect(parseTraceparent(`00-${"0".repeat(32)}-a1b2c3d4e5f60718-01`)).toBeUndefined()
  expect(parseTraceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")).toBeUndefined()
  expect(parseTraceparent("garbage")).toBeUndefined()
  expect(parseTraceparent(undefined)).toBeUndefined()
})

test("deep log calls carry the correlation fields of the current request", () => {
  const captured = captureLogs()
  runWithContext(
    { trace_id: "4bf92f3577b34da6a3ce929d0e0e4736", span_id: "00f067aa0ba902b7", request_id: "req_abc", tenant: "t1" },
    () => {
      log.error("test.deep_failure", { branch: "vector" })
    },
  )
  const [line] = captured.lines()
  captured.restore()
  expect(line).toMatchObject({
    event: "test.deep_failure",
    branch: "vector",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    request_id: "req_abc",
    tenant: "t1",
    level: "error",
    service: "mirabase-engine",
  })
})

test("a job inherits the trace of the request that started it but gets a new span", () => {
  const captured = captureLogs()
  runWithContext({ trace_id: "aa".repeat(16), span_id: "bb".repeat(8), request_id: "req_origin" }, () => {
    runWithFields({ span_id: "cc".repeat(8), job_id: "job_1", stage: "parse" }, () => {
      log.error("test.job_failed")
    })
  })
  const [line] = captured.lines()
  captured.restore()
  expect(line).toMatchObject({
    trace_id: "aa".repeat(16),
    span_id: "cc".repeat(8),
    request_id: "req_origin",
    job_id: "job_1",
    stage: "parse",
  })
})

test("a digest identifies the same text but does not reveal it", () => {
  expect(contentDigest("今天开会说了什么")).toBe(contentDigest("今天开会说了什么"))
  expect(contentDigest("今天开会说了什么")).not.toBe(contentDigest("昨天开会说了什么"))
  expect(contentDigest("x")).toHaveLength(8)
})

test("reduces a URL to its host", () => {
  expect(hostOf("https://example.com/secret-article?id=42")).toBe("example.com")
  expect(hostOf("not a url")).toBe("unparsable")
})

test("fallback redaction masks content keys even when they are passed in", () => {
  const captured = captureLogs()
  // Covers values that leak in through an `unknown` boundary, which the `LogFields` type cannot stop.
  log.error("test.leak", { text: "用户笔记的整段正文", token: "sk-live-should-never-appear" })
  const text = captured.text()
  captured.restore()
  expect(text).not.toContain("用户笔记的整段正文")
  expect(text).not.toContain("sk-live-should-never-appear")
  expect(text).toContain("[redacted]")
})

test("label combinations have a hard cap: the excess folds into __overflow__", () => {
  const captured = captureLogs()
  const runaway = counter("test_runaway_total", "unbounded label smoke test", ["entry_id"])
  for (let index = 0; index < MAX_SERIES_PER_METRIC + 50; index += 1) {
    runaway.inc({ entry_id: `ent_${index}` })
  }
  const complaint = captured.text()
  captured.restore()

  const lines = renderPrometheus()
    .split("\n")
    .filter((line) => line.startsWith("test_runaway_total{"))
  expect(lines).toHaveLength(MAX_SERIES_PER_METRIC + 1)
  expect(lines.some((line) => line.includes(OVERFLOW_LABEL))).toBe(true)
  // Hitting the cap must log an error; silent folding would hide an unbounded label.
  expect(complaint).toContain("metrics.cardinality_capped")
})

test("Prometheus text renders a histogram as cumulative buckets, sum and count", () => {
  const duration = histogram("test_duration_seconds", "histogram smoke test", ["stage"], [0.1, 1])
  duration.observe({ stage: "parse" }, 0.05)
  duration.observe({ stage: "parse" }, 5)
  const rendered = renderPrometheus()
  expect(rendered).toContain("# TYPE test_duration_seconds histogram")
  expect(rendered).toContain('test_duration_seconds_bucket{stage="parse",le="0.1"} 1')
  expect(rendered).toContain('test_duration_seconds_bucket{stage="parse",le="1"} 1')
  expect(rendered).toContain('test_duration_seconds_bucket{stage="parse",le="+Inf"} 2')
  expect(rendered).toContain('test_duration_seconds_count{stage="parse"} 2')
})

test("escapes quotes in label values so a value cannot change the scrape structure", () => {
  const odd = counter("test_escaping_total", "label escaping", ["route"])
  odd.inc({ route: 'GET /"injected" {x}' })
  expect(renderPrometheus()).toContain('test_escaping_total{route="GET /\\"injected\\" {x}"} 1')
})
