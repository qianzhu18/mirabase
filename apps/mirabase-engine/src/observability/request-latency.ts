import { emfLine, stdoutEmfSink, type EmfRecord, type EmfSink } from "./emf.js"
import { log } from "./logger.js"

/**
 * Request latency percentiles, emitted as EMF (`emf.ts`) so that latency is visible without scraping `/metrics`. Each
 * interval the process writes one EMF line per route group with p50 / p95 / p99, the request count and the 5xx count.
 *
 * Dimensions are bounded: `Deployment` plus `RouteGroup`, the fixed table below (`REQUEST_ROUTE_GROUPS`). No route
 * template, tenant, key or status code: CloudWatch bills per metric name and dimension combination. Answers have their
 * own group because they wait for a model and would dominate the percentiles.
 *
 * Percentiles are computed in the process: one EMF metric holds at most 100 values. Each group keeps a fixed-size
 * reservoir per interval (`RESERVOIR`); percentiles are exact up to that many requests and a uniform-sample estimate
 * beyond. Every process reports its own values: read Maximum or Average in CloudWatch, never Sum, except for
 * `RequestCount` and `RequestServerErrors`.
 *
 * Only authenticated requests are recorded, excluding rate-limited 429s (`observability/http.ts`); 5xx responses are
 * always recorded.
 *
 * The duration is what the middleware sees: for a streamed answer, up to the start of the response. The inner hop of an
 * MCP tool calling `/v2` is not counted separately.
 *
 * Off by default; `record` is then a single boolean check.
 */
export const REQUEST_METRIC_NAMESPACE = "Mirabase/Requests"

export const REQUEST_ROUTE_GROUPS = ["answer", "retrieval", "mcp", "read", "write", "ops", "other"] as const
export type RequestRouteGroup = (typeof REQUEST_ROUTE_GROUPS)[number]

export const REQUEST_METRICS = {
  RequestDurationP50: { unit: "Seconds", statistic: "Maximum", description: "Median request duration in this process over the interval." },
  RequestDurationP95: { unit: "Seconds", statistic: "Maximum", description: "95th percentile request duration in this process over the interval." },
  RequestDurationP99: { unit: "Seconds", statistic: "Maximum", description: "99th percentile request duration in this process over the interval." },
  RequestCount: { unit: "Count", statistic: "Sum", description: "Requests finished in the interval." },
  RequestServerErrors: { unit: "Count", statistic: "Sum", description: "Requests that ended with a 5xx status." },
} as const

const RESERVOIR = 2000
const OPS_ROUTES: ReadonlySet<string> = new Set(["/health", "/v1/health", "/ready", "/metrics"])
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"])

/**
 * Maps `METHOD path` to a route group. The input is the real path (`POST /v2/spaces/col_1/ingest`) and the output is
 * one of seven values, so the dimension is bounded. Paths outside `/v2` all map to `other`.
 */
export function requestRouteGroup(route: string): RequestRouteGroup {
  const separator = route.indexOf(" ")
  if (separator <= 0) return "other"
  const method = route.slice(0, separator)
  const path = route.slice(separator + 1)
  if (OPS_ROUTES.has(path)) return "ops"
  if (path === "/mcp" || path.startsWith("/mcp/")) return "mcp"
  if (!path.startsWith("/v2/")) return "other"
  if (path === "/v2/retrieval/answer") return "answer"
  if (path === "/v2/retrieval/search" || path === "/v2/retrieval/context") return "retrieval"
  return READ_METHODS.has(method) ? "read" : "write"
}

type Bucket = { count: number; serverErrors: number; samples: number[] }

export type RequestLatencySnapshot = ReadonlyMap<RequestRouteGroup, {
  readonly count: number
  readonly serverErrors: number
  readonly p50: number
  readonly p95: number
  readonly p99: number
}>

/** Nearest-rank percentile: the ⌈p·n⌉-th smallest value. The input must be sorted and non-empty. */
export function percentileOf(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[index] ?? 0
}

export type RequestLatencyRecorder = {
  record(route: string, status: number, durationMs: number): void
  /** Returns the current interval and resets it. */
  drain(): RequestLatencySnapshot
  enable(): void
  disable(): void
  readonly enabled: boolean
}

export function createRequestLatencyRecorder(random: () => number = Math.random): RequestLatencyRecorder {
  let enabled = false
  let buckets = new Map<RequestRouteGroup, Bucket>()
  return {
    get enabled() {
      return enabled
    },
    enable() {
      enabled = true
    },
    disable() {
      enabled = false
      buckets = new Map()
    },
    record(route, status, durationMs) {
      if (!enabled || !Number.isFinite(durationMs) || durationMs < 0) return
      const group = requestRouteGroup(route)
      let bucket = buckets.get(group)
      if (bucket === undefined) {
        bucket = { count: 0, serverErrors: 0, samples: [] }
        buckets.set(group, bucket)
      }
      bucket.count += 1
      if (status >= 500) bucket.serverErrors += 1
      const seconds = durationMs / 1000
      if (bucket.samples.length < RESERVOIR) {
        bucket.samples.push(seconds)
        return
      }
      // Reservoir sampling (Algorithm R): the n-th sample replaces a random slot with probability RESERVOIR / n, so the
      // reservoir stays a uniform sample of everything seen.
      const slot = Math.floor(random() * bucket.count)
      if (slot < RESERVOIR) bucket.samples[slot] = seconds
    },
    drain() {
      const taken = buckets
      buckets = new Map()
      const snapshot = new Map<RequestRouteGroup, { count: number; serverErrors: number; p50: number; p95: number; p99: number }>()
      for (const group of REQUEST_ROUTE_GROUPS) {
        const bucket = taken.get(group)
        if (bucket === undefined || bucket.samples.length === 0) continue
        const sorted = [...bucket.samples].sort((a, b) => a - b)
        snapshot.set(group, {
          count: bucket.count,
          serverErrors: bucket.serverErrors,
          p50: percentileOf(sorted, 0.5),
          p95: percentileOf(sorted, 0.95),
          p99: percentileOf(sorted, 0.99),
        })
      }
      return snapshot
    },
  }
}

export const requestLatency: RequestLatencyRecorder = createRequestLatencyRecorder()

const round = (seconds: number): number => Math.round(seconds * 10_000) / 10_000

/**
 * One record per route group. Groups without requests in the interval emit nothing (missing data in CloudWatch, not 0
 * seconds).
 */
export function requestLatencyRecords(snapshot: RequestLatencySnapshot, deployment: string, timestamp: number): EmfRecord[] {
  return [...snapshot].map(([group, stats]): EmfRecord => ({
    namespace: REQUEST_METRIC_NAMESPACE,
    timestamp,
    dimensions: { Deployment: deployment, RouteGroup: group },
    metrics: [
      { name: "RequestDurationP50", unit: REQUEST_METRICS.RequestDurationP50.unit, value: round(stats.p50) },
      { name: "RequestDurationP95", unit: REQUEST_METRICS.RequestDurationP95.unit, value: round(stats.p95) },
      { name: "RequestDurationP99", unit: REQUEST_METRICS.RequestDurationP99.unit, value: round(stats.p99) },
      { name: "RequestCount", unit: REQUEST_METRICS.RequestCount.unit, value: stats.count },
      { name: "RequestServerErrors", unit: REQUEST_METRICS.RequestServerErrors.unit, value: stats.serverErrors },
    ],
  }))
}

type Env = Readonly<Record<string, string | undefined>>

export type RequestMetricsConfig = { readonly intervalMs: number; readonly deployment: string }

const DEPLOYMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/**
 * `MIRABASE_REQUEST_METRICS_EMF`: `on` / `off`, default off. Unlike the queue metrics, which are emitted whenever a
 * deployment name is set, these must be enabled explicitly because they add CloudWatch cost. `on` requires
 * `MIRABASE_METRICS_DEPLOYMENT` (the `Deployment` dimension, same variable and format as the queue metrics).
 * `MIRABASE_REQUEST_METRICS_INTERVAL_SECONDS`: 10–60, default 60. An invalid value fails at startup.
 */
export function resolveRequestMetricsConfig(env: Env): RequestMetricsConfig | undefined {
  const raw = env["MIRABASE_REQUEST_METRICS_EMF"]?.trim() ?? ""
  if (raw !== "" && raw !== "on" && raw !== "off") {
    throw new Error(`MIRABASE_REQUEST_METRICS_EMF=${raw} is invalid; expected on or off`)
  }
  if (raw !== "on") return undefined
  const deployment = env["MIRABASE_METRICS_DEPLOYMENT"]?.trim() ?? ""
  if (deployment === "") throw new Error("MIRABASE_REQUEST_METRICS_EMF=on requires MIRABASE_METRICS_DEPLOYMENT (the value of the Deployment dimension)")
  if (!DEPLOYMENT.test(deployment)) throw new Error("MIRABASE_METRICS_DEPLOYMENT must be 1 to 64 letters, digits, dots, underscores or hyphens")
  const seconds = env["MIRABASE_REQUEST_METRICS_INTERVAL_SECONDS"]?.trim()
  const interval = seconds === undefined || seconds === "" ? 60 : Number(seconds)
  if (!Number.isInteger(interval) || interval < 10 || interval > 60) {
    throw new Error(`MIRABASE_REQUEST_METRICS_INTERVAL_SECONDS=${seconds ?? ""} is invalid; expected an integer from 10 to 60`)
  }
  return { intervalMs: interval * 1000, deployment }
}

export type RequestMetricsEmitterOptions = {
  readonly config: RequestMetricsConfig
  readonly recorder?: RequestLatencyRecorder
  readonly sink?: EmfSink
  readonly now?: () => number
}

/** Enables recording and starts the interval timer. `stop` emits the last interval and disables recording. */
export function startRequestMetricsEmitter(options: RequestMetricsEmitterOptions): { emit(): void; stop(): Promise<void> } {
  const recorder = options.recorder ?? requestLatency
  const sink = options.sink ?? stdoutEmfSink
  const now = options.now ?? Date.now
  recorder.enable()
  const emit = (): void => {
    try {
      for (const record of requestLatencyRecords(recorder.drain(), options.config.deployment, now())) {
        const line = emfLine(record)
        if (line !== undefined) sink(line)
      }
    } catch (error) {
      log.error("request_metrics.emit_failed", undefined, error)
    }
  }
  const timer = setInterval(emit, options.config.intervalMs)
  timer.unref?.()
  return {
    emit,
    async stop() {
      clearInterval(timer)
      emit()
      recorder.disable()
    },
  }
}

/** Server wiring: starts nothing without a config. Only a process that serves routes has requests to measure. */
export function startRequestMetrics(config: RequestMetricsConfig | undefined): { stop(): Promise<void> } | undefined {
  if (config === undefined) return undefined
  const emitter = startRequestMetricsEmitter({ config })
  log.info("request_metrics.enabled", { interval_ms: config.intervalMs, deployment: config.deployment })
  return emitter
}
