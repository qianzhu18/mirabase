import { histogram, type Histogram } from "./metrics.js"

/**
 * Time spent waiting for the pool to hand out a connection before a statement or transaction starts. No labels. This
 * wait is not part of any statement's duration. Buckets are finer than those for request latency: the normal value is
 * tens of microseconds.
 *
 * Registered on demand, not in `metric-defs.ts`, because that list emits HELP/TYPE even for metrics without
 * observations. Until `enableDbPoolWaitMetric()` is called, `observeDbPoolWait` does nothing.
 */
let poolWait: Histogram | undefined

export function enableDbPoolWaitMetric(): void {
  poolWait ??= histogram(
    "mirabase_db_pool_wait_seconds",
    "Time spent waiting for a pooled database connection before a statement or transaction starts.",
    [],
    [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  )
}

export function observeDbPoolWait(seconds: number): void {
  poolWait?.observe({}, seconds)
}
