import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks"

import { emfLine, stdoutEmfSink, type EmfSink } from "./emf.js"
import { log } from "./logger.js"
import { gauge, type Gauge } from "./metrics.js"

/**
 * Process load signals: event loop delay and the connection pool. CPU is visible from outside; these two are visible
 * only inside the process.
 *
 * - Event loop delay: `monitorEventLoopDelay` (20 ms resolution, negligible overhead). A p99 above 100 ms means
 *   synchronous work is blocking other requests in the process; adding instances helps more than a larger pool.
 * - Connection pool: the wait for a connection (the value `db-pool-metrics.ts` records, sampled here for a p95),
 *   connections in use and waiting requests (sampled every second, maximum per interval). Waiting requests with idle
 *   database CPU mean the pool is too small; with saturated database CPU a larger pool does not help.
 *
 * Two outputs: three gauges on `/metrics` (enabled together with `mirabase_db_pool_wait_seconds`) and EMF
 * (`MIRABASE_RUNTIME_METRICS_EMF=on`, requires `MIRABASE_METRICS_DEPLOYMENT`) in namespace `Mirabase/Runtime` with
 * dimensions `Deployment` and `Role` (`api`, `worker` or `all`). Every process reports its own values: read Maximum in
 * CloudWatch. Off by default.
 */
export const RUNTIME_METRIC_NAMESPACE = "Mirabase/Runtime"

export const RUNTIME_METRICS = {
  EventLoopDelayP99: { unit: "Seconds", description: "99th percentile event-loop delay in this process over the interval." },
  EventLoopDelayMax: { unit: "Seconds", description: "Longest event-loop delay in this process over the interval." },
  DbPoolWaitP95: { unit: "Seconds", description: "95th percentile wait for a pooled database connection over the interval." },
  DbPoolInUseMax: { unit: "Count", description: "Most pooled connections checked out at once (sampled every second)." },
  DbPoolWaitingMax: { unit: "Count", description: "Most callers queued for a pooled connection at once (sampled every second)." },
} as const

export type RuntimeRole = "api" | "worker" | "all"

export type PoolStats = { readonly total: number; readonly idle: number; readonly waiting: number }

const RESERVOIR = 2000
const DEPLOYMENT = /^[A-Za-z0-9._-]{1,64}$/u

let poolStats: (() => PoolStats) | undefined
let waitSamples: number[] = []
let waitSeen = 0
let gauges: { readonly loop: Gauge; readonly pool: Gauge } | undefined
let loopHistogram: IntervalHistogram | undefined
// `/metrics` keeps its own histogram, reset on every scrape and independent of the EMF interval, so the gauge means
// "since the last scrape".
let scrapeHistogram: IntervalHistogram | undefined

/**
 * Registered once by `db-pg.ts` when the pool is created. Only the last registered pool counts; the runtime has one.
 */
export function registerPoolStats(read: () => PoolStats): void {
  poolStats = read
}

/**
 * Called on every connection acquisition (`db-pg.ts`): keeps samples for this interval's p95. Reservoir sampling bounds
 * the memory.
 */
export function recordPoolWaitSample(seconds: number): void {
  waitSeen += 1
  if (waitSamples.length < RESERVOIR) {
    waitSamples.push(seconds)
    return
  }
  const slot = Math.floor(Math.random() * waitSeen)
  if (slot < RESERVOIR) waitSamples[slot] = seconds
}

function ensureLoopHistogram(): IntervalHistogram {
  if (loopHistogram === undefined) {
    loopHistogram = monitorEventLoopDelay({ resolution: 20 })
    loopHistogram.enable()
  }
  return loopHistogram
}

export function enableRuntimeGauges(): void {
  if (scrapeHistogram === undefined) {
    scrapeHistogram = monitorEventLoopDelay({ resolution: 20 })
    scrapeHistogram.enable()
  }
  gauges ??= {
    loop: gauge("mirabase_event_loop_delay_seconds", "Event-loop delay of this process since the previous scrape.", ["quantile"]),
    pool: gauge("mirabase_db_pool_clients", "Pooled database connections by state, and callers waiting for one.", ["state"]),
  }
}

/** Call before rendering `/metrics`: writes the current values to the gauges. Does nothing when disabled. */
export function refreshRuntimeGauges(): void {
  if (gauges === undefined || scrapeHistogram === undefined) return
  gauges.loop.set({ quantile: "0.99" }, scrapeHistogram.count > 0 ? scrapeHistogram.percentile(99) / 1e9 : 0)
  gauges.loop.set({ quantile: "max" }, scrapeHistogram.count > 0 ? scrapeHistogram.max / 1e9 : 0)
  scrapeHistogram.reset()
  const stats = poolStats?.()
  if (stats !== undefined) {
    gauges.pool.set({ state: "in_use" }, stats.total - stats.idle)
    gauges.pool.set({ state: "idle" }, stats.idle)
    gauges.pool.set({ state: "waiting" }, stats.waiting)
  }
}

export type RuntimeMetricsConfig = { readonly deployment: string; readonly role: RuntimeRole; readonly intervalMs: number }

type Env = Readonly<Record<string, string | undefined>>

export function resolveRuntimeMetricsConfig(env: Env, role: RuntimeRole): RuntimeMetricsConfig | undefined {
  const raw = env["MIRABASE_RUNTIME_METRICS_EMF"]?.trim() ?? ""
  if (raw !== "" && raw !== "on" && raw !== "off") throw new Error(`MIRABASE_RUNTIME_METRICS_EMF=${raw} is invalid; expected on or off`)
  if (raw !== "on") return undefined
  const deployment = env["MIRABASE_METRICS_DEPLOYMENT"]?.trim() ?? ""
  if (deployment === "") throw new Error("MIRABASE_RUNTIME_METRICS_EMF=on requires MIRABASE_METRICS_DEPLOYMENT (the value of the Deployment dimension)")
  if (!DEPLOYMENT.test(deployment)) throw new Error("MIRABASE_METRICS_DEPLOYMENT must be 1 to 64 letters, digits, dots, underscores or hyphens")
  return { deployment, role, intervalMs: 60_000 }
}

function p95(samples: readonly number[]): number {
  if (samples.length === 0) return Number.NaN
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))] ?? Number.NaN
}

/** Starts the periodic EMF output. The returned `stop` emits the last interval. */
export function startRuntimeMetrics(
  config: RuntimeMetricsConfig,
  options: { readonly sink?: EmfSink; readonly now?: () => number } = {},
): { emit(): void; stop(): void } {
  const sink = options.sink ?? stdoutEmfSink
  const now = options.now ?? Date.now
  const loop = ensureLoopHistogram()
  let inUseMax = 0
  let waitingMax = 0
  const sample = (): void => {
    const stats = poolStats?.()
    if (stats === undefined) return
    inUseMax = Math.max(inUseMax, stats.total - stats.idle)
    waitingMax = Math.max(waitingMax, stats.waiting)
  }
  sample()
  const sampler = setInterval(sample, 1000)
  sampler.unref?.()
  const emit = (): void => {
    sample()
    const waits = waitSamples
    waitSamples = []
    waitSeen = 0
    const line = emfLine({
      namespace: RUNTIME_METRIC_NAMESPACE,
      timestamp: now(),
      dimensions: { Deployment: config.deployment, Role: config.role },
      metrics: [
        { name: "EventLoopDelayP99", unit: "Seconds", value: loop.count > 0 ? loop.percentile(99) / 1e9 : Number.NaN },
        { name: "EventLoopDelayMax", unit: "Seconds", value: loop.count > 0 ? loop.max / 1e9 : Number.NaN },
        { name: "DbPoolWaitP95", unit: "Seconds", value: p95(waits) },
        { name: "DbPoolInUseMax", unit: "Count", value: poolStats === undefined ? Number.NaN : inUseMax },
        { name: "DbPoolWaitingMax", unit: "Count", value: poolStats === undefined ? Number.NaN : waitingMax },
      ],
    })
    loop.reset()
    inUseMax = 0
    waitingMax = 0
    if (line !== undefined) sink(line)
  }
  const timer = setInterval(() => {
    try {
      emit()
    } catch (error) {
      log.error("runtime_metrics.emit_failed", undefined, error)
    }
  }, config.intervalMs)
  timer.unref?.()
  log.info("runtime_metrics.enabled", { deployment: config.deployment, role: config.role })
  return {
    emit,
    stop() {
      clearInterval(timer)
      clearInterval(sampler)
      emit()
    },
  }
}

export function resetRuntimeMetricsForTests(): void {
  poolStats = undefined
  waitSamples = []
  waitSeen = 0
  gauges = undefined
  loopHistogram?.disable()
  loopHistogram = undefined
  scrapeHistogram?.disable()
  scrapeHistogram = undefined
}
