import type { RecallObservedStage, RecallStageTimings } from "@mirabase/retrieval-policy"
import { recallStageDuration } from "../observability/metric-defs.js"
import { recordPhase } from "../observability/request-phases.js"

/**
 * Timing of recall sub-stages.
 *
 * `mirabase_recall_duration_seconds` covers the whole recall; this splits it into stages. The stages are a fixed set of
 * constants, because a metric label needs a known upper bound:
 * - `embed`: embedding the query (one upstream round trip, or an in-process cache hit)
 * - `dense`: vector candidates (the chunk and entry-centroid branches together)
 * - `fts`: PostgreSQL full-text candidates
 * - `rerank`: reranking (near zero with the noop reranker)
 * - `rehydrate`: authorization recheck and reading the text from the database
 */
export const RECALL_STAGES = ["embed", "dense", "fts", "rerank", "rehydrate"] as const
export type RecallStage = (typeof RECALL_STAGES)[number]

/**
 * Times one piece of async work. Failures are recorded too: a dense call that throws at its timeout is the one the
 * latency histogram most needs. Uses `finally` so the success and failure paths cannot diverge.
 */
export async function timeRecallStage<T>(stage: RecallStage, work: () => Promise<T>): Promise<T> {
  const startedAt = Date.now()
  try {
    return await work()
  } finally {
    const elapsed = Date.now() - startedAt
    recallStageDuration.observe({ stage }, elapsed / 1000)
    // The same split per request (`Server-Timing`, `phases` on the access log); concurrent passes are summed.
    recordPhase(`retrieval.${stage}`, elapsed)
  }
}

/** Optional per-request trace alongside the existing aggregate histogram. */
export async function observeRecallStage<T>(
  timings: RecallStageTimings | undefined,
  stage: RecallObservedStage,
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const finish = timings?.start(stage)
  try {
    const result = await work()
    finish?.(signal?.aborted ? "cancelled" : "succeeded")
    return result
  } catch (error) {
    finish?.(signal?.aborted ? "cancelled" : "failed")
    throw error
  }
}

/** Keep synchronous selection/projection synchronous; observation must not create cancellation windows. */
export function observeRecallStageSync<T>(
  timings: RecallStageTimings | undefined,
  stage: RecallObservedStage,
  work: () => T,
): T {
  const finish = timings?.start(stage)
  try {
    const result = work()
    finish?.("succeeded")
    return result
  } catch (error) {
    finish?.("failed")
    throw error
  }
}
