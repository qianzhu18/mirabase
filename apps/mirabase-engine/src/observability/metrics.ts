import { log } from "./logger.js"

/**
 * Metric registry: bounded-cardinality counters, gauges and histograms with Prometheus text export.
 *
 * Hand-written because no client library bounds the number of label combinations; the cap (`MAX_SERIES_PER_METRIC`) is
 * the reason this module exists. The export format is Prometheus text (`text/plain; version=0.0.4`).
 */

/**
 * Maximum number of label value sets per metric.
 *
 * An alarm line rather than a theoretical bound: every label is a finite enumeration, so normal operation never reaches
 * it. Beyond it, series fold into `__overflow__` and an error is logged.
 */
export const MAX_SERIES_PER_METRIC = 200
export const OVERFLOW_LABEL = "__overflow__"

export type LabelValues = Readonly<Record<string, string>>

type Series = {
  readonly labels: LabelValues
  value: number
  /** Histograms only: cumulative count per bucket, in `buckets` order. */
  readonly bucketCounts: number[]
  sum: number
  count: number
}

type Metric = {
  readonly name: string
  readonly help: string
  readonly kind: "counter" | "gauge" | "histogram"
  readonly labelNames: readonly string[]
  readonly buckets: readonly number[]
  readonly series: Map<string, Series>
  cappedReported: boolean
}

const registry = new Map<string, Metric>()

function seriesKey(labelNames: readonly string[], labels: LabelValues): string {
  return labelNames.map((name) => labels[name] ?? "").join("\u0000")
}

function newSeries(metric: Metric, labels: LabelValues): Series {
  return {
    labels: Object.fromEntries(metric.labelNames.map((name) => [name, labels[name] ?? ""])),
    value: 0,
    bucketCounts: metric.buckets.map(() => 0),
    sum: 0,
    count: 0,
  }
}

function resolveSeries(metric: Metric, labels: LabelValues): Series {
  const key = seriesKey(metric.labelNames, labels)
  const existing = metric.series.get(key)
  if (existing !== undefined) return existing
  if (metric.series.size >= MAX_SERIES_PER_METRIC) {
    // The overflow series takes a slot too, so the real bound is MAX + 1, still a constant.
    const overflowLabels: LabelValues = Object.fromEntries(metric.labelNames.map((name) => [name, OVERFLOW_LABEL]))
    const overflowKey = seriesKey(metric.labelNames, overflowLabels)
    const overflow = metric.series.get(overflowKey)
    if (overflow !== undefined) return overflow
    if (!metric.cappedReported) {
      metric.cappedReported = true
      log.error("metrics.cardinality_capped", { metric: metric.name, limit: MAX_SERIES_PER_METRIC })
    }
    const folded = newSeries(metric, overflowLabels)
    metric.series.set(overflowKey, folded)
    return folded
  }
  const created = newSeries(metric, labels)
  metric.series.set(key, created)
  return created
}

function define(
  name: string,
  help: string,
  kind: Metric["kind"],
  labelNames: readonly string[],
  buckets: readonly number[],
): Metric {
  const existing = registry.get(name)
  if (existing !== undefined) return existing
  const metric: Metric = {
    name,
    help,
    kind,
    labelNames,
    buckets,
    series: new Map<string, Series>(),
    cappedReported: false,
  }
  registry.set(name, metric)
  return metric
}

export type Counter = { inc(labels?: LabelValues, amount?: number): void }
export type Gauge = { set(labels: LabelValues, value: number): void }
export type Histogram = { observe(labels: LabelValues, value: number): void }

export function counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
  const metric = define(name, help, "counter", labelNames, [])
  return {
    inc(labels: LabelValues = {}, amount = 1): void {
      resolveSeries(metric, labels).value += amount
    },
  }
}

/**
 * A value that goes up and down (Prometheus `gauge`). It shares storage and the cardinality cap with counters.
 *
 * Only `set` is offered on purpose: every gauge here is measured by one background scan and overwritten as a whole.
 * With inc/dec, a single missed decrement would leave the gauge wrong forever.
 */
export function gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
  const metric = define(name, help, "gauge", labelNames, [])
  return {
    set(labels: LabelValues, value: number): void {
      resolveSeries(metric, labels).value = value
    },
  }
}

/** Duration buckets in seconds, covering 5 ms to 30 s. */
export const DURATION_BUCKETS_SECONDS = [0.005, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const

export function histogram(
  name: string,
  help: string,
  labelNames: readonly string[] = [],
  buckets: readonly number[] = DURATION_BUCKETS_SECONDS,
): Histogram {
  const metric = define(name, help, "histogram", labelNames, buckets)
  return {
    observe(labels: LabelValues, value: number): void {
      const series = resolveSeries(metric, labels)
      series.sum += value
      series.count += 1
      metric.buckets.forEach((bound, index) => {
        if (value <= bound) {
          const current = series.bucketCounts[index] ?? 0
          series.bucketCounts[index] = current + 1
        }
      })
    },
  }
}

// Label values are quoted strings: backslash, quote and newline must be escaped, or one value could change how the
// whole scrape parses.
function escapeLabelValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")
}

function renderLabels(labels: LabelValues, extra?: readonly [string, string]): string {
  const pairs = Object.entries(labels).map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
  if (extra !== undefined) pairs.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`)
  return pairs.length === 0 ? "" : `{${pairs.join(",")}}`
}

function renderCounter(metric: Metric): string[] {
  return [...metric.series.values()].map((series) => `${metric.name}${renderLabels(series.labels)} ${series.value}`)
}

function renderHistogram(metric: Metric): string[] {
  const lines: string[] = []
  for (const series of metric.series.values()) {
    metric.buckets.forEach((bound, index) => {
      lines.push(`${metric.name}_bucket${renderLabels(series.labels, ["le", String(bound)])} ${series.bucketCounts[index] ?? 0}`)
    })
    lines.push(`${metric.name}_bucket${renderLabels(series.labels, ["le", "+Inf"])} ${series.count}`)
    lines.push(`${metric.name}_sum${renderLabels(series.labels)} ${series.sum}`)
    lines.push(`${metric.name}_count${renderLabels(series.labels)} ${series.count}`)
  }
  return lines
}

/** Prometheus text export. Metrics without observations still appear (HELP/TYPE only). */
export function renderPrometheus(): string {
  const lines: string[] = []
  for (const metric of [...registry.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push(`# HELP ${metric.name} ${metric.help}`)
    lines.push(`# TYPE ${metric.name} ${metric.kind}`)
    lines.push(...(metric.kind === "histogram" ? renderHistogram(metric) : renderCounter(metric)))
  }
  return `${lines.join("\n")}\n`
}

export function resetMetrics(): void {
  for (const metric of registry.values()) {
    metric.series.clear()
    metric.cappedReported = false
  }
}
