import { log } from "../observability/logger.js"
import { gauge, type Gauge } from "../observability/metrics.js"
import { stagesByName, type QueueSnapshot } from "./queue-snapshot.js"
import { JOB_STAGES } from "./types.js"

/**
 * Queue depth on `/metrics`.
 *
 * The whole-queue figures (how much is waiting, how old the oldest job is, how much is stuck) were only written as EMF
 * to standard output, which needs CloudWatch. A self-hosted deployment scrapes `/metrics`, where the queue did not
 * appear at all, so there was nothing to alert on when ingestion backed up.
 *
 * These gauges carry the same numbers as the `cluster` metrics of `queue-metrics.ts`, from the same snapshot
 * (`queue-snapshot.ts`). Every worker process reads the whole queue and reports the same values: aggregate with `max`,
 * never `sum`. A process without a worker pool (a pure API replica) does not read the queue and exposes no series.
 *
 * Labels are bounded: `stage` is the 11 job stages plus `other`, `state` is the five below (60 series), `kind` three.
 *
 * Registered on first use, not at module load, so a process that never starts them does not list them.
 */
export const QUEUE_GAUGE_STATES = ["due", "delayed", "paused", "running", "stuck"] as const
export type QueueGaugeState = (typeof QUEUE_GAUGE_STATES)[number]

const STAGES: readonly string[] = [...JOB_STAGES, "other"]

type QueueGauges = {
  readonly jobs: Gauge
  readonly oldest: Gauge
  readonly workers: Gauge
  readonly updated: Gauge
}

let gauges: QueueGauges | undefined

function queueGauges(): QueueGauges {
  gauges ??= {
    jobs: gauge(
      "mirabase_queue_jobs",
      "Jobs in the queue by stage and state: due (waiting for a worker now), delayed (retry backoff or pacing), paused (tenant paused by an operator), running, stuck (lease expired or attempts used up while queued). Whole-queue value reported by every worker process; aggregate with max.",
      ["stage", "state"],
    ),
    oldest: gauge(
      "mirabase_queue_oldest_due_age_seconds",
      "How long the oldest due job of a stage has been runnable. Whole-queue value; aggregate with max.",
      ["stage"],
    ),
    workers: gauge(
      "mirabase_queue_workers",
      "Worker fleet seen in the last 45 seconds: processes, slots (capacity) and busy slots. Whole-queue value; aggregate with max.",
      ["kind"],
    ),
    updated: gauge(
      "mirabase_queue_snapshot_timestamp_seconds",
      "Unix time of the queue snapshot behind the mirabase_queue_* gauges. A value that stops advancing means they are stale.",
    ),
  }
  return gauges
}

/**
 * Overwrites every series from one snapshot. Stages without rows are set to 0: a gauge that keeps its last value would
 * show a backlog that has been worked off.
 */
export function publishQueueGauges(snapshot: QueueSnapshot): void {
  const target = queueGauges()
  const byStage = new Map(stagesByName(snapshot.stages).map((stage) => [stage.stage as string, stage]))
  for (const stage of STAGES) {
    const depth = byStage.get(stage)
    const values: Record<QueueGaugeState, number> = {
      due: depth?.due ?? 0,
      delayed: depth?.delayed ?? 0,
      paused: depth?.paused ?? 0,
      running: depth?.running ?? 0,
      stuck: (depth?.leaseExpired ?? 0) + (depth?.stranded ?? 0),
    }
    for (const state of QUEUE_GAUGE_STATES) target.jobs.set({ stage, state }, values[state])
    target.oldest.set({ stage }, depth?.oldestDueSeconds ?? 0)
  }
  target.workers.set({ kind: "processes" }, snapshot.fleet.processes)
  target.workers.set({ kind: "slots" }, snapshot.fleet.slots)
  target.workers.set({ kind: "busy" }, snapshot.fleet.busy)
  const at = Date.parse(snapshot.at)
  target.updated.set({}, Number.isFinite(at) ? Math.floor(at / 1000) : Math.floor(Date.now() / 1000))
}

/** One snapshot a minute costs one aggregate over the active jobs, the same query the EMF emitter runs. */
export const QUEUE_GAUGE_INTERVAL_MS = 60_000

/**
 * Refreshes the gauges on a timer, once at start and then every `intervalMs`. Rounds do not overlap; a failed round is
 * logged and the next one tries again (the timestamp gauge shows the gap).
 */
export function startQueueGauges(options: {
  readonly snapshot: () => Promise<QueueSnapshot>
  readonly intervalMs?: number
}): { refresh(): Promise<void>; stop(): Promise<void> } {
  let inFlight: Promise<void> | undefined
  let stopped = false
  const refresh = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    inFlight ??= options.snapshot()
      .then(publishQueueGauges)
      .catch((error: unknown) => log.warn("queue_gauges.refresh_failed", undefined, error))
      .finally(() => { inFlight = undefined })
    return inFlight
  }
  void refresh()
  const timer = setInterval(() => void refresh(), options.intervalMs ?? QUEUE_GAUGE_INTERVAL_MS)
  timer.unref?.()
  return {
    refresh,
    async stop(): Promise<void> {
      stopped = true
      clearInterval(timer)
      await inFlight
    },
  }
}
