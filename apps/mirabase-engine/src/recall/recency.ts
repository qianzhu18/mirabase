import type { ChunkHit } from "./chunk-hit.js"

/**
 * Number of chunks the recency branch takes. They are only guaranteed a place in the rerank pool; order still follows
 * the rerank score.
 */
export const RECENT_BRANCH_CHUNKS = 20

/**
 * Boost for the newest same-topic hit under the `current` intent. An initial value, not tuned on any evaluation; change
 * it on production feedback, not on fixtures.
 */
export const RECENCY_BOOST = 0.1
/**
 * Hits within this distance of the top rerank score count as the same topic. An approximation: the rerank score is the
 * only topic signal here that does not depend on distillation.
 */
export const RECENCY_TOPIC_BAND = 0.1

export type RecencyBoost = { readonly boost: number; readonly band: number }

/**
 * Boosts only the hit with the newest event time among same-topic hits. Uses `event_time`, not write time: historical
 * data can be written late and is not new. With a single time in the band there is nothing to compare and no boost.
 * Ties keep input order.
 */
export function boostNewestOnTopic(hits: readonly ChunkHit[], recency: RecencyBoost): { readonly hits: readonly ChunkHit[]; readonly boosted: number } {
  const top = Math.max(...hits.map((hit) => hit.score))
  const times = new Set(hits.flatMap((hit) => hit.score >= top - recency.band && hit.event_time !== undefined ? [hit.event_time] : []))
  if (times.size < 2) return { hits, boosted: 0 }
  const newest = [...times].reduce((left, right) => (Date.parse(left) >= Date.parse(right) ? left : right))
  let boosted = 0
  const scored = hits.map((hit) => {
    if (hit.event_time !== newest || hit.score < top - recency.band) return hit
    boosted += 1
    return { ...hit, score: hit.score + recency.boost }
  })
  return { hits: [...scored].sort((left, right) => right.score - left.score), boosted }
}

/**
 * What decides whether two pieces of content are the same subject at different times: explicit identity only (the
 * entry, the source web page, a caller-supplied subject key). Names (path, title) are excluded: similar names do not
 * show that the subject is the same (see `sameSubject`).
 */
export type SubjectRef = {
  readonly entryId: string
  /**
   * For entries written from a URL: the normalized source (`mirabase_canonical_source`). Saving the same web page again
   * days later creates a new entry.
   */
  readonly source?: string | undefined
  /** Subjects the caller states with the `subject_key` metadata (may have several values). */
  readonly subjectKeys?: readonly string[] | undefined
}

/**
 * Reports whether two pieces of content are the same subject at different times, the precondition for ranking the newer
 * one first. Only explicit identity counts:
 * - the same entry: versions or passages of one file (still the same entry after a rename or move);
 * - the same web page: entries saved from the same normalized URL;
 * - the same `subject_key` metadata value given by the caller.
 *
 * Similar names do not count: `/team/projects/weekly/borealis-status.md` and `/team/projects/weekly/atlas-status.md`
 * share most of their words but are different subjects. Close rerank scores do not count either. When identity is
 * unclear the order is left unchanged.
 */
export function sameSubject(left: SubjectRef, right: SubjectRef): boolean {
  if (left.entryId === right.entryId) return true
  if (left.source !== undefined && left.source === right.source) return true
  return (left.subjectKeys ?? []).some((key) => right.subjectKeys?.includes(key) === true)
}
