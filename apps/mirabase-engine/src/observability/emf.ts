/**
 * CloudWatch Embedded Metric Format (EMF): one JSON object per line on stdout. The log driver ships the lines and
 * CloudWatch extracts metrics from those with `_aws`; the process calls no AWS API and needs no credentials.
 *
 * Written separately from the structured log because EMF requires its object at the top level. Dimensions are finite
 * enumerations only, never the tenant.
 */

export const EMF_UNITS = ["Count", "Seconds", "Percent", "None"] as const
export type EmfUnit = (typeof EMF_UNITS)[number]

export type EmfMetric = {
  readonly name: string
  readonly unit: EmfUnit
  /** A value, or a set of raw samples (at most 100) from which CloudWatch computes percentiles. */
  readonly value: number | readonly number[]
}

export type EmfRecord = {
  readonly namespace: string
  readonly timestamp: number
  readonly dimensions: Readonly<Record<string, string>>
  readonly metrics: readonly EmfMetric[]
}

const MAX_VALUES = 100
const DIMENSION_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/u

/** Renders a record as one EMF line. Metrics without a value are omitted; returns undefined when none remain. */
export function emfLine(record: EmfRecord): string | undefined {
  const metrics = record.metrics.filter((metric) => typeof metric.value === "number"
    ? Number.isFinite(metric.value)
    : metric.value.length > 0)
  if (metrics.length === 0) return undefined
  const dimensionNames = Object.keys(record.dimensions)
  for (const name of dimensionNames) {
    if (!DIMENSION_NAME.test(name)) throw new TypeError(`EMF dimension name ${name} is not allowed`)
  }
  const body: Record<string, unknown> = {
    _aws: {
      Timestamp: Math.trunc(record.timestamp),
      CloudWatchMetrics: [{
        Namespace: record.namespace,
        Dimensions: [dimensionNames],
        Metrics: metrics.map((metric) => ({ Name: metric.name, Unit: metric.unit })),
      }],
    },
    ...record.dimensions,
  }
  for (const metric of metrics) {
    body[metric.name] = typeof metric.value === "number"
      ? metric.value
      : metric.value.filter((value) => Number.isFinite(value)).slice(0, MAX_VALUES)
  }
  return JSON.stringify(body)
}

export type EmfSink = (line: string) => void

export const stdoutEmfSink: EmfSink = (line) => {
  process.stdout.write(`${line}\n`)
}
