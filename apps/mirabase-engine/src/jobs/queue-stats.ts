import { isTransientProviderFailure, ProviderRateLimitError } from "../processing-contracts.js"
import { knownStage } from "./queue-lanes.js"

/**
 * Queue statistics of this process (`docs/queue-operations.md`). There are two readers with different windows:
 *
 * - EMF metrics (`queue-metrics.ts`) take the increment since the last read once per period (`drainInterval`). Periods
 *   do not overlap, so Sum in CloudWatch gives the total.
 * - The process report (`watchdog.ts` writes `job_worker_processes.stats`) takes a rolling window of the last 15
 *   minutes (`rollingWindow`). The operator view adds the windows of all processes for throughput and p50 / p95.
 *
 * Everything is in memory and of constant size: stages are a finite enum (`knownStage`), durations go into fixed
 * buckets, and raw EMF samples are capped at `MAX_SAMPLES` per stage and period. It reads no database and carries no
 * tenant.
 */

/** Upper bounds of the duration buckets, in seconds. The last bucket has no upper bound. */
export const DURATION_BUCKET_BOUNDS = [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1800, 3600] as const

/** CloudWatch accepts at most 100 values per metric in one EMF record. */
export const MAX_SAMPLES = 100

const ROLLING_MINUTES = 15

export type JobOutcome = "succeeded" | "failed" | "cancelled" | "lease_lost" | "not_configured"

export type ProviderErrorKind = "throttled" | "timeout" | "unavailable"

export type StageCounters = {
  claimed: number
  succeeded: number
  retried: number
  /**
   * Terminal failure: attempts used up or a permanent error (`failed` of `failLeasedJob`, or attempts used up at
   * reclaim).
   */
  failed: number
  dead: number
  cancelled: number
  leaseLost: number
  notConfigured: number
  reclaimed: number
  throttled: number
  timeouts: number
  unavailable: number
  /**
   * Duration distribution of finished jobs of any outcome, in the order of `DURATION_BUCKET_BOUNDS`; the last slot is
   * "longer".
   */
  durationBuckets: number[]
  durationSum: number
  durationCount: number
}

function emptyCounters(): StageCounters {
  return {
    claimed: 0, succeeded: 0, retried: 0, failed: 0, dead: 0, cancelled: 0, leaseLost: 0, notConfigured: 0, reclaimed: 0,
    throttled: 0, timeouts: 0, unavailable: 0,
    durationBuckets: Array.from({ length: DURATION_BUCKET_BOUNDS.length + 1 }, () => 0),
    durationSum: 0, durationCount: 0,
  }
}

function bucketOf(seconds: number): number {
  const index = DURATION_BUCKET_BOUNDS.findIndex((bound) => seconds <= bound)
  return index === -1 ? DURATION_BUCKET_BOUNDS.length : index
}

type StageMap = Map<string, StageCounters>

function counters(map: StageMap, stage: string): StageCounters {
  const key = knownStage(stage)
  let found = map.get(key)
  if (found === undefined) {
    found = emptyCounters()
    map.set(key, found)
  }
  return found
}

export function mergeCounters(into: StageCounters, from: StageCounters): void {
  for (const key of ["claimed", "succeeded", "retried", "failed", "dead", "cancelled", "leaseLost", "notConfigured", "reclaimed",
    "throttled", "timeouts", "unavailable", "durationSum", "durationCount"] as const) {
    into[key] += from[key]
  }
  from.durationBuckets.forEach((count, index) => {
    into.durationBuckets[index] = (into.durationBuckets[index] ?? 0) + count
  })
}

/**
 * Computes a quantile (0–1) from buckets, interpolating linearly by rank within the bucket it falls in. In the last,
 * unbounded bucket it returns that bucket's lower bound. Returns undefined without samples.
 */
export function percentileFromBuckets(buckets: readonly number[], quantile: number): number | undefined {
  const total = buckets.reduce((sum, count) => sum + count, 0)
  if (total === 0) return undefined
  const rank = Math.max(1, Math.ceil(quantile * total))
  let seen = 0
  for (let index = 0; index < buckets.length; index += 1) {
    const count = buckets[index] ?? 0
    if (count === 0) continue
    if (seen + count >= rank) {
      const lower = index === 0 ? 0 : DURATION_BUCKET_BOUNDS[index - 1] ?? 0
      const upper = DURATION_BUCKET_BOUNDS[index]
      if (upper === undefined) return lower
      return Math.round((lower + ((rank - seen) / count) * (upper - lower)) * 100) / 100
    }
    seen += count
  }
  return undefined
}

export type IntervalSnapshot = {
  readonly startedAt: number
  readonly endedAt: number
  readonly stages: ReadonlyMap<string, StageCounters>
  /**
   * Durations in seconds of the jobs finished in this period, per stage, at most `MAX_SAMPLES` each (reservoir sampling
   * beyond that).
   */
  readonly samples: ReadonlyMap<string, readonly number[]>
  /** Time-weighted average of occupied worker lanes in this period; with `slots` it gives the utilization. */
  readonly averageBusy: number
  readonly slots: number
  readonly busyNow: number
  readonly busyByStage: ReadonlyMap<string, number>
  readonly backpressureRejections: number
}

export type RollingWindow = {
  readonly minutes: number
  readonly stages: ReadonlyMap<string, StageCounters>
}

/** One instance per process (`queueStats`). Tests may create their own. */
export class QueueStats {
  private interval: StageMap = new Map()
  private samples = new Map<string, number[]>()
  private sampleSeen = new Map<string, number>()
  private intervalStartedAt: number
  private busyIntegral = 0
  private busyChangedAt: number
  private busy = 0
  private readonly busyByStage = new Map<string, number>()
  private slotCount = 0
  private backpressure = 0
  private readonly ring: { minute: number; stages: StageMap }[] = []

  private readonly createdAt: number

  constructor(private readonly now: () => number = Date.now) {
    this.createdAt = now()
    this.intervalStartedAt = now()
    this.busyChangedAt = now()
  }

  /** Changed when a worker pool starts or stops. One process may hold several pools. */
  addSlots(delta: number): void {
    this.slotCount = Math.max(0, this.slotCount + delta)
  }

  get slots(): number {
    return this.slotCount
  }

  get busyNow(): number {
    return this.busy
  }

  runningByStage(): ReadonlyMap<string, number> {
    return new Map([...this.busyByStage].filter(([, count]) => count > 0))
  }

  private touchBusy(delta: number, stage: string): void {
    const now = this.now()
    this.busyIntegral += this.busy * Math.max(0, now - this.busyChangedAt)
    this.busyChangedAt = now
    this.busy = Math.max(0, this.busy + delta)
    const key = knownStage(stage)
    this.busyByStage.set(key, Math.max(0, (this.busyByStage.get(key) ?? 0) + delta))
  }

  private both(stage: string, apply: (target: StageCounters) => void): void {
    apply(counters(this.interval, stage))
    apply(counters(this.currentMinute(), stage))
  }

  private currentMinute(): StageMap {
    const minute = Math.floor(this.now() / 60_000)
    const head = this.ring.at(-1)
    if (head !== undefined && head.minute === minute) return head.stages
    const stages: StageMap = new Map()
    this.ring.push({ minute, stages })
    while (this.ring.length > 0 && (this.ring[0]?.minute ?? minute) <= minute - ROLLING_MINUTES) this.ring.shift()
    return stages
  }

  /**
   * Records a claim. Returns the function to call at the end; it records the outcome and duration and frees the lane.
   */
  started(stage: string): (outcome: JobOutcome) => void {
    const startedAt = this.now()
    this.both(stage, (target) => {
      target.claimed += 1
    })
    this.touchBusy(1, stage)
    let finished = false
    return (outcome) => {
      if (finished) return
      finished = true
      this.touchBusy(-1, stage)
      const seconds = Math.max(0, (this.now() - startedAt) / 1000)
      this.both(stage, (target) => {
        if (outcome === "succeeded") target.succeeded += 1
        else if (outcome === "cancelled") target.cancelled += 1
        else if (outcome === "lease_lost") target.leaseLost += 1
        else if (outcome === "not_configured") target.notConfigured += 1
        target.durationBuckets[bucketOf(seconds)] = (target.durationBuckets[bucketOf(seconds)] ?? 0) + 1
        target.durationSum += seconds
        target.durationCount += 1
      })
      this.sample(stage, seconds)
    }
  }

  private sample(stage: string, seconds: number): void {
    const key = knownStage(stage)
    const list = this.samples.get(key) ?? []
    const seen = (this.sampleSeen.get(key) ?? 0) + 1
    this.sampleSeen.set(key, seen)
    if (list.length < MAX_SAMPLES) list.push(Math.round(seconds * 1000) / 1000)
    else {
      // Reservoir sampling: every sample is kept with the same probability.
      const slot = Math.floor(Math.random() * seen)
      if (slot < MAX_SAMPLES) list[slot] = Math.round(seconds * 1000) / 1000
    }
    this.samples.set(key, list)
  }

  retried(stage: string): void {
    this.both(stage, (target) => {
      target.retried += 1
    })
  }

  failed(stage: string): void {
    this.both(stage, (target) => {
      target.failed += 1
    })
  }

  dead(stage: string, count = 1): void {
    this.both(stage, (target) => {
      target.dead += count
    })
  }

  reclaimed(stage: string): void {
    this.both(stage, (target) => {
      target.reclaimed += 1
    })
  }

  providerError(stage: string, kind: ProviderErrorKind): void {
    this.both(stage, (target) => {
      if (kind === "throttled") target.throttled += 1
      else if (kind === "timeout") target.timeouts += 1
      else target.unavailable += 1
    })
  }

  backpressureRejected(): void {
    this.backpressure += 1
  }

  drainInterval(): IntervalSnapshot {
    const now = this.now()
    this.busyIntegral += this.busy * Math.max(0, now - this.busyChangedAt)
    this.busyChangedAt = now
    const elapsed = Math.max(1, now - this.intervalStartedAt)
    const snapshot: IntervalSnapshot = {
      startedAt: this.intervalStartedAt,
      endedAt: now,
      stages: this.interval,
      samples: this.samples,
      averageBusy: this.busyIntegral / elapsed,
      slots: this.slotCount,
      busyNow: this.busy,
      busyByStage: this.runningByStage(),
      backpressureRejections: this.backpressure,
    }
    this.interval = new Map()
    this.samples = new Map()
    this.sampleSeen = new Map()
    this.intervalStartedAt = now
    this.busyIntegral = 0
    this.backpressure = 0
    return snapshot
  }

  rollingWindow(): RollingWindow {
    this.currentMinute()
    const merged: StageMap = new Map()
    for (const bucket of this.ring) {
      for (const [stage, value] of bucket.stages) mergeCounters(counters(merged, stage), value)
    }
    // A fresh process has no full window yet: divide by the time it has actually run, or early throughput is
    // understated and wait estimates inflated.
    const minutes = Math.min(ROLLING_MINUTES, Math.max(1, (this.now() - this.createdAt) / 60_000))
    return { minutes: Math.round(minutes * 100) / 100, stages: merged }
  }
}

export const queueStats = new QueueStats()

/**
 * Returns whether the failure is an upstream rate limit, timeout or outage. Only the error type name and stable phrases
 * of the message are inspected.
 */
export function providerErrorKindOf(error: unknown): ProviderErrorKind | undefined {
  if (!(error instanceof Error)) return undefined
  if (error instanceof ProviderRateLimitError) return "throttled"
  if (error.name === "TimeoutError" || /\btimed? ?out\b|\btimeout\b|ETIMEDOUT|deadline exceeded/iu.test(error.message)) return "timeout"
  if (isTransientProviderFailure(error) || /ECONNRESET|ECONNREFUSED|socket hang up/u.test(error.message)) {
    return "unavailable"
  }
  return undefined
}
