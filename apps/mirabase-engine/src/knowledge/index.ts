import { knowledgeTopicsEnabled } from "../developer-api/knowledge-topics-config.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import { sweepKnowledgeRuns } from "./runs-store.js"
import { KNOWLEDGE_SCHEDULE_INTERVAL_MS, KNOWLEDGE_SCHEDULE_MAX_SPACES, scheduleDueTopicRuns } from "./scheduler.js"
import { claimAndRunKnowledge, type RunKnowledgeOptions } from "./topics/runner.js"

/**
 * The knowledge layer's background work (phase 2a: topics). Engine-internal and open source. Phase 1's knowledge map
 * reads topics through `listTopicsForCaller` (`topics/read.ts`); the owner's commands are in `topics/commands.ts`.
 *
 * Off means no statement: with the developer API or `MIRABASE_KNOWLEDGE_TOPICS` off, `knowledgeWorkerOptions` is `{}`
 * (the pool starts no timer) and `runKnowledge` returns before touching the database.
 */
export { listTopicsForCaller, type CallerTopic, type CallerTopics } from "./topics/read.js"
export { renameTopic, startTopicsRun, undoTopicsRun, unlockTopicLabel, type UndoOutcome } from "./topics/commands.js"
export type { TopicsHooks, RunKnowledgeOptions } from "./topics/runner.js"

/** Interval of periodic claiming; a manual run started in this process wakes the runner at once. */
export const KNOWLEDGE_INTERVAL_MS = 30_000
const SCHEDULE_RETRY_MS = 60_000
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000

let lastScheduledAt: number | undefined
let lastRetentionAt: number | undefined

const listeners = new Set<() => void>()

/** In-process hint after a manual run commits; losing it only delays the run to the next period. */
export function wakeKnowledgeRunner(): void {
  for (const listener of listeners) listener()
}

function onKnowledgeQueued(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export type RunKnowledgeRoundOptions = RunKnowledgeOptions & {
  /** Schedule timed runs first: rate-limited per process by default; tests pass `true` or `false`. */
  readonly schedule?: boolean
  /** Sweep retention first: rate-limited per process by default; tests pass `true` or `false`. */
  readonly retention?: boolean
}

/** One round: retention (every 6 hours), scheduling (every 10 minutes), then claim and run. Returns the runs executed. */
export async function runKnowledge(engine: Engine, options: RunKnowledgeRoundOptions = {}): Promise<number> {
  if (!knowledgeTopicsEnabled(engine.env)) return 0
  const now = performance.now()
  if (options.retention ?? (lastRetentionAt === undefined || now - lastRetentionAt >= RETENTION_INTERVAL_MS)) {
    lastRetentionAt = now
    try {
      const deleted = await sweepKnowledgeRuns(engine.db, options.signal === undefined ? {} : { signal: options.signal })
      if (deleted > 0) log.info("knowledge.retention_swept", { deleted })
    } catch (error) {
      if (options.retention === true) throw error
      log.error("knowledge.retention_failed", {}, error)
    }
  }
  let forced = options.schedule
  const schedule = async (): Promise<void> => {
    const at = performance.now()
    const due = forced ?? (lastScheduledAt === undefined || at - lastScheduledAt >= KNOWLEDGE_SCHEDULE_INTERVAL_MS)
    forced = forced === undefined ? undefined : false
    if (!due) return
    lastScheduledAt = at
    try {
      const scheduled = await scheduleDueTopicRuns(engine.db)
      if (scheduled > 0) log.info("knowledge.scheduled", { runs: scheduled, cap: KNOWLEDGE_SCHEDULE_MAX_SPACES })
    } catch (error) {
      if (options.schedule === true) throw error
      lastScheduledAt = at - KNOWLEDGE_SCHEDULE_INTERVAL_MS + SCHEDULE_RETRY_MS
      log.error("knowledge.schedule_failed", {}, error)
    }
  }
  return claimAndRunKnowledge(engine, { ...options, beforeClaim: schedule })
}

export type KnowledgeWorkerOptions = {
  readonly runKnowledge?: (signal: AbortSignal) => Promise<void>
  readonly knowledgeIntervalMs?: number
  readonly subscribeKnowledge?: (wake: () => void) => () => void
}

/** Worker pool hook group; `{}` when either switch is off, so the pool starts no timer. */
export function knowledgeWorkerOptions(engine: Engine): KnowledgeWorkerOptions {
  if (!knowledgeTopicsEnabled(engine.env)) return {}
  return {
    knowledgeIntervalMs: KNOWLEDGE_INTERVAL_MS,
    runKnowledge: async (signal) => {
      await runKnowledge(engine, { signal })
    },
    subscribeKnowledge: onKnowledgeQueued,
  }
}
