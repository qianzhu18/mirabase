import { sweepDeletedSpaces } from "../space-delete.js"
import type { Engine } from "../../engine.js"
import { log } from "../../observability/logger.js"
import { runMergeJob } from "../branches/merge-job.js"
import { runExport } from "./export.js"
import { runImport } from "./import.js"
import { runTreeJobsWith, TREE_JOB_CONCURRENCY, type RunTreeJobsOptions } from "./runner.js"
import { TREE_DRIVERS } from "./tree-chunks.js"
import { onTreeJobQueued } from "./wakeup.js"

export type { RunTreeJobsOptions, TreeJobHooks } from "./runner.js"
export { wakeTreeJobRunner } from "./wakeup.js"
export { sweepFinishedTreeJobs } from "../../tree-jobs/store.js"
export { sweepExportArtifacts } from "../../tree-jobs/export-store.js"

/** Entry point of the executor, called by the worker pool's periodic hook and by tests. */
export function runTreeJobs(engine: Engine, options: RunTreeJobsOptions = {}): Promise<number> {
  return runTreeJobsWith(engine, { ...TREE_DRIVERS, merge: runMergeJob, export: runExport, import: runImport }, options)
}

/** Interval of periodic claims. Wake-ups cover the same process; these 2 seconds cover other processes. */
export const TREE_JOBS_INTERVAL_MS = 2_000

export type TreeJobWorkerOptions = {
  readonly runTreeJobs?: (signal: AbortSignal) => Promise<void>
  readonly treeJobsIntervalMs?: number
  readonly subscribeTreeJobs?: (wake: () => void) => () => void
}

/**
 * Worker pool hook used by the assembly path, `server.ts`. With the switch off it is an
 * empty object: the pool starts no timer and runs no extra statement.
 */
export function treeJobWorkerOptions(engine: Engine): TreeJobWorkerOptions {
  if (!engine.changeFeed.enabled) return {}
  return {
    treeJobsIntervalMs: TREE_JOBS_INTERVAL_MS,
    runTreeJobs: async (signal) => {
      await runTreeJobs(engine, { signal, concurrency: TREE_JOB_CONCURRENCY })
      // Leftover content of deleted Spaces is cleaned on this tick too (it has its own minimum interval and costs one
      // query when there is nothing to do). Its errors must not affect subtree jobs: it retries next round and its
      // progress is in the database.
      try {
        await sweepDeletedSpaces(engine, { signal })
      } catch (error) {
        if (!signal.aborted) log.error("spaces.deleted_sweep_failed", {}, error)
      }
    },
    subscribeTreeJobs: onTreeJobQueued,
  }
}
