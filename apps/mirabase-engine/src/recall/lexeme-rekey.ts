import { runAcrossAllTenants, type Db } from "@mirabase/database"

/** Maximum chunks rewritten per entry in one call, which is one `mirabase_entry_lexemes_rekey` transaction. */
export const LEXEME_REKEY_CHUNK_BATCH = 500
/** Maximum consecutive batches per entry in one round; the rest goes to the back of the queue for the next round. */
const BATCHES_PER_VISIT = 4

export type LexemeRekeyRound = {
  /** Entries claimed this round; 0 means the queue is empty. */
  readonly entries: number
  /** Chunks whose keys were written this round. */
  readonly chunks: number
  /** Entries that failed this round; they are requeued at the back and retried next round. */
  readonly failed: number
  readonly error?: unknown
}

/**
 * Writes the keys of the entries recorded in `chunk_lexeme_rekeys` under their current Space (migration 0128).
 *
 * Moving an entry between Spaces or restoring it from the trash does not write keys in the same statement; a trigger on
 * `entries` only queues a row. While a row is queued, lexical retrieval for the affected Spaces uses the statement that
 * does not depend on the side table (`mirabase_fts_candidate_ids` returns NULL), so results stay correct but slower.
 * This function drains the queue:
 *
 * - One entry is processed in batches: each `mirabase_entry_lexemes_rekey(entry, 500)` call is one transaction that
 *   rewrites the next 500 chunks and records its position on the queue row, so a large entry does not hit the statement
 *   timeout and a failure loses one batch.
 * - Entries are claimed round-robin across tenants, least recently attempted first within a tenant. `attempted_at` is
 *   set before the work starts, so a failing or very large entry takes only its own batches per round and does not
 *   block those behind it.
 *
 * Runs across tenants, called periodically once per worker pool. Concurrent processes are safe: the function locks the
 * entry first, so two calls for one entry queue up and the later one continues from the recorded position.
 */
export async function rekeyMovedEntries(
  db: Db,
  limit = 50,
  /**
   * Tests only: smaller batch size and batches per round, so an entry with a dozen chunks exercises batching and
   * requeueing.
   */
  tuning: { readonly chunkBatch?: number; readonly batchesPerVisit?: number } = {},
): Promise<LexemeRekeyRound> {
  const chunkBatch = tuning.chunkBatch ?? LEXEME_REKEY_CHUNK_BATCH
  const batchesPerVisit = tuning.batchesPerVisit ?? BATCHES_PER_VISIT
  return runAcrossAllTenants("lexeme-rekey", async () => {
    // Each tenant contributes its least recently attempted entries, taken in rank order across tenants (every tenant's
    // first, then second, and so on), so one tenant's large move does not starve the others. The tenant list is read by
    // skipping along the (tenant, …) index instead of scanning the whole queue.
    const claimed = await db.query<{ readonly entry_id: string }>(
      `WITH RECURSIVE tenants AS (
         (SELECT r.tenant FROM chunk_lexeme_rekeys AS r ORDER BY r.tenant LIMIT 1)
         UNION ALL
         SELECT (SELECT r.tenant FROM chunk_lexeme_rekeys AS r WHERE r.tenant > t.tenant ORDER BY r.tenant LIMIT 1)
           FROM tenants AS t WHERE t.tenant IS NOT NULL
       ), turns AS (
         SELECT t.tenant, mine.entry_id, mine.turn
           FROM tenants AS t
          CROSS JOIN LATERAL (
            SELECT oldest.entry_id, row_number() OVER () AS turn
              FROM (SELECT r.entry_id FROM chunk_lexeme_rekeys AS r WHERE r.tenant = t.tenant
                     ORDER BY r.attempted_at NULLS FIRST, r.requested_at LIMIT $1) AS oldest) AS mine
          WHERE t.tenant IS NOT NULL
       )
       UPDATE chunk_lexeme_rekeys AS r SET attempted_at = clock_timestamp()
        WHERE r.entry_id IN (SELECT turns.entry_id FROM turns ORDER BY turns.turn, turns.tenant LIMIT $1)
       RETURNING r.entry_id`,
      [limit],
    )
    const entries = [...new Set(claimed.rows.map((row) => row.entry_id))]
    let chunks = 0
    let failed = 0
    let error: unknown
    for (const entry of entries) {
      try {
        for (let visit = 0; visit < batchesPerVisit; visit += 1) {
          const written = Number(await db.transaction(async (tx) =>
            (await tx.query<{ readonly written: number }>(
              "SELECT mirabase_entry_lexemes_rekey($1, $2) AS written", [entry, chunkBatch])).rows[0]?.written ?? 0))
          chunks += written
          if (written < chunkBatch) break
        }
      } catch (caught) {
        failed += 1
        error = caught
      }
    }
    return { entries: entries.length, chunks, failed, ...(error === undefined ? {} : { error }) }
  })
}
