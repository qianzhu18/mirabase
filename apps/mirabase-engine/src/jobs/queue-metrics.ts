import { emfLine, stdoutEmfSink, type EmfMetric, type EmfRecord, type EmfSink, type EmfUnit } from "../observability/emf.js"
import { log } from "../observability/logger.js"
import { drainProviderCallTally } from "../observability/provider-call-tally.js"
import { QUEUE_LANES, type QueueLane } from "./queue-lanes.js"
import { stagesByName, type QueueSnapshot } from "./queue-snapshot.js"
import { queueStats, type IntervalSnapshot, type QueueStats, type StageCounters } from "./queue-stats.js"

/**
 * Names, units and definitions of the queue metrics. This is a stable public interface: infrastructure alarms and
 * autoscaling use these names. The "Metrics" section of `docs/queue-operations.md` copies this table, so a rename must
 * change both and be noted in the CHANGELOG.
 *
 * There are two sources, aggregated differently:
 * - `cluster`: facts about the whole queue, read from the database once per period by each worker process
 *   (`queue-snapshot.ts`). All worker processes report the same number, so aggregate with Maximum or Average in
 *   CloudWatch, never Sum.
 * - `process`: the increment or state of this process for the period (`queue-stats.ts`). Aggregate with Sum for the
 *   total over all processes.
 */
export const QUEUE_METRIC_NAMESPACE = "Mirabase/Queue"

/**
 * The metrics agreed with infrastructure for autoscaling. Do not change any name, unit or dimension:
 * - `Mirabase/Jobs`: `QueueBacklog` (Count; queued jobs that can be claimed now: due, tenant not paused, distill
 *   excluded), `QueueBacklogPerWorker` (Count; `QueueBacklog` divided by the worker processes seen in the last 45
 *   seconds, at least 1) and `OldestQueuedJobAgeSeconds` (Seconds; how long the oldest of those jobs has been
 *   runnable). Each worker process reads them from the database once per period and all report the same number (use
 *   Maximum or Average).
 * - `Mirabase/Providers`: `ProviderCalls` and `ProviderErrors` (Count; external model calls and failures of this
 *   process in the period; use Sum).
 * Each has the single dimension `Deployment` (`MIRABASE_METRICS_DEPLOYMENT`). Finer dimensions exist only in
 * `Mirabase/Queue`.
 */
export const JOBS_METRIC_NAMESPACE = "Mirabase/Jobs"
export const PROVIDERS_METRIC_NAMESPACE = "Mirabase/Providers"

export const CONTRACT_METRICS = {
  QueueBacklog: { namespace: JOBS_METRIC_NAMESPACE, unit: "Count" },
  QueueBacklogPerWorker: { namespace: JOBS_METRIC_NAMESPACE, unit: "Count" },
  OldestQueuedJobAgeSeconds: { namespace: JOBS_METRIC_NAMESPACE, unit: "Seconds" },
  ProviderCalls: { namespace: PROVIDERS_METRIC_NAMESPACE, unit: "Count" },
  ProviderErrors: { namespace: PROVIDERS_METRIC_NAMESPACE, unit: "Count" },
} as const satisfies Record<string, { readonly namespace: string; readonly unit: EmfUnit }>

/**
 * Tenant deletion progress in `Mirabase/Tenants`: `TenantDeletionsPending` (Count; tenants being deleted and not
 * finished) and `OldestTenantDeletionAgeSeconds` (Seconds; age of the oldest of them). The only dimension is
 * `Deployment`. Each worker process reads them from the database once per period and all report the same number (use
 * Maximum). Deletion normally finishes within seconds and both are 0; an age that stays above a few minutes means an
 * account was closed but cannot be deleted (see `tenant_deletion.failed` in the logs and
 * `GET /v2/operator/developer-accounts?status=closing`).
 * Emitted in both the `contract` and `on` modes, because alarms read them.
 */
export const TENANTS_METRIC_NAMESPACE = "Mirabase/Tenants"

export const TENANT_DELETION_METRICS = {
  TenantDeletionsPending: { namespace: TENANTS_METRIC_NAMESPACE, unit: "Count" },
  OldestTenantDeletionAgeSeconds: { namespace: TENANTS_METRIC_NAMESPACE, unit: "Seconds" },
} as const satisfies Record<string, { readonly namespace: string; readonly unit: EmfUnit }>

/**
 * Emits nothing when the snapshot lacks this field (receiving and retrieval processes do not read the database, or the
 * snapshot is built by hand).
 */
export function tenantDeletionRecords(snapshot: QueueSnapshot | undefined, deployment: string, timestamp: number): EmfRecord[] {
  const deletions = snapshot?.tenantDeletions
  if (deletions === undefined) return []
  return [{
    namespace: TENANTS_METRIC_NAMESPACE, timestamp, dimensions: { Deployment: deployment },
    metrics: [
      { name: "TenantDeletionsPending", unit: TENANT_DELETION_METRICS.TenantDeletionsPending.unit, value: deletions.pending },
      { name: "OldestTenantDeletionAgeSeconds", unit: TENANT_DELETION_METRICS.OldestTenantDeletionAgeSeconds.unit, value: deletions.oldestSeconds },
    ],
  }]
}

/**
 * Deployment-wide model spend in `Mirabase/Costs`: `ModelSpendMicroUsd` (Count; millionths of a US dollar, at list price
 * from `costs/price-table.ts`, `FALLBACK_PRICES` for unlisted models) of the external model calls this process made in
 * the period, every plan and tenant together. Use Sum. The only dimension is `Deployment`. Emitted in both the
 * `contract` and `on` modes, because the daily spend alarm reads it (`ModelSpendDailyAlarm` in the developer stack).
 * Usage the provider did not report, which settlement charges at the reservation's estimate, is not in it.
 */
export const COSTS_METRIC_NAMESPACE = "Mirabase/Costs"

export const COST_METRICS = {
  ModelSpendMicroUsd: { namespace: COSTS_METRIC_NAMESPACE, unit: "Count" },
} as const satisfies Record<string, { readonly namespace: string; readonly unit: EmfUnit }>

/** Emits nothing when the tally has no spend figure (a test tally that predates it). Zero is emitted. */
export function costRecords(spendMicroUsd: number | undefined, deployment: string, timestamp: number): EmfRecord[] {
  if (spendMicroUsd === undefined) return []
  return [{
    namespace: COSTS_METRIC_NAMESPACE, timestamp, dimensions: { Deployment: deployment },
    metrics: [{ name: "ModelSpendMicroUsd", unit: COST_METRICS.ModelSpendMicroUsd.unit, value: Math.round(spendMicroUsd) }],
  }]
}

export type QueueMetricSource = "cluster" | "process"
export type QueueMetricDimension = "Deployment" | "Stage" | "Lane"

export type QueueMetricDefinition = {
  readonly unit: EmfUnit
  readonly source: QueueMetricSource
  readonly by: readonly ("Stage" | "Lane")[]
  readonly description: string
}

export const QUEUE_METRICS = {
  QueueDepth: { unit: "Count", source: "cluster", by: ["Stage", "Lane"], description: "Jobs due now and waiting for a worker (run_after has passed), excluding paused tenants." },
  QueueDelayed: { unit: "Count", source: "cluster", by: ["Stage"], description: "Queued jobs not due yet: retry backoff, distill pacing, operator defer." },
  QueuePaused: { unit: "Count", source: "cluster", by: [], description: "Queued jobs of tenants an operator paused." },
  QueueRunning: { unit: "Count", source: "cluster", by: ["Stage", "Lane"], description: "Jobs claimed by a worker right now." },
  QueueOldestAge: { unit: "Seconds", source: "cluster", by: ["Stage", "Lane"], description: "How long the oldest due job has been runnable (since max(created_at, run_after))." },
  QueueStuck: { unit: "Count", source: "cluster", by: [], description: "Running jobs whose lease expired and are waiting to be reclaimed, plus queued jobs that ran out of attempts." },
  QueueBacklogPerWorker: { unit: "Count", source: "cluster", by: ["Lane"], description: "Runnable jobs (due, tenant not paused, except distill, which waits for its own global cap) divided by live worker processes (at least 1). The same figure as Mirabase/Jobs QueueBacklogPerWorker; here also per lane." },
  SlotShare: { unit: "Percent", source: "cluster", by: ["Stage", "Lane"], description: "Share of all live worker slots running this stage or lane. 100 for the background lane means post-publish model work holds every slot." },
  WorkerProcesses: { unit: "Count", source: "cluster", by: [], description: "Worker processes that reported in the last 45 seconds." },
  WorkerSlots: { unit: "Count", source: "cluster", by: [], description: "Worker slots (MIRABASE_WORKERS) summed over live worker processes: the capacity." },
  WorkerUtilization: { unit: "Percent", source: "cluster", by: [], description: "Running jobs divided by worker slots." },
  JobsClaimed: { unit: "Count", source: "process", by: ["Stage"], description: "Jobs claimed by this process in the interval." },
  JobsSucceeded: { unit: "Count", source: "process", by: ["Stage"], description: "Jobs that finished successfully in the interval." },
  JobsRetried: { unit: "Count", source: "process", by: ["Stage"], description: "Failures that went back to the queue for another attempt." },
  JobsFailed: { unit: "Count", source: "process", by: ["Stage"], description: "Terminal failures: attempts used up or a permanent error." },
  JobsDead: { unit: "Count", source: "process", by: ["Stage"], description: "Jobs dead-lettered by the watchdog (dead_reason set)." },
  JobsReclaimed: { unit: "Count", source: "process", by: ["Stage"], description: "Expired leases put back on the queue: a worker died or stalled mid-job." },
  JobDuration: { unit: "Seconds", source: "process", by: ["Stage"], description: "Claim-to-finish time of jobs finished in the interval (raw samples, up to 100 per stage; use p50/p95 statistics)." },
  ProviderThrottled: { unit: "Count", source: "process", by: ["Stage"], description: "Job failures caused by an upstream model or recognition provider's rate limit (429)." },
  ProviderTimeouts: { unit: "Count", source: "process", by: ["Stage"], description: "Job failures caused by an upstream provider timing out." },
  ProviderUnavailable: { unit: "Count", source: "process", by: ["Stage"], description: "Job failures caused by an upstream 5xx or a network error." },
  ProcessSlots: { unit: "Count", source: "process", by: [], description: "Worker slots in this process." },
  ProcessUtilization: { unit: "Percent", source: "process", by: [], description: "Time-weighted share of this process's slots that ran a job during the interval." },
  QueueBackpressureRejections: { unit: "Count", source: "process", by: [], description: "Write requests refused with 429 ingest_backlog because the tenant's queue was at its cap." },
} as const satisfies Record<string, QueueMetricDefinition>

export type QueueMetricName = keyof typeof QUEUE_METRICS

/**
 * Stages left out of the autoscaling signal. Distill has its own global concurrency limit (`ingest/stage-distill.ts`),
 * so more workers do not speed it up.
 */
const NOT_SCALABLE_STAGES: ReadonlySet<string> = new Set(["distill"])

export type MetricPoint = {
  readonly name: QueueMetricName
  readonly unit: EmfUnit
  readonly dimensions: Readonly<Record<string, string>>
  readonly value: number | readonly number[]
}

function point(name: QueueMetricName, dimensions: Readonly<Record<string, string>>, value: number | readonly number[]): MetricPoint {
  return { name, unit: QUEUE_METRICS[name].unit, dimensions, value }
}

function percent(part: number, whole: number): number {
  return whole <= 0 ? 0 : Math.round((part / whole) * 1000) / 10
}

/**
 * Computes the cluster-wide metrics from the database snapshot. The operator API (`queue-view.ts`) returns the same
 * values.
 */
export function clusterMetricPoints(snapshot: QueueSnapshot, deployment: string): MetricPoint[] {
  const base = { Deployment: deployment }
  const sum = (pick: (stage: QueueSnapshot["stages"][number]) => number, lane?: QueueLane): number =>
    snapshot.stages.filter((stage) => lane === undefined || stage.lane === lane).reduce((total, stage) => total + pick(stage), 0)
  const oldest = (lane?: QueueLane): number => Math.max(0, ...snapshot.stages
    .filter((stage) => lane === undefined || stage.lane === lane).map((stage) => stage.oldestDueSeconds ?? 0))
  const slots = snapshot.fleet.slots
  const workers = Math.max(1, snapshot.fleet.processes)
  const scalable = (lane?: QueueLane): number => sum((stage) => (NOT_SCALABLE_STAGES.has(stage.stage) ? 0 : stage.due), lane)
  const running = sum((stage) => stage.running)
  const points: MetricPoint[] = [
    point("QueueDepth", base, sum((stage) => stage.due)),
    point("QueueDelayed", base, sum((stage) => stage.delayed)),
    point("QueuePaused", base, sum((stage) => stage.paused)),
    point("QueueRunning", base, running),
    point("QueueOldestAge", base, oldest()),
    point("QueueStuck", base, sum((stage) => stage.leaseExpired + stage.stranded)),
    point("QueueBacklogPerWorker", base, Math.round((scalable() / workers) * 100) / 100),
    point("WorkerProcesses", base, snapshot.fleet.processes),
    point("WorkerSlots", base, slots),
    point("WorkerUtilization", base, percent(running, slots)),
  ]
  for (const lane of QUEUE_LANES) {
    const dims = { ...base, Lane: lane }
    points.push(
      point("QueueDepth", dims, sum((stage) => stage.due, lane)),
      point("QueueRunning", dims, sum((stage) => stage.running, lane)),
      point("QueueOldestAge", dims, oldest(lane)),
      point("QueueBacklogPerWorker", dims, Math.round((scalable(lane) / workers) * 100) / 100),
      point("SlotShare", dims, percent(sum((stage) => stage.running, lane), slots)),
    )
  }
  for (const stage of stagesByName(snapshot.stages)) {
    const dims = { ...base, Stage: stage.stage }
    points.push(
      point("QueueDepth", dims, stage.due),
      point("QueueDelayed", dims, stage.delayed),
      point("QueueRunning", dims, stage.running),
      point("QueueOldestAge", dims, stage.oldestDueSeconds ?? 0),
      point("SlotShare", dims, percent(stage.running, slots)),
    )
  }
  return points
}

type NumericCounter = Exclude<keyof StageCounters, "durationBuckets">

const PROCESS_STAGE_COUNTERS: readonly [QueueMetricName, NumericCounter][] = [
  ["JobsClaimed", "claimed"],
  ["JobsSucceeded", "succeeded"],
  ["JobsRetried", "retried"],
  ["JobsFailed", "failed"],
  ["JobsDead", "dead"],
  ["JobsReclaimed", "reclaimed"],
  ["ProviderThrottled", "throttled"],
  ["ProviderTimeouts", "timeouts"],
  ["ProviderUnavailable", "unavailable"],
]

export function processMetricPoints(interval: IntervalSnapshot, deployment: string): MetricPoint[] {
  const base = { Deployment: deployment }
  const points: MetricPoint[] = []
  for (const [name, field] of PROCESS_STAGE_COUNTERS) {
    let total = 0
    for (const [stage, counters] of interval.stages) {
      const value = counters[field]
      total += value
      if (value > 0) points.push(point(name, { ...base, Stage: stage }, value))
    }
    points.push(point(name, base, total))
  }
  for (const [stage, samples] of interval.samples) points.push(point("JobDuration", { ...base, Stage: stage }, samples))
  if (interval.slots > 0) {
    points.push(point("ProcessSlots", base, interval.slots))
    points.push(point("ProcessUtilization", base, percent(interval.averageBusy, interval.slots)))
  }
  points.push(point("QueueBackpressureRejections", base, interval.backpressureRejections))
  return points
}

export function emfRecords(points: readonly MetricPoint[], timestamp: number): EmfRecord[] {
  const groups = new Map<string, { dimensions: Readonly<Record<string, string>>; metrics: EmfMetric[] }>()
  for (const item of points) {
    const key = JSON.stringify(Object.entries(item.dimensions).sort(([a], [b]) => a.localeCompare(b)))
    const group = groups.get(key) ?? { dimensions: item.dimensions, metrics: [] }
    if (!group.metrics.some((metric) => metric.name === item.name)) group.metrics.push({ name: item.name, unit: item.unit, value: item.value })
    groups.set(key, group)
  }
  return [...groups.values()].map((group) => ({ namespace: QUEUE_METRIC_NAMESPACE, timestamp, ...group }))
}

/**
 * Returns the backlog that can be claimed now as agreed for autoscaling: due, tenant not paused (the snapshot's `due`
 * already excludes paused tenants), distill excluded.
 */
export function runnableBacklog(snapshot: QueueSnapshot): { readonly backlog: number; readonly oldestSeconds: number } {
  const stages = snapshot.stages.filter((stage) => !NOT_SCALABLE_STAGES.has(stage.stage))
  return {
    backlog: stages.reduce((sum, stage) => sum + stage.due, 0),
    oldestSeconds: Math.max(0, ...stages.filter((stage) => stage.due > 0).map((stage) => stage.oldestDueSeconds ?? 0)),
  }
}

/**
 * Returns the five agreed metrics (see `CONTRACT_METRICS`). Without a snapshot (receiving and retrieval processes) only
 * `Mirabase/Providers` is emitted.
 */
export function contractRecords(
  input: { readonly snapshot?: QueueSnapshot | undefined; readonly providers: { readonly calls: number; readonly errors: number }; readonly deployment: string },
  timestamp: number,
): EmfRecord[] {
  const dimensions = { Deployment: input.deployment }
  const records: EmfRecord[] = [{
    namespace: PROVIDERS_METRIC_NAMESPACE, timestamp, dimensions,
    metrics: [
      { name: "ProviderCalls", unit: CONTRACT_METRICS.ProviderCalls.unit, value: input.providers.calls },
      { name: "ProviderErrors", unit: CONTRACT_METRICS.ProviderErrors.unit, value: input.providers.errors },
    ],
  }]
  if (input.snapshot !== undefined) {
    const { backlog, oldestSeconds } = runnableBacklog(input.snapshot)
    const workers = Math.max(1, input.snapshot.fleet.processes)
    records.unshift({
      namespace: JOBS_METRIC_NAMESPACE, timestamp, dimensions,
      metrics: [
        { name: "QueueBacklog", unit: CONTRACT_METRICS.QueueBacklog.unit, value: backlog },
        { name: "QueueBacklogPerWorker", unit: CONTRACT_METRICS.QueueBacklogPerWorker.unit, value: Math.round((backlog / workers) * 100) / 100 },
        { name: "OldestQueuedJobAgeSeconds", unit: CONTRACT_METRICS.OldestQueuedJobAgeSeconds.unit, value: oldestSeconds },
      ],
    })
  }
  return records
}

type Env = Readonly<Record<string, string | undefined>>

export type QueueMetricsConfig = {
  readonly intervalMs: number
  readonly deployment: string
  /**
   * `true` emits only the five agreed metrics (`CONTRACT_METRICS`) and not `Mirabase/Queue`. Unset emits everything.
   */
  readonly contractOnly?: true
}

const DEPLOYMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

/**
 * Reads the metric settings from the environment. Invalid values fail at startup.
 *
 * `MIRABASE_METRICS_DEPLOYMENT`: value of the `Deployment` dimension; setting it turns the metrics on.
 * `MIRABASE_QUEUE_METRICS_EMF`: `on` or `off` forces the switch (`on` without a deployment name is an error).
 * `contract` emits only the five agreed metrics, with the same names, units, dimensions and period as `on`, and skips
 * the per-stage and per-lane `Mirabase/Queue`, whose many metric and dimension combinations are billed individually by
 * CloudWatch. `contract` also needs a deployment name.
 * `MIRABASE_QUEUE_METRICS_INTERVAL_SECONDS`: 10 to 60, default 60.
 */
export function resolveQueueMetricsConfig(env: Env): QueueMetricsConfig | undefined {
  const deployment = env["MIRABASE_METRICS_DEPLOYMENT"]?.trim() ?? ""
  const raw = env["MIRABASE_QUEUE_METRICS_EMF"]?.trim() ?? ""
  if (raw !== "" && raw !== "on" && raw !== "off" && raw !== "contract") {
    throw new Error(`MIRABASE_QUEUE_METRICS_EMF=${raw} is invalid; expected on or off (or contract: only the five agreed metrics)`)
  }
  if (raw === "off" || (raw === "" && deployment === "")) return undefined
  if (deployment === "") throw new Error(`MIRABASE_QUEUE_METRICS_EMF=${raw} requires MIRABASE_METRICS_DEPLOYMENT (the value of the Deployment dimension)`)
  if (!DEPLOYMENT.test(deployment)) throw new Error("MIRABASE_METRICS_DEPLOYMENT must be 1 to 64 letters, digits, dots, underscores or hyphens")
  const seconds = env["MIRABASE_QUEUE_METRICS_INTERVAL_SECONDS"]?.trim()
  const interval = seconds === undefined || seconds === "" ? 60 : Number(seconds)
  if (!Number.isInteger(interval) || interval < 10 || interval > 60) {
    throw new Error(`MIRABASE_QUEUE_METRICS_INTERVAL_SECONDS=${seconds ?? ""} is invalid; expected an integer from 10 to 60`)
  }
  return { intervalMs: interval * 1000, deployment, ...(raw === "contract" ? { contractOnly: true as const } : {}) }
}

export type QueueMetricsEmitterOptions = {
  readonly config: QueueMetricsConfig
  /**
   * Only processes with a worker pool read the database for the cluster-wide queue metrics; receiving and retrieval
   * processes emit only their own.
   */
  readonly snapshot?: () => Promise<QueueSnapshot>
  readonly stats?: QueueStats
  readonly sink?: EmfSink
  readonly now?: () => number
  /** For tests. Defaults to the process counter of external calls (`provider-call-tally.ts`). */
  readonly providerTally?: () => { readonly calls: number; readonly errors: number; readonly spendMicroUsd?: number }
}

/** Starts a periodic timer. `stop` also emits the last partial period. */
export function startQueueMetricsEmitter(options: QueueMetricsEmitterOptions): { emit(): Promise<void>; stop(): Promise<void> } {
  const stats = options.stats ?? queueStats
  const sink = options.sink ?? stdoutEmfSink
  const now = options.now ?? Date.now
  let inFlight: Promise<void> | undefined
  const emit = async (): Promise<void> => {
    const deployment = options.config.deployment
    const points = processMetricPoints(stats.drainInterval(), deployment)
    const providers = (options.providerTally ?? drainProviderCallTally)()
    let snapshot: QueueSnapshot | undefined
    if (options.snapshot !== undefined) {
      try {
        snapshot = await options.snapshot()
        points.push(...clusterMetricPoints(snapshot, deployment))
      } catch (error) {
        log.error("queue_metrics.snapshot_failed", undefined, error)
      }
    }
    const timestamp = now()
    // `contract`: the process counters are still drained (otherwise they accumulate) and the snapshot is still read
    // (the agreed metrics need it); only `Mirabase/Queue` is not emitted.
    const detail = options.config.contractOnly === true ? [] : emfRecords(points, timestamp)
    const records = [
      ...contractRecords({ snapshot, providers, deployment }, timestamp),
      ...tenantDeletionRecords(snapshot, deployment, timestamp),
      ...costRecords(providers.spendMicroUsd, deployment, timestamp),
      ...detail,
    ]
    for (const record of records) {
      const line = emfLine(record)
      if (line !== undefined) sink(line)
    }
  }
  const tick = (): void => {
    if (inFlight !== undefined) return
    inFlight = emit().catch((error: unknown) => log.error("queue_metrics.emit_failed", undefined, error)).finally(() => {
      inFlight = undefined
    })
  }
  const timer = setInterval(tick, options.config.intervalMs)
  timer.unref?.()
  return {
    emit,
    async stop() {
      clearInterval(timer)
      await inFlight
    },
  }
}
