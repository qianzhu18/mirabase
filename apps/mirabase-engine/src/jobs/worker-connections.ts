import { DEFAULT_ENRICH_WORKER_COUNT, DEFAULT_MEDIA_WORKER_COUNT, resolveLaneWorkerCounts } from "./worker-pool.js"

/**
 * Connections a worker process keeps free besides one per lane: lease reclaim, watchdog, queue metrics, sweeps,
 * re-embedding at startup, and the HTTP health checks and read path.
 */
export const WORKER_POOL_HEADROOM = 4

const MEDIA_ENV = "MIRABASE_MEDIA_WORKERS"
const ENRICH_ENV = "MIRABASE_ENRICH_WORKERS"

export type WorkerLanes = { readonly media: number; readonly enrich: number; readonly loops: number }

/**
 * Returns the lane counts of the two slow lanes, derived from the connection pool. Only for processes that start a
 * worker pool.
 *
 * - A set `MIRABASE_MEDIA_WORKERS` / `MIRABASE_ENRICH_WORKERS` is used as is (an invalid value fails at startup).
 * - An unset one takes what the pool allows, up to the default 2: pool minus fast lanes, minus the lane that is set,
 *   minus `WORKER_POOL_HEADROOM`, split evenly, at least 1 each. Pool 10 with 4 fast lanes gives 1 + 1; pool 12 or more
 *   gives 2 + 2.
 * - If the pool is still too small, the process fails at startup and names the setting to change. An engine that is up
 *   but answers nothing is much harder to diagnose.
 */
export function resolveWorkerLanes(env: Readonly<Record<string, string | undefined>>, poolSize: number, workerCount: number): WorkerLanes {
  const configured = resolveLaneWorkerCounts(env)
  const isSet = (name: string): boolean => (env[name]?.trim() ?? "") !== ""
  const unset = [MEDIA_ENV, ENRICH_ENV].filter((name) => !isSet(name))
  const fixed = (isSet(MEDIA_ENV) ? configured.media : 0) + (isSet(ENRICH_ENV) ? configured.enrich : 0)
  const share = unset.length === 0 ? 0 : Math.max(1, Math.floor((poolSize - workerCount - fixed - WORKER_POOL_HEADROOM) / unset.length))
  const media = isSet(MEDIA_ENV) ? configured.media : Math.min(DEFAULT_MEDIA_WORKER_COUNT, share)
  const enrich = isSet(ENRICH_ENV) ? configured.enrich : Math.min(DEFAULT_ENRICH_WORKER_COUNT, share)
  const loops = workerCount + media + enrich
  if (poolSize < loops + WORKER_POOL_HEADROOM) {
    throw new Error(
      `MIRABASE_DB_POOL_SIZE=${String(poolSize)} is too small: ${String(loops)} worker loops (MIRABASE_WORKERS=${String(workerCount)} + ${MEDIA_ENV}=${String(media)}`
        + ` + ${ENRICH_ENV}=${String(enrich)}), each holding one connection while it runs a job, plus ${String(WORKER_POOL_HEADROOM)} for lease recovery, the watchdog, metrics, `
        + `sweeps and reads; raise MIRABASE_DB_POOL_SIZE to at least ${String(loops + WORKER_POOL_HEADROOM)}, or run fewer loops`,
    )
  }
  return { media, enrich, loops }
}
