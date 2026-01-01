import type { Engine } from "../../engine.js"
import type { RecencyIntent } from "../../recall/answer-dates.js"
import type { CandidateRef } from "../../recall/recall-candidates.js"
import { compileCandidateFilter, type CandidateFilter } from "../../recall/recall-scope.js"

/**
 * Maximum entries pinned by saved time, also capped by top_k. Pinned entries go first in the evidence and may bypass
 * the floor (`RecencyIntent.bypassFloor`), so only a few are added. The prompt reports this number
 * (`AnswerRequestInfo.recency.limit`).
 */
export const RECENT_ENTRY_PINS = 3

/**
 * Selects the most recently saved entries in scope (by `entries.created_at`) and returns the first chunk of each
 * current version as a candidate.
 *
 * The scope uses the same `CandidateFilter` as retrieval (tenant, Spaces, liveness and tier conditions). Only candidate
 * identities are returned; text and authorization are rehydrated and rechecked from PostgreSQL by
 * `selectAuthorizedRecallHits`, like every other candidate branch.
 */
export async function loadRecentEntryCandidates(
  engine: Engine,
  filter: CandidateFilter,
  intent: RecencyIntent,
  limit: number,
): Promise<readonly CandidateRef[]> {
  const scope = compileCandidateFilter(filter)
  const params = [...scope.params]
  const clauses = [...scope.clauses]
  if (intent.kind === "window") {
    clauses.push(`en.created_at >= $${params.push(intent.from.toISOString())}::timestamptz`)
    if (intent.to !== undefined) clauses.push(`en.created_at < $${params.push(intent.to.toISOString())}::timestamptz`)
  }
  const limitParam = `$${params.push(limit)}`
  const result = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `SELECT first.id AS chunk_id, en.id AS entry_id
       FROM entries en
       JOIN LATERAL (
         SELECT c.id FROM chunks c
          WHERE c.entry_id = en.id AND c.version_id = en.current_version_id
          ORDER BY c.seq LIMIT 1
       ) first ON TRUE
      WHERE ${clauses.join(" AND ")}
      ORDER BY en.created_at DESC, en.id DESC
      LIMIT ${limitParam}`,
    params,
  )
  // The score is a placeholder: these candidates are selected by saved time (see `pinned`).
  return result.rows.map((row) => ({ chunkId: row.chunk_id, entryId: row.entry_id, score: 0 }))
}
