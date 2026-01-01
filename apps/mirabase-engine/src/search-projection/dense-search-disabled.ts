import type { DenseCandidateIndex } from "./search-index.js"
import type { EntryCentroidCandidateIndex } from "./qdrant/centroid-candidate-index.js"

/**
 * Read ports for a developer API deployment that has no dense search by configuration:
 * `MIRABASE_SEARCH_PROJECTION_STORE=off`, or `pg` without `MIRABASE_PG_DENSE_SEARCH=on` (with the developer API off the
 * ports stay absent and recall counts `not_configured`, `recall/recall-dense-degraded.test.ts`). Both are documented
 * lexical-only modes, so they return no candidates instead of being absent. An absent port means "should be there but is not" (`DenseCandidateIndexUnavailableError` in
 * `recall/recall-candidates.ts`): recall logs `cloud_retrieval.branch_failed` at error level and counts a degraded
 * recall on every search, and `ingest/stage-relate.ts` warns on every entry. Neither is true of a deployment that chose
 * text-only search; the startup banner and one `search_projection.dense_disabled` log line say it once instead.
 */
export const DISABLED_DENSE_CANDIDATE_INDEX: DenseCandidateIndex & { readonly disabled: true } = Object.freeze({
  disabled: true as const,
  searchDense: () => Promise.resolve([]),
})

export const DISABLED_ENTRY_CENTROID_CANDIDATE_INDEX: EntryCentroidCandidateIndex & { readonly disabled: true } = Object.freeze({
  disabled: true as const,
  searchCentroids: () => Promise.resolve([]),
})

/** True when the engine was assembled without dense search on purpose (see above). */
export function denseSearchDisabled(index: DenseCandidateIndex | undefined): boolean {
  return index === DISABLED_DENSE_CANDIDATE_INDEX
}
