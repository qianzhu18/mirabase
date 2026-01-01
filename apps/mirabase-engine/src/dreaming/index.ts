import { memoryDreamingEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import { sweepClosedDreamProposals } from "./proposals.js"
import { claimAndRunDreams, DREAM_CONCURRENCY, type RunDreamsOptions } from "./runner.js"
import { sweepDanglingDreamState, sweepFinishedDreamRuns } from "./runs-store.js"
import { DREAM_SCHEDULE_FULL_SCAN_INTERVAL_MS, DREAM_SCHEDULE_INTERVAL_MS, DREAM_SCHEDULE_MAX_CELLS, scheduleDueDreams } from "./scheduler.js"
import { onDreamQueued } from "./wakeup.js"

export type { DreamHooks, RunDreamsOptions } from "./runner.js"
export { wakeDreamRunner } from "./wakeup.js"

/**
 * Interval of periodic claiming. Within a process the runner is woken directly; across processes this interval applies.
 */
export const MEMORY_DREAMS_INTERVAL_MS = 10_000

const SCHEDULE_RETRY_MS = 60_000

/** Monotonic time of the last scheduling in this process, used only for rate limiting, not as a cursor. */
let lastScheduledAt: number | undefined
/**
 * Monotonic time of the last full scan in this process. Undefined before the first round, which is always a full scan.
 */
let lastFullScanAt: number | undefined

export type RunMemoryDreamsOptions = RunDreamsOptions & {
  /**
   * Whether to schedule timed runs first. By default rate-limited per process (once per 10 minutes); tests pass `true`
   * to force or `false` to skip.
   */
  readonly schedule?: boolean
}

/**
 * Entry point of the runner, called by the worker pool's periodic hook and by tests. Does nothing unless both switches
 * are on. Returns the number of runs executed.
 */
export async function runMemoryDreams(engine: Engine, options: RunMemoryDreamsOptions = {}): Promise<number> {
  if (!memoryDreamingEnabled(engine.env)) return 0
  let forced = options.schedule
  // Scheduling is checked before every claim, not once per round: a round does not end while a long run is in progress.
  const schedule = async (): Promise<void> => {
    const now = performance.now()
    const due = forced ?? (lastScheduledAt === undefined || now - lastScheduledAt >= DREAM_SCHEDULE_INTERVAL_MS)
    forced = forced === undefined ? undefined : false
    if (!due) return
    lastScheduledAt = now
    // Full scan when forced, on the first scheduling of the process, or 6 hours after the last full scan. Otherwise
    // only recently active cells are scanned.
    const full = forced !== undefined || lastFullScanAt === undefined || now - lastFullScanAt >= DREAM_SCHEDULE_FULL_SCAN_INTERVAL_MS
    let scheduled: number
    try {
      scheduled = await scheduleDueDreams(engine.db, full ? "full" : "recent")
    } catch (error) {
      if (forced !== undefined) throw error
      // A scheduling failure does not block claiming. Retry in one minute instead of the full interval or on every
      // claim.
      lastScheduledAt = now - DREAM_SCHEDULE_INTERVAL_MS + SCHEDULE_RETRY_MS
      log.error("memory_dream.schedule_failed", { scan: full ? "full" : "recent" }, error)
      return
    }
    // A full scan that filled a whole batch has backlog: it is not recorded, so the next scheduling is a full scan
    // again.
    if (full && scheduled < DREAM_SCHEDULE_MAX_CELLS) lastFullScanAt = now
    if (scheduled > 0) log.info("memory_dream.scheduled", { runs: scheduled })
  }
  return claimAndRunDreams(engine, { ...options, beforeClaim: schedule })
}

export type DreamingWorkerOptions = {
  readonly runMemoryDreams?: (signal: AbortSignal) => Promise<void>
  readonly memoryDreamsIntervalMs?: number
  readonly subscribeMemoryDreams?: (wake: () => void) => () => void
}

/**
 * Third hook group of the worker pool, shared by the `server.ts` and `runtime/index.ts` wiring. An empty object when
 * either switch is off, so the pool starts no timer.
 */
export function dreamingWorkerOptions(engine: Engine): DreamingWorkerOptions {
  if (!memoryDreamingEnabled(engine.env)) return {}
  return {
    memoryDreamsIntervalMs: MEMORY_DREAMS_INTERVAL_MS,
    runMemoryDreams: async (signal) => {
      await runMemoryDreams(engine, { signal, concurrency: DREAM_CONCURRENCY })
    },
    subscribeMemoryDreams: onDreamQueued,
  }
}

const DANGLING_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000
let lastDanglingSweepAt: number | undefined

/**
 * Retention sweep: runs and closed proposals after 90 days; dangling marks, served rows and vetoes once a day. Issues
 * statements only when both switches are on.
 */
export async function sweepDreamingRetention(engine: Engine, signal: AbortSignal): Promise<void> {
  if (!memoryDreamingEnabled(engine.env)) return
  const runs = await sweepFinishedDreamRuns(engine.db, { signal })
  if (runs > 0) log.info("memory_dream.retention_swept", { deleted: runs })
  const proposals = await sweepClosedDreamProposals(engine.db, { signal })
  if (proposals > 0) log.info("memory_dream.proposals_swept", { deleted: proposals })
  const now = performance.now()
  if (lastDanglingSweepAt !== undefined && now - lastDanglingSweepAt < DANGLING_SWEEP_INTERVAL_MS) return
  lastDanglingSweepAt = now
  const dangling = await sweepDanglingDreamState(engine.db, { signal })
  if (dangling > 0) log.info("memory_dream.dangling_swept", { deleted: dangling })
}
