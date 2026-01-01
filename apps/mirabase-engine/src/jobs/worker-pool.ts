import type { Engine } from "../engine.js"
import { processOneJob } from "../ingest.js"
import { processOneCloudImportItem } from "../imports/cloud-worker.js"
import { runAcrossAllTenants } from "@mirabase/database"
import { log } from "../observability/logger.js"
import { jobLeaseReclaimed } from "../observability/metric-defs.js"
import { rekeyMovedEntries, type LexemeRekeyRound } from "../recall/lexeme-rekey.js"
import { lexicalIndexHealth } from "../db/db-lexical-guard.js"
import { JOB_NOTIFY_URL_ENV, resolveLexemeMaintenancePgConfig, type PgConnectionConfig } from "../db/db-config.js"
import { openLexemeMaintenanceSession } from "../db/db-pg.js"
import { lexemeVacuumCapability, settleLexemeRemovals, type RemovalSettleRound } from "../recall/lexeme-removals.js"
import { lexicalIndexEnabled } from "../recall/lexical-index-switch.js"
import {
  lexicalIndexDistrusted, lexicalRekeyQueueEntries, lexicalRemovalOldestMarkAgeSeconds, lexicalVacuumLastDurationSeconds,
} from "../observability/metric-defs.js"
import { processPendingBlobCleanupForWorker } from "../entries/content-storage.js"
import { processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { type JobClass, LEASE_DURATION_SECONDS, createWorkerId, reclaimExpiredJobs, releaseLeasedJob } from "./fencing.js"
import { inFlightFor } from "./in-flight.js"
import { queueStats } from "./queue-stats.js"
import { sleepUntilWork, wakeIdleWorkers } from "./wakeup.js"
import { startQueueWatchdog, type QueueWatchdogOptions } from "./watchdog.js"

// Worker pool. Parse and embed run outside `commitFencedJob` and are network waits, so several workers run them in
// parallel; the speed-up follows the share of time spent waiting outside transactions.

export type DrainResult = {
  readonly finishedInTime: boolean
  /** Jobs handed back to the queue without spending an attempt. */
  readonly released: number
  /** Jobs that had a cancel request when handed back and became cancelled. */
  readonly cancelled: number
}

export type Worker = {
  stop(): Promise<void>
  /**
   * Drains the pool (SIGTERM, `server.ts`): stops claiming at once, gives running jobs `deadlineMs` to finish, hands
   * the rest back to the queue without spending an attempt (`releaseLeasedJob` in `transitions.ts`) and aborts their
   * signals, then allows `settleMs` (default 2 seconds) for the loops to wind down. Call `stop()` afterwards as usual.
   */
  drain(options: { readonly deadlineMs: number; readonly settleMs?: number; readonly signal?: AbortSignal }): Promise<DrainResult>
}

const MAX_DRAIN_SECONDS = 600

/**
 * `MIRABASE_WORKER_DRAIN_SECONDS`: how long running jobs may continue after SIGTERM (0–600 seconds, default 25). Jobs
 * still running then are handed back to the queue without spending an attempt. Keep it shorter than the orchestrator's
 * stop timeout to leave time for the hand-back and for closing the pool: 110 for a 120-second timeout, the default 25
 * for a 30-second one.
 */
export function resolveWorkerDrainMs(env: Record<string, string | undefined>): number {
  const raw = env["MIRABASE_WORKER_DRAIN_SECONDS"]?.trim()
  if (raw === undefined || raw === "") return 25_000
  const seconds = Number(raw)
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_DRAIN_SECONDS) {
    throw new Error(`MIRABASE_WORKER_DRAIN_SECONDS=${raw} is invalid; expected an integer from 0 to ${MAX_DRAIN_SECONDS}`)
  }
  return seconds * 1000
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export const DEFAULT_WORKER_COUNT = 4
const MAX_WORKER_COUNT = 16

// A job whose lease expired (its holder crashed) cannot be claimed; only reclaim puts it back in the queue. The period
// is half the lease duration, so it is found within one period of expiry.
const RECLAIM_INTERVAL_MS = (LEASE_DURATION_SECONDS / 2) * 1000

// Idle backoff: each idle round doubles the delay, capped at 5 seconds. Latency under load is unchanged, because
// finishing a job resets the delay to the floor and an enqueue wakes sleeping loops (see wakeup.ts).
const IDLE_BACKOFF_FACTOR = 2
const DEFAULT_MAX_POLL_MS = 5_000

/**
 * Scan period of the two cleanup outboxes.
 *
 * Their work is not latency-sensitive (deleting blobs nobody references, continuing a tenant deletion), so the period
 * is a fixed 5 seconds and does not follow the idle backoff. See the comment in `startWorkerPool`.
 */
const CLEANUP_INTERVAL_MS = 5_000
/**
 * Minimum gap between two vacuums of the lexeme side table. A vacuum scans the whole GIN index twice, and any tenant's
 * change can leave marks for the next round, so the gap also scales with the duration of the last vacuum
 * (`LEXEME_VACUUM_GAP_FACTOR` times): vacuuming takes at most a tenth of the worker's time. A Space with marks waits at
 * most one more gap before it is back on the index (marks need at least two rounds, see `recall/lexeme-removals.ts`).
 */
const LEXEME_VACUUM_MIN_GAP_MS = 10_000
const LEXEME_VACUUM_GAP_FACTOR = 10
/** Interval between error logs while the distrust flag of the side table is set. */
const LEXICAL_DISTRUST_LOG_INTERVAL_MS = 60_000
const LEXEME_REKEY_BATCH = 50

/**
 * Parses `MIRABASE_WORKERS`. An invalid value fails at startup and names the problem: running on the default despite a
 * wrong setting is harder to diagnose than not starting.
 */
export function resolveWorkerCount(env: Record<string, string | undefined>): number {
  const raw = env["MIRABASE_WORKERS"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_WORKER_COUNT
  const count = Number(raw)
  if (!Number.isInteger(count) || count < 1 || count > MAX_WORKER_COUNT) {
    throw new Error(
      `MIRABASE_WORKERS=${raw} is invalid; expected an integer from 1 to ${MAX_WORKER_COUNT} (default ${DEFAULT_WORKER_COUNT})`,
    )
  }
  return count
}

/**
 * Returns the limit on running jobs per tenant (`MIRABASE_TENANT_MAX_RUNNING`, counted globally across processes). It
 * applies only while other tenants have work queued (`tenantRunningCap` in `jobs/fencing.ts`); a single tenant uses
 * every lane. Unset, it is three quarters of this process's lanes, at least 1, which leaves others at least one lane
 * under contention. An invalid value fails at startup.
 */
export function resolveTenantRunningCap(env: Record<string, string | undefined>, workerCount: number): number {
  const raw = env["MIRABASE_TENANT_MAX_RUNNING"]?.trim()
  if (raw === undefined || raw === "") return Math.max(1, Math.ceil((workerCount * 3) / 4))
  const cap = Number(raw)
  if (!Number.isInteger(cap) || cap < 1 || cap > 1024) {
    throw new Error(`MIRABASE_TENANT_MAX_RUNNING=${raw} is invalid; expected an integer from 1 to 1024 (default is three quarters of this process's worker loops)`)
  }
  return cap
}

export const DEFAULT_MEDIA_WORKER_COUNT = 2
export const DEFAULT_ENRICH_WORKER_COUNT = 2
const MAX_LANE_WORKER_COUNT = 32

/**
 * Returns the lane counts of the two slow classes (`fair_class` 2 and 1, migration 0126): `MIRABASE_MEDIA_WORKERS`
 * (parsing images, audio and video; seconds to minutes each) and `MIRABASE_ENRICH_WORKERS` (classify, summarize,
 * distill, relate; model round trips of seconds to tens of seconds). `MIRABASE_WORKERS` is the number of fast lanes
 * (text parsing, embedding, publish, projection). Fast lanes claim only fast work, so model jobs or a long recording
 * cannot occupy them; slow lanes claim their own class first and help the fast class when idle. Each lane uses one
 * connection, so the database pool must be larger than the sum of the three. An invalid value fails at startup.
 */
export function resolveLaneWorkerCounts(env: Record<string, string | undefined>): { readonly media: number; readonly enrich: number } {
  return {
    media: laneCount(env, "MIRABASE_MEDIA_WORKERS", DEFAULT_MEDIA_WORKER_COUNT),
    enrich: laneCount(env, "MIRABASE_ENRICH_WORKERS", DEFAULT_ENRICH_WORKER_COUNT),
  }
}

function laneCount(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const count = Number(raw)
  if (!Number.isInteger(count) || count < 1 || count > MAX_LANE_WORKER_COUNT) {
    throw new Error(`${name}=${raw} is invalid; expected an integer from 1 to ${MAX_LANE_WORKER_COUNT} (default ${fallback})`)
  }
  return count
}

export type WorkerPoolOptions = {
  /**
   * Test seam. By default it consumes Cloud `import_items` that carry a durable owner and Space intent; there is no
   * second in-process queue.
   */
  readonly processImport?: (engine: Engine) => Promise<boolean>
  readonly count?: number
  /** Number of media lanes (`MIRABASE_MEDIA_WORKERS`); see `resolveLaneWorkerCounts`. */
  readonly mediaCount?: number
  readonly enrichCount?: number
  /** See `resolveTenantRunningCap`. Derived from `count` by default. */
  readonly tenantRunningCap?: number
  /** Free-plan rules of the claim (`ClaimOptions.freePlanRunningCap`); unset outside the developer API. */
  readonly freePlanRunningCap?: number
  /** `ClaimOptions.freePlanPaidTier`: set where prepaid tokens are on. */
  readonly freePlanPaidTier?: boolean
  /** Floor of the idle backoff, and the delay right after a finished job. */
  readonly pollMs?: number
  /** Cap of the idle backoff. Default 5 seconds, never below `pollMs`. */
  readonly maxPollMs?: number
  readonly reclaim?: (engine: Engine) => Promise<{ readonly requeued: number; readonly failed: number }>
  /**
   * For tests. Defaults to rewriting the lexeme side table keys of entries that changed Space
   * (`recall/lexeme-rekey.ts`, migration 0128).
   */
  readonly rekeyLexemes?: (engine: Engine) => Promise<LexemeRekeyRound>
  /**
   * For tests. Defaults to clearing the removal marks of the lexeme side table (`recall/lexeme-removals.ts`): marks
   * trigger a vacuum and are cleared only when it removed the rows. Spaces with marks use the statement that does not
   * read the side table meanwhile.
   */
  readonly settleLexemeRemovals?: (engine: Engine, signal: AbortSignal) => Promise<RemovalSettleRound>
  /** For tests. Minimum gap between two vacuums (also scaled to 10 times the duration of the last one). */
  readonly lexemeVacuumMinGapMs?: number
  /**
   * For tests. Whether the runtime role can vacuum `chunk_lexemes` (default `lexemeVacuumCapability`); returns the
   * reason when it cannot. Checked once at startup; if it cannot, the vacuum never runs and one log line is written.
   */
  readonly lexemeVacuumCapability?: (engine: Engine) => Promise<string | undefined>
  /**
   * For tests. Direct connection for the vacuum (default `resolveLexemeMaintenancePgConfig(process.env)`). Without one
   * (`MIRABASE_JOB_NOTIFY_DATABASE_URL` unset) the default check returns `no_direct_connection`, the vacuum does not
   * run and one log line is written.
   */
  readonly lexemeMaintenanceConnection?: () => PgConnectionConfig | undefined
  /**
   * For tests. Defaults to reading the queue depth and the distrust flag of the lexeme side table
   * (`db/db-lexical-guard.ts`), for gauges and logs.
   */
  readonly lexicalHealth?: (engine: Engine) => Promise<{ readonly pendingEntries: number; readonly distrusted: string | undefined; readonly oldestMarkAgeSeconds: number }>
  /** For tests. Defaults to claiming the host blob cleanup outbox across tenants. */
  readonly cleanupBlobs?: (engine: Engine) => Promise<{ readonly processed: number; readonly failed: number }>
  /** For tests. Defaults to continuing the durable tenant deletion cleanup outbox. */
  readonly cleanupTenants?: (engine: Engine) => Promise<{ readonly processed: number; readonly failed: number }>
  /**
   * Cloud maintenance runs only on worker roles and has one timer per pool.
   * Upload cleanup and idempotency expiry have independent error/metrics paths
   * but intentionally share scheduling and shutdown control.
   */
  readonly cleanupOrphanUploads?: (signal: AbortSignal) => Promise<void>
  /** Expired Cloud idempotency response bodies; shares the orphan-upload timer and stop signal. */
  readonly sweepExpiredIdempotency?: (signal: AbortSignal) => Promise<void>
  readonly orphanUploadCleanupIntervalMs?: number
  /**
   * Periodic reconciliation of the search projection. It has its own timer and does not share cloud maintenance's: that
   * one runs when the cloud setup is complete, this one when an external search index is configured, and neither
   * implies the other. The periods also differ by two orders of magnitude (minutes and hours).
   */
  readonly reconcileProjection?: (signal: AbortSignal) => Promise<void>
  readonly projectionReconcileIntervalMs?: number
  /**
   * Refreshes the gauge of the projection backlog age. Separate from reconciliation, which needs a cluster lease and
   * runs every few hours: the backlog age is an alarm signal and needs a short period. It reads one aggregate row and
   * needs no mutual exclusion.
   */
  readonly refreshProjectionPendingAge?: () => Promise<void>
  readonly projectionPendingAgeIntervalMs?: number
  /**
   * Retention sweep of the external model call ledger (400 days, `lifecycle/provider-call-events.ts`). Like projection
   * reconciliation it has its own hourly timer, runs once at startup, is one per pool with an `inFlight` guard, and
   * replicas share the work through SKIP LOCKED. It is separate from cloud maintenance because the ledger is written in
   * every deployment mode.
   */
  readonly sweepProviderCallRetention?: (signal: AbortSignal) => Promise<void>
  readonly providerCallRetentionIntervalMs?: number
  readonly reclaimIntervalMs?: number
  /**
   * Async subtree jobs of the developer API: one per pool with an `inFlight` guard, a first round at startup, and SKIP
   * LOCKED claims across replicas. Provided only when the feature is on. `subscribeTreeJobs` is the in-process wake-up,
   * so a job created by a committed request does not wait for the next period.
   */
  readonly runTreeJobs?: (signal: AbortSignal) => Promise<void>
  readonly treeJobsIntervalMs?: number
  readonly subscribeTreeJobs?: (wake: () => void) => () => void
  /**
   * Webhook deliveries of the developer API, with the same shape as subtree jobs. Provided only when the feature is on
   * and an encryption key is configured. `subscribeWebhookDeliveries` is the in-process wake-up after a change commits.
   */
  readonly runWebhookDeliveries?: (signal: AbortSignal) => Promise<void>
  readonly webhookDeliveriesIntervalMs?: number
  readonly subscribeWebhookDeliveries?: (wake: () => void) => () => void
  /**
   * Memory dreaming of the developer API, with the same shape as subtree jobs. Provided only when both switches are on.
   * `subscribeMemoryDreams` is the in-process wake-up after a manual trigger commits.
   */
  readonly runMemoryDreams?: (signal: AbortSignal) => Promise<void>
  readonly memoryDreamsIntervalMs?: number
  readonly subscribeMemoryDreams?: (wake: () => void) => () => void
  /**
   * Knowledge layer runs (`knowledge/`, topics), with the same shape as dreaming. Provided only when the developer API
   * and `MIRABASE_KNOWLEDGE_TOPICS` are on. `subscribeKnowledge` is the in-process wake-up after a manual run commits.
   */
  readonly runKnowledge?: (signal: AbortSignal) => Promise<void>
  readonly knowledgeIntervalMs?: number
  readonly subscribeKnowledge?: (wake: () => void) => () => void
  /**
   * Memory lifecycle sweep (`cloud-api/memory-lifecycle-sweep.ts`): what only the passage of time decides about
   * memories and their sources. One round at a time; a round still running when the timer fires is not doubled.
   */
  readonly sweepMemoryLifecycle?: (signal: AbortSignal) => Promise<void>
  readonly memoryLifecycleIntervalMs?: number
  readonly cleanupIntervalMs?: number
  /**
   * Queue watchdog (`watchdog.ts`): process reports, running jobs without a lease, queued jobs with attempts used up,
   * backoff retries of failed purges. One per pool. Provided by `server.ts`; without it nothing
   * is started.
   */
  readonly queueWatchdog?: QueueWatchdogOptions
}

/**
 * Starts N independent work loops and one reclaim timer for the whole pool.
 *
 * Every loop needs its own worker id: fencing tells lease holders apart by it, and a shared id would let one worker
 * commit another's job.
 *
 * There must be only one reclaim timer: one per worker would repeat the same scan for the same expired leases.
 */
export function startWorkerPool(engine: Engine, options: WorkerPoolOptions = {}): Worker {
  const count = options.count ?? DEFAULT_WORKER_COUNT
  const tenantRunningCap = options.tenantRunningCap ?? resolveTenantRunningCap({}, count)
  const planRule = options.freePlanRunningCap === undefined ? {} : {
    freePlanRunningCap: options.freePlanRunningCap,
    ...(options.freePlanPaidTier === true ? { freePlanPaidTier: true } : {}),
  }
  const lanes: readonly (readonly JobClass[])[] = [
    ...Array.from({ length: count }, (): readonly JobClass[] => [0]),
    ...Array.from({ length: options.mediaCount ?? DEFAULT_MEDIA_WORKER_COUNT }, (): readonly JobClass[] => [2, 0]),
    ...Array.from({ length: options.enrichCount ?? DEFAULT_ENRICH_WORKER_COUNT }, (): readonly JobClass[] => [1, 0]),
  ]
  const pollMs = options.pollMs ?? 300
  const maxPollMs = Math.max(pollMs, options.maxPollMs ?? DEFAULT_MAX_POLL_MS)
  const reclaim = options.reclaim ?? ((target: Engine) => reclaimExpiredJobs(target.db))
  const maintenanceConnection = options.lexemeMaintenanceConnection ?? (() => resolveLexemeMaintenancePgConfig(process.env))
  const settleRemovals = options.settleLexemeRemovals
    ?? (async (target: Engine, signal: AbortSignal) => {
      const connection = maintenanceConnection()
      if (connection === undefined) throw new Error(`lexical maintenance needs ${JOB_NOTIFY_URL_ENV}`)
      const session = await openLexemeMaintenanceSession(connection, signal)
      try {
        return await settleLexemeRemovals(target.db, session)
      } finally {
        await session.close()
      }
    })
  const lexemeVacuumController = new AbortController()
  const lexemeVacuumMinGapMs = options.lexemeVacuumMinGapMs ?? LEXEME_VACUUM_MIN_GAP_MS
  const lexicalHealth = options.lexicalHealth ?? ((target: Engine) => lexicalIndexHealth(target.db))
  // No direct connection, no vacuum. Do not fall back to the runtime pool: in the cloud it is a transaction pool, where
  // the single-flight lock leaks or blocks.
  const vacuumCapability = options.lexemeVacuumCapability ?? ((target: Engine) => maintenanceConnection() === undefined
    ? Promise.resolve(`no_direct_connection: set ${JOB_NOTIFY_URL_ENV} (session-mode URL for the runtime role)`)
    : lexemeVacuumCapability(target.db))
  // With `MIRABASE_LEXICAL_INDEX` off (default) no read uses the side table, so its vacuum, rekey and health query do
  // not run. Whether triggers maintain the side table is decided separately by `lexical-index enable/disable`.
  const lexicalIndexOn = lexicalIndexEnabled(engine.env)
  const rekeyLexemes = options.rekeyLexemes ?? ((target: Engine) => rekeyMovedEntries(target.db, LEXEME_REKEY_BATCH))
  const cleanupBlobs = options.cleanupBlobs ?? ((target: Engine) =>
    runAcrossAllTenants(
      "host-content-blob-cleanup-worker",
      () => processPendingBlobCleanupForWorker(target),
    ))
  const cleanupTenants = options.cleanupTenants ?? processPendingTenantDeletionCleanupForWorker
  const processImport = options.processImport ?? processOneCloudImportItem
  const intervalMs = options.reclaimIntervalMs ?? RECLAIM_INTERVAL_MS
  const cleanupIntervalMs = options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS
  const orphanUploadCleanup = options.cleanupOrphanUploads
  const idempotencySweep = options.sweepExpiredIdempotency
  const orphanUploadCleanupIntervalMs = options.orphanUploadCleanupIntervalMs
  if (orphanUploadCleanup === undefined && idempotencySweep === undefined
    && orphanUploadCleanupIntervalMs !== undefined) {
    throw new Error("orphanUploadCleanupIntervalMs requires a cloud maintenance task")
  }
  if ((orphanUploadCleanup !== undefined || idempotencySweep !== undefined)
    && (orphanUploadCleanupIntervalMs === undefined
      || !Number.isSafeInteger(orphanUploadCleanupIntervalMs)
      || orphanUploadCleanupIntervalMs < 1_000)) {
    throw new Error("orphanUploadCleanupIntervalMs must be an integer of at least 1000ms")
  }
  const projectionReconcile = options.reconcileProjection
  const projectionReconcileIntervalMs = options.projectionReconcileIntervalMs
  const refreshProjectionPendingAge = options.refreshProjectionPendingAge
  const projectionPendingAgeIntervalMs = options.projectionPendingAgeIntervalMs
  if (refreshProjectionPendingAge === undefined && projectionPendingAgeIntervalMs !== undefined) {
    throw new Error("projectionPendingAgeIntervalMs requires refreshProjectionPendingAge")
  }
  if (refreshProjectionPendingAge !== undefined
    && (projectionPendingAgeIntervalMs === undefined
      || !Number.isSafeInteger(projectionPendingAgeIntervalMs)
      || projectionPendingAgeIntervalMs < 1_000)) {
    throw new Error("projectionPendingAgeIntervalMs must be an integer of at least 1000ms")
  }
  const providerCallRetention = options.sweepProviderCallRetention
  const providerCallRetentionIntervalMs = options.providerCallRetentionIntervalMs
  if (providerCallRetention === undefined && providerCallRetentionIntervalMs !== undefined) {
    throw new Error("providerCallRetentionIntervalMs requires sweepProviderCallRetention")
  }
  if (providerCallRetention !== undefined
    && (providerCallRetentionIntervalMs === undefined
      || !Number.isSafeInteger(providerCallRetentionIntervalMs)
      || providerCallRetentionIntervalMs < 1_000)) {
    throw new Error("providerCallRetentionIntervalMs must be an integer of at least 1000ms")
  }
  // A half configuration fails at once: an interval without a job is an idle timer, and a job without an interval is a
  // reconciliation that never runs while everything looks fine.
  if (projectionReconcile === undefined && projectionReconcileIntervalMs !== undefined) {
    throw new Error("projectionReconcileIntervalMs requires reconcileProjection")
  }
  if (projectionReconcile !== undefined
    && (projectionReconcileIntervalMs === undefined
      || !Number.isSafeInteger(projectionReconcileIntervalMs)
      || projectionReconcileIntervalMs < 1_000)) {
    throw new Error("projectionReconcileIntervalMs must be an integer of at least 1000ms")
  }

  const treeJobs = options.runTreeJobs
  const treeJobsIntervalMs = options.treeJobsIntervalMs
  if (treeJobs === undefined && (treeJobsIntervalMs !== undefined || options.subscribeTreeJobs !== undefined)) {
    throw new Error("treeJobsIntervalMs and subscribeTreeJobs require runTreeJobs")
  }
  if (treeJobs !== undefined
    && (treeJobsIntervalMs === undefined || !Number.isSafeInteger(treeJobsIntervalMs) || treeJobsIntervalMs < 1_000)) {
    throw new Error("treeJobsIntervalMs must be an integer of at least 1000ms")
  }

  const webhookDeliveries = options.runWebhookDeliveries
  const webhookDeliveriesIntervalMs = options.webhookDeliveriesIntervalMs
  if (webhookDeliveries === undefined
    && (webhookDeliveriesIntervalMs !== undefined || options.subscribeWebhookDeliveries !== undefined)) {
    throw new Error("webhookDeliveriesIntervalMs and subscribeWebhookDeliveries require runWebhookDeliveries")
  }
  if (webhookDeliveries !== undefined
    && (webhookDeliveriesIntervalMs === undefined || !Number.isSafeInteger(webhookDeliveriesIntervalMs)
      || webhookDeliveriesIntervalMs < 1_000)) {
    throw new Error("webhookDeliveriesIntervalMs must be an integer of at least 1000ms")
  }

  const memoryDreams = options.runMemoryDreams
  const memoryDreamsIntervalMs = options.memoryDreamsIntervalMs
  if (memoryDreams === undefined && (memoryDreamsIntervalMs !== undefined || options.subscribeMemoryDreams !== undefined)) {
    throw new Error("memoryDreamsIntervalMs and subscribeMemoryDreams require runMemoryDreams")
  }
  if (memoryDreams !== undefined
    && (memoryDreamsIntervalMs === undefined || !Number.isSafeInteger(memoryDreamsIntervalMs) || memoryDreamsIntervalMs < 1_000)) {
    throw new Error("memoryDreamsIntervalMs must be an integer of at least 1000ms")
  }
  const knowledge = options.runKnowledge
  const knowledgeIntervalMs = options.knowledgeIntervalMs
  if (knowledge === undefined && (knowledgeIntervalMs !== undefined || options.subscribeKnowledge !== undefined)) {
    throw new Error("knowledgeIntervalMs and subscribeKnowledge require runKnowledge")
  }
  if (knowledge !== undefined
    && (knowledgeIntervalMs === undefined || !Number.isSafeInteger(knowledgeIntervalMs) || knowledgeIntervalMs < 1_000)) {
    throw new Error("knowledgeIntervalMs must be an integer of at least 1000ms")
  }

  const memoryLifecycle = options.sweepMemoryLifecycle
  const memoryLifecycleIntervalMs = options.memoryLifecycleIntervalMs
  if (memoryLifecycle === undefined && memoryLifecycleIntervalMs !== undefined) {
    throw new Error("memoryLifecycleIntervalMs requires sweepMemoryLifecycle")
  }
  if (memoryLifecycle !== undefined
    && (memoryLifecycleIntervalMs === undefined || !Number.isSafeInteger(memoryLifecycleIntervalMs) || memoryLifecycleIntervalMs < 1_000)) {
    throw new Error("memoryLifecycleIntervalMs must be an integer of at least 1000ms")
  }

  let running = true
  // Lanes of this process (fast, media and enrich together), used for utilization in metrics and process reports
  // (`queue-stats.ts`).
  queueStats.addSlots(lanes.length)
  const watchdog = options.queueWatchdog === undefined ? undefined : startQueueWatchdog(engine.db, options.queueWatchdog)

  const loop = async (workerId: ReturnType<typeof createWorkerId>, classes: readonly JobClass[]): Promise<void> => {
    // Idle delay. Finishing a job or being woken by an enqueue resets it to the floor; backoff grows only while there
    // is no work.
    let idleDelay = pollMs
    let preferImport = false
    const claim = { classes, tenantRunningCap, ...planRule } as const
    // Cloud import entries (`processImport`) are claimed only by fast lanes: they produce new content that should
    // become searchable quickly.
    const fastLane = classes.length === 1 && classes[0] === 0
    const processJob = fastLane ? () => processFastLaneJob(workerId) : () => processOneJob(engine, workerId, claim)
    while (running) {
      try {
        // The two durable queues alternate in priority, so neither a bulk import nor steady parsing starves the other.
        const didWork = !fastLane
          ? await processJob()
          : preferImport
            ? await processImport(engine) || await processJob()
            : await processJob() || await processImport(engine)
        if (didWork) {
          preferImport = !preferImport
          idleDelay = pollMs
          continue
        }
        const woken = await sleepUntilWork(idleDelay)
        idleDelay = woken ? pollMs : Math.min(idleDelay * IDLE_BACKOFF_FACTOR, maxPollMs)
      } catch (error) {
        log.error("worker.loop_error", { worker_id: workerId }, error)
        // After an error, retry at the floor delay: errors are mostly transient, and backing off to 5 seconds would
        // turn a blip into a visible stall.
        await sleepUntilWork(pollMs)
        idleDelay = pollMs
      }
    }
  }

  // Idle fast lanes may lend half of their number to enrich work; the other half always stays for new uploads. A lent
  // lane claims only enrich jobs.
  const lendable = Math.floor(count / 2)
  let lent = 0
  const processFastLaneJob = async (workerId: ReturnType<typeof createWorkerId>): Promise<boolean> => {
    if (await processOneJob(engine, workerId, { classes: [0], tenantRunningCap, ...planRule })) return true
    if (lent >= lendable) return false
    lent += 1
    try {
      return await processOneJob(engine, workerId, { classes: [1], tenantRunningCap, ...planRule })
    } finally {
      lent -= 1
    }
  }

  const workerIds = new Set<string>()
  const loops = lanes.map((classes) => {
    const workerId = createWorkerId()
    workerIds.add(workerId)
    return loop(workerId, classes)
  })

  const reclaimTimer = setInterval(() => {
    void reclaim(engine)
      .then((reclaimed) => {
        if (reclaimed.requeued > 0 || reclaimed.failed > 0) {
          jobLeaseReclaimed.inc({ outcome: "requeued" }, reclaimed.requeued)
          jobLeaseReclaimed.inc({ outcome: "failed" }, reclaimed.failed)
          // A reclaimed lease means a worker died mid-job, so it is both a metric and a log line.
          log.error("worker.leases_reclaimed", { requeued: reclaimed.requeued, failed: reclaimed.failed })
        }
      })
      .catch((error: unknown) => {
        log.error("worker.reclaim_error", undefined, error)
      })
  }, intervalMs)
  reclaimTimer.unref?.()

  // The two cleanup outboxes run on one timer per pool, not in each worker's idle loop. In the idle loop they ran too
  // often (every idle worker scanned across tenants on every round, mostly finding nothing) and too rarely (never while
  // `processOneJob` had work, which is when cleanup matters most). The fixed period follows the rules of reclaim: one
  // per pool, `inFlight` against overlap in the process, SKIP LOCKED across replicas.
  //
  // The period decides only when a round starts, not how much it clears: a round keeps going while it makes progress
  // and returns to the timer when the outbox is empty.
  //
  // A first round runs at startup, because a restart often leaves work the previous process did not finish.
  let cleanupInFlight: Promise<void> | undefined
  const runCleanup = (): void => {
    if (!running || cleanupInFlight !== undefined) return
    let current: Promise<void>
    current = (async () => {
      for (;;) {
        let progressed = false
        try {
          const tenants = await cleanupTenants(engine)
          progressed ||= tenants.processed > 0
        } catch (error) {
          log.error("worker.tenant_cleanup_error", undefined, error)
        }
        if (!running) return
        try {
          const blobs = await cleanupBlobs(engine)
          progressed ||= blobs.processed > 0
        } catch (error) {
          log.error("worker.blob_cleanup_error", undefined, error)
        }
        // An item that throws does not count as progress: a record that keeps failing must not turn the round into a
        // busy loop. It is retried in the next period.
        if (!running) return
        if (!progressed) break
      }
    })().finally(() => {
      if (cleanupInFlight === current) cleanupInFlight = undefined
    })
    cleanupInFlight = current
  }
  // Entries waiting for their lexeme side table keys to be rewritten (moved to another Space or restored from trash;
  // migration 0128, `recall/lexeme-rekey.ts`). Until then lexical retrieval for the affected Spaces uses the statement
  // without the side table, which is correct but slower. One per pool on the cleanup timer, with its own in-flight
  // flag: a large move takes minutes and must not delay blob and tenant deletion cleanup, or the reverse. A round
  // claims batch after batch and returns to the timer when the queue is empty; a round in which everything fails stops
  // until the next period.
  let rekeyInFlight: Promise<void> | undefined
  let distrustLoggedAt = 0
  const reportLexicalHealth = async (): Promise<void> => {
    try {
      const health = await lexicalHealth(engine)
      lexicalRekeyQueueEntries.set({}, health.pendingEntries)
      lexicalIndexDistrusted.set({}, health.distrusted === undefined ? 0 : 1)
      // Marks mean "should have been cleared" only while the vacuum runs; with the switch off or without the vacuum
      // capability they are always present.
      if (vacuumAvailable === true) lexicalRemovalOldestMarkAgeSeconds.set({}, health.oldestMarkAgeSeconds)
      // Logged once a minute while the flag is set: the process reports no other error, but all lexical retrieval uses
      // the slow statement.
      if (health.distrusted !== undefined && Date.now() - distrustLoggedAt >= LEXICAL_DISTRUST_LOG_INTERVAL_MS) {
        distrustLoggedAt = Date.now()
        log.error("worker.lexical_index_distrusted", { reason: health.distrusted, pending_rekeys: health.pendingEntries })
      }
    } catch (error) {
      log.error("worker.lexical_health_error", undefined, error)
    }
  }
  const runRekey = (): void => {
    if (!lexicalIndexOn || !running || rekeyInFlight !== undefined) return
    let current: Promise<void>
    current = (async () => {
      await reportLexicalHealth()
      while (running) {
        try {
          const round = await rekeyLexemes(engine)
          if (round.entries > 0) log.info("worker.lexemes_rekeyed", { entries: round.entries, chunks: round.chunks, failed: round.failed })
          if (round.failed > 0) log.error("worker.lexeme_rekey_error", { failed: round.failed }, round.error)
          if (round.entries === 0 || round.failed === round.entries) break
        } catch (error) {
          log.error("worker.lexeme_rekey_error", undefined, error)
          break
        }
      }
      if (running) await reportLexicalHealth()
    })().finally(() => {
      if (rekeyInFlight === current) rekeyInFlight = undefined
    })
    rekeyInFlight = current
  }
  // Spaces with rows removed from the side table (trash, a newly published version, reindexing): marks trigger a vacuum
  // and are cleared only when it removed the rows. It has its own in-flight flag, since vacuuming a large table takes
  // minutes. If the vacuum fails, typically for lack of the MAINTAIN privilege, the marks stay and those Spaces keep
  // using the original statement.
  let removalsInFlight: Promise<void> | undefined
  let lastLexemeVacuumAt = 0
  let lastLexemeVacuumMs = 0
  let removalErrorLoggedAt = 0
  // Whether the runtime role can vacuum the table. Checked once at startup, and again on the next tick if undetermined
  // (for example while the database is unreachable). If it cannot, one log line is written and the vacuum never runs:
  // marks stay and those Spaces keep using the original statement.
  let vacuumAvailable: boolean | undefined
  const lexemeVacuumGapMs = (): number => Math.max(lexemeVacuumMinGapMs, LEXEME_VACUUM_GAP_FACTOR * lastLexemeVacuumMs)
  const runRemovals = (): void => {
    if (!lexicalIndexOn || vacuumAvailable === false) return
    if (!running || removalsInFlight !== undefined || Date.now() - lastLexemeVacuumAt < lexemeVacuumGapMs()) return
    let current: Promise<void>
    current = (async () => {
      try {
        if (vacuumAvailable === undefined) {
          const unavailable = await vacuumCapability(engine)
          vacuumAvailable = unavailable === undefined
          if (unavailable !== undefined) {
            log.warn("worker.lexeme_vacuum_unavailable", { reason: unavailable })
            return
          }
        }
        const round = await settleRemovals(engine, lexemeVacuumController.signal)
        if (round.vacuumMs === undefined) return
        lastLexemeVacuumAt = Date.now()
        lastLexemeVacuumMs = round.vacuumMs
        lexicalVacuumLastDurationSeconds.set({}, round.vacuumMs / 1_000)
        log.info("worker.lexeme_removals_settled", {
          marks: round.marks, cleared: round.cleared, vacuum_ms: round.vacuumMs, next_gap_ms: lexemeVacuumGapMs(),
          ...(round.kept === undefined ? {} : { kept: round.kept }),
        })
        if (round.kept === "unreadable_report") log.error("worker.lexeme_vacuum_report_unreadable", { marks: round.marks })
      } catch (error) {
        lastLexemeVacuumAt = Date.now()
        if (running && Date.now() - removalErrorLoggedAt >= LEXICAL_DISTRUST_LOG_INTERVAL_MS) {
          removalErrorLoggedAt = Date.now()
          log.error("worker.lexeme_removals_error", undefined, error)
        }
      }
    })().finally(() => {
      if (removalsInFlight === current) removalsInFlight = undefined
    })
    removalsInFlight = current
  }
  const runCleanupAndRekey = (): void => {
    runCleanup()
    runRekey()
    runRemovals()
  }
  runCleanupAndRekey()
  const cleanupTimer = setInterval(runCleanupAndRekey, cleanupIntervalMs)
  cleanupTimer.unref?.()

  // Projection backlog age: short period, no lease, a first round at startup. It reads one aggregate row, so it needs
  // no mutual exclusion and replicas report the same number.
  let pendingAgeInFlight: Promise<void> | undefined
  const runPendingAgeRefresh = (): void => {
    if (!running || refreshProjectionPendingAge === undefined || pendingAgeInFlight !== undefined) return
    let current: Promise<void>
    current = refreshProjectionPendingAge()
      .catch((error: unknown) => {
        log.error("worker.projection_pending_age_error", undefined, error)
      })
      .finally(() => {
        if (pendingAgeInFlight === current) pendingAgeInFlight = undefined
      })
    pendingAgeInFlight = current
  }
  if (refreshProjectionPendingAge !== undefined) runPendingAgeRefresh()
  const pendingAgeTimer = refreshProjectionPendingAge === undefined || projectionPendingAgeIntervalMs === undefined
    ? undefined
    : setInterval(runPendingAgeRefresh, projectionPendingAgeIntervalMs)
  pendingAgeTimer?.unref?.()

  // Cloud maintenance is one per pool, like job reclaim; it must never run once per work loop. `inFlight` prevents
  // overlap in the process, and SKIP LOCKED in each of the two jobs covers replicas. On stop the AbortSignal goes to
  // the round in flight.
  let cloudMaintenanceController: AbortController | undefined
  let cloudMaintenanceInFlight: Promise<void> | undefined
  const runCloudMaintenance = (): void => {
    if (!running || cloudMaintenanceInFlight !== undefined) return
    const controller = new AbortController()
    cloudMaintenanceController = controller
    let current: Promise<void>
    current = (async () => {
      if (orphanUploadCleanup !== undefined) {
        try {
          await orphanUploadCleanup(controller.signal)
        } catch (error) {
          log.error("worker.orphan_upload_cleanup_error", undefined, error)
        }
      }
      // A database/provider failure in upload cleanup must not indefinitely retain
      // expired idempotency response bodies. Stop is the only reason to skip the
      // second task, and its signal remains observable to an already-started task.
      if (idempotencySweep !== undefined && !controller.signal.aborted) {
        try {
          await idempotencySweep(controller.signal)
        } catch (error) {
          log.error("worker.idempotency_sweep_error", undefined, error)
        }
      }
    })()
      .finally(() => {
        if (cloudMaintenanceInFlight === current) cloudMaintenanceInFlight = undefined
        if (cloudMaintenanceController === controller) cloudMaintenanceController = undefined
      })
    cloudMaintenanceInFlight = current
  }
  if ((orphanUploadCleanup !== undefined || idempotencySweep !== undefined)
    && orphanUploadCleanupIntervalMs !== undefined) {
    runCloudMaintenance()
  }
  const cloudMaintenanceTimer = (orphanUploadCleanup === undefined && idempotencySweep === undefined)
    || orphanUploadCleanupIntervalMs === undefined
    ? undefined
    : setInterval(runCloudMaintenance, orphanUploadCleanupIntervalMs)
  cloudMaintenanceTimer?.unref?.()

  // Projection reconciliation: one per pool, `inFlight` in the process and the reconciliation's own cluster lease
  // across replicas (`search-projection/reconcile-schedule.ts`). A first round runs at startup: the period is hours, so
  // a deployment that restarts every few hours would otherwise never reconcile. The lease keeps a restart storm from
  // making every replica scan.
  let projectionReconcileController: AbortController | undefined
  let projectionReconcileInFlight: Promise<void> | undefined
  const runProjectionReconcile = (): void => {
    if (!running || projectionReconcile === undefined || projectionReconcileInFlight !== undefined) return
    const controller = new AbortController()
    projectionReconcileController = controller
    let current: Promise<void>
    current = projectionReconcile(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.projection_reconcile_error", undefined, error)
      })
      .finally(() => {
        if (projectionReconcileInFlight === current) projectionReconcileInFlight = undefined
        if (projectionReconcileController === controller) projectionReconcileController = undefined
      })
    projectionReconcileInFlight = current
  }
  if (projectionReconcile !== undefined && projectionReconcileIntervalMs !== undefined) {
    runProjectionReconcile()
  }
  const projectionReconcileTimer = projectionReconcile === undefined || projectionReconcileIntervalMs === undefined
    ? undefined
    : setInterval(runProjectionReconcile, projectionReconcileIntervalMs)
  projectionReconcileTimer?.unref?.()

  let providerCallRetentionController: AbortController | undefined
  let providerCallRetentionInFlight: Promise<void> | undefined
  const runProviderCallRetention = (): void => {
    if (!running || providerCallRetention === undefined || providerCallRetentionInFlight !== undefined) return
    const controller = new AbortController()
    providerCallRetentionController = controller
    let current: Promise<void>
    current = providerCallRetention(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.provider_call_retention_error", undefined, error)
      })
      .finally(() => {
        if (providerCallRetentionInFlight === current) providerCallRetentionInFlight = undefined
        if (providerCallRetentionController === controller) providerCallRetentionController = undefined
      })
    providerCallRetentionInFlight = current
  }
  if (providerCallRetention !== undefined && providerCallRetentionIntervalMs !== undefined) {
    runProviderCallRetention()
  }
  const providerCallRetentionTimer = providerCallRetention === undefined || providerCallRetentionIntervalMs === undefined
    ? undefined
    : setInterval(runProviderCallRetention, providerCallRetentionIntervalMs)
  providerCallRetentionTimer?.unref?.()

  // Subtree jobs: same shape as ledger retention, plus an in-process wake-up. A wake-up during a round is remembered
  // and another round follows, so the newly enqueued job is not missed.
  let treeJobsController: AbortController | undefined
  let treeJobsInFlight: Promise<void> | undefined
  let treeJobsAgain = false
  const runTreeJobsNow = (): void => {
    if (!running || treeJobs === undefined) return
    if (treeJobsInFlight !== undefined) {
      treeJobsAgain = true
      return
    }
    const controller = new AbortController()
    treeJobsController = controller
    let current: Promise<void>
    current = treeJobs(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.tree_jobs_error", undefined, error)
      })
      .finally(() => {
        if (treeJobsInFlight === current) treeJobsInFlight = undefined
        if (treeJobsController === controller) treeJobsController = undefined
        if (treeJobsAgain) {
          treeJobsAgain = false
          runTreeJobsNow()
        }
      })
    treeJobsInFlight = current
  }
  const unsubscribeTreeJobs = treeJobs === undefined ? undefined : options.subscribeTreeJobs?.(runTreeJobsNow)
  if (treeJobs !== undefined) runTreeJobsNow()
  const treeJobsTimer = treeJobs === undefined || treeJobsIntervalMs === undefined
    ? undefined
    : setInterval(runTreeJobsNow, treeJobsIntervalMs)
  treeJobsTimer?.unref?.()

  let webhooksController: AbortController | undefined
  let webhooksInFlight: Promise<void> | undefined
  let webhooksAgain = false
  const runWebhooksNow = (): void => {
    if (!running || webhookDeliveries === undefined) return
    if (webhooksInFlight !== undefined) {
      webhooksAgain = true
      return
    }
    const controller = new AbortController()
    webhooksController = controller
    let current: Promise<void>
    current = webhookDeliveries(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.webhook_deliveries_error", undefined, error)
      })
      .finally(() => {
        if (webhooksInFlight === current) webhooksInFlight = undefined
        if (webhooksController === controller) webhooksController = undefined
        if (webhooksAgain) {
          webhooksAgain = false
          runWebhooksNow()
        }
      })
    webhooksInFlight = current
  }
  const unsubscribeWebhooks = webhookDeliveries === undefined ? undefined : options.subscribeWebhookDeliveries?.(runWebhooksNow)
  if (webhookDeliveries !== undefined) runWebhooksNow()
  const webhooksTimer = webhookDeliveries === undefined || webhookDeliveriesIntervalMs === undefined
    ? undefined
    : setInterval(runWebhooksNow, webhookDeliveriesIntervalMs)
  webhooksTimer?.unref?.()

  let dreamsController: AbortController | undefined
  let dreamsInFlight: Promise<void> | undefined
  let dreamsAgain = false
  const runDreamsNow = (): void => {
    if (!running || memoryDreams === undefined) return
    if (dreamsInFlight !== undefined) {
      dreamsAgain = true
      return
    }
    const controller = new AbortController()
    dreamsController = controller
    let current: Promise<void>
    current = memoryDreams(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.memory_dreams_error", undefined, error)
      })
      .finally(() => {
        if (dreamsInFlight === current) dreamsInFlight = undefined
        if (dreamsController === controller) dreamsController = undefined
        if (dreamsAgain) {
          dreamsAgain = false
          runDreamsNow()
        }
      })
    dreamsInFlight = current
  }
  const unsubscribeDreams = memoryDreams === undefined ? undefined : options.subscribeMemoryDreams?.(runDreamsNow)
  if (memoryDreams !== undefined) runDreamsNow()
  const dreamsTimer = memoryDreams === undefined || memoryDreamsIntervalMs === undefined
    ? undefined
    : setInterval(runDreamsNow, memoryDreamsIntervalMs)
  dreamsTimer?.unref?.()

  let knowledgeController: AbortController | undefined
  let knowledgeInFlight: Promise<void> | undefined
  let knowledgeAgain = false
  const runKnowledgeNow = (): void => {
    if (!running || knowledge === undefined) return
    if (knowledgeInFlight !== undefined) {
      knowledgeAgain = true
      return
    }
    const controller = new AbortController()
    knowledgeController = controller
    let current: Promise<void>
    current = knowledge(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.knowledge_error", undefined, error)
      })
      .finally(() => {
        if (knowledgeInFlight === current) knowledgeInFlight = undefined
        if (knowledgeController === controller) knowledgeController = undefined
        if (knowledgeAgain) {
          knowledgeAgain = false
          runKnowledgeNow()
        }
      })
    knowledgeInFlight = current
  }
  const unsubscribeKnowledge = knowledge === undefined ? undefined : options.subscribeKnowledge?.(runKnowledgeNow)
  if (knowledge !== undefined) runKnowledgeNow()
  const knowledgeTimer = knowledge === undefined || knowledgeIntervalMs === undefined
    ? undefined
    : setInterval(runKnowledgeNow, knowledgeIntervalMs)
  knowledgeTimer?.unref?.()

  let memoryLifecycleController: AbortController | undefined
  let memoryLifecycleInFlight: Promise<void> | undefined
  const runMemoryLifecycle = (): void => {
    if (!running || memoryLifecycle === undefined || memoryLifecycleInFlight !== undefined) return
    const controller = new AbortController()
    memoryLifecycleController = controller
    let current: Promise<void>
    current = memoryLifecycle(controller.signal)
      .catch((error: unknown) => {
        log.error("worker.memory_lifecycle_error", undefined, error)
      })
      .finally(() => {
        if (memoryLifecycleInFlight === current) memoryLifecycleInFlight = undefined
        if (memoryLifecycleController === controller) memoryLifecycleController = undefined
      })
    memoryLifecycleInFlight = current
  }
  if (memoryLifecycle !== undefined) runMemoryLifecycle()
  const memoryLifecycleTimer = memoryLifecycle === undefined || memoryLifecycleIntervalMs === undefined
    ? undefined
    : setInterval(runMemoryLifecycle, memoryLifecycleIntervalMs)
  memoryLifecycleTimer?.unref?.()

  let stopped: Promise<void> | undefined
  let drained: Promise<DrainResult> | undefined
  return {
    drain({ deadlineMs, settleMs = 2_000, signal }) {
      drained ??= (async () => {
        // Stop claiming: loops exit after their current job, and sleeping loops are woken so they do not wait out the
        // backoff.
        running = false
        wakeIdleWorkers()
        const settled = Promise.all(loops).then(() => true)
        // `signal` cuts the deadline short (a second SIGTERM).
        const cut = new Promise<boolean>((resolve) => {
          if (signal?.aborted === true) resolve(false)
          signal?.addEventListener("abort", () => resolve(false), { once: true })
        })
        if (await Promise.race([settled, delay(deadlineMs).then(() => false), cut])) {
          return { finishedInTime: true, released: 0, cancelled: 0 }
        }
        let released = 0
        let cancelled = 0
        for (const entry of inFlightFor(workerIds)) {
          try {
            const outcome = await releaseLeasedJob(engine.db, entry.lease)
            if (outcome === "released") released += 1
            if (outcome === "cancelled") cancelled += 1
          } catch (error) {
            // The hand-back failed (database unreachable): reclaim requeues the job after the lease expires, which
            // spends one attempt but loses no job.
            log.error("worker.drain_release_failed", { job_id: entry.lease.id }, error)
          }
          entry.abort.abort("worker_shutdown")
        }
        log.warn("worker.drained", { released, cancelled, deadline_ms: deadlineMs })
        await Promise.race([settled, delay(settleMs)])
        return { finishedInTime: false, released, cancelled }
      })()
      return drained
    },
    stop() {
      stopped ??= (async () => {
        running = false
        clearInterval(reclaimTimer)
        clearInterval(cleanupTimer)
        if (pendingAgeTimer !== undefined) clearInterval(pendingAgeTimer)
        if (cloudMaintenanceTimer !== undefined) clearInterval(cloudMaintenanceTimer)
        if (projectionReconcileTimer !== undefined) clearInterval(projectionReconcileTimer)
        if (providerCallRetentionTimer !== undefined) clearInterval(providerCallRetentionTimer)
        if (treeJobsTimer !== undefined) clearInterval(treeJobsTimer)
        unsubscribeTreeJobs?.()
        treeJobsController?.abort(new Error("worker pool stopped"))
        if (webhooksTimer !== undefined) clearInterval(webhooksTimer)
        unsubscribeWebhooks?.()
        webhooksController?.abort(new Error("worker pool stopped"))
        if (dreamsTimer !== undefined) clearInterval(dreamsTimer)
        unsubscribeDreams?.()
        dreamsController?.abort(new Error("worker pool stopped"))
        if (knowledgeTimer !== undefined) clearInterval(knowledgeTimer)
        unsubscribeKnowledge?.()
        knowledgeController?.abort(new Error("worker pool stopped"))
        if (memoryLifecycleTimer !== undefined) clearInterval(memoryLifecycleTimer)
        memoryLifecycleController?.abort(new Error("worker pool stopped"))
        cloudMaintenanceController?.abort(new Error("worker pool stopped"))
        projectionReconcileController?.abort(new Error("worker pool stopped"))
        providerCallRetentionController?.abort(new Error("worker pool stopped"))
        // Do not wait out the backoff: a sleeping loop may sleep up to `maxPollMs`, and shutdown must reach
        // `db.close()` quickly. Without the close the WAL can be corrupted and the database fail to open.
        wakeIdleWorkers()
        // A lexeme side table vacuum may be in progress (minutes on a large table): abort it so shutdown does not wait.
        lexemeVacuumController.abort()
        await Promise.all([
          watchdog?.stop() ?? Promise.resolve(),
          ...loops,
          cleanupInFlight ?? Promise.resolve(),
          rekeyInFlight ?? Promise.resolve(),
          removalsInFlight ?? Promise.resolve(),
          pendingAgeInFlight ?? Promise.resolve(),
          cloudMaintenanceInFlight ?? Promise.resolve(),
          projectionReconcileInFlight ?? Promise.resolve(),
          providerCallRetentionInFlight ?? Promise.resolve(),
          treeJobsInFlight ?? Promise.resolve(),
          webhooksInFlight ?? Promise.resolve(),
          dreamsInFlight ?? Promise.resolve(),
          knowledgeInFlight ?? Promise.resolve(),
          memoryLifecycleInFlight ?? Promise.resolve(),
        ])
        queueStats.addSlots(-lanes.length)
      })()
      return stopped
    },
  }
}
