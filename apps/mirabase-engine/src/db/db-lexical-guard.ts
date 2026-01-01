/**
 * Startup check that the lexeme side table `chunk_lexemes` (migration 0128) has the expected shape for this role and
 * connection.
 *
 * Lexical candidates come from `chunk_lexemes` through `mirabase_fts_candidate_ids`. Tenant isolation relies on the
 * read policy of that table, and completeness on two sync triggers on `chunks` and `entries`. None of the following
 * defects makes any request fail:
 *
 * - A sync trigger is missing, disabled or altered, or the session of the role defaults to
 *   `session_replication_role = replica`: new chunks do not reach the side table and lexical retrieval silently returns
 *   fewer results.
 * - The foreign key is missing: deleted chunks remain in the side table.
 * - An extra policy on the side table: policies are ORed, so the read policy condition can no longer serve as an index
 *   condition and every search scans the table; a permissive extra policy also widens what can be read.
 * - The role is not subject to row-level security on the side table: reads are no longer limited to the session tenant.
 * - Missing EXECUTE on the function or SELECT / INSERT / DELETE on the table: the lexical branch of `/v2` fails on
 *   every request and chunk writes fail.
 * - The index is missing or invalid, `fastupdate` is on, or the planner settings of the candidate function are removed:
 *   results are correct but slow.
 * - The secret row is missing: chunk writes fail and retrieval falls back to the previous statement. The secret was
 *   replaced (fingerprint mismatch): no existing key matches.
 * - A trigger or rule on the side table that the migration did not create, or another trigger function that modifies
 *   it: rows written by the sync triggers are dropped or deleted afterwards.
 * - Function volatility was changed: a candidate function that is not STABLE uses a different snapshot from the outer
 *   statement and loses documents during an index rebuild; a policy function that is not STABLE cannot serve as an
 *   index condition.
 *
 * As in `db-rls-guard.ts`, the shape is checked once at open and the service does not start when it is wrong. A
 * database whose triggers are `ENABLE ALWAYS` is healthy.
 *
 * Data sample (`checkLexicalIndexSample`): the shape can be right while the data is wrong, for example after a restore
 * without the side table data or after the triggers were bypassed. At open a couple of dozen chunks are sampled, each
 * under its own tenant, and their side table rows are compared with freshly computed ones; entries waiting for a
 * rewrite after a Space move are skipped.
 *
 * A failed sample does not block startup. It writes `chunk_lexemes:distrusted` to `meta` and logs an error; while the
 * marker exists `mirabase_fts_candidate_ids` returns NULL for everyone and lexical retrieval uses the statement from
 * before 0128, which is slower but complete. One bad row should not stop the whole service. The marker stays until the
 * table is repaired; see the header of `migrations/0128-chunk-lexemes.ts`.
 */

import { randomBytes } from "node:crypto"

import { runAcrossAllTenants, runInTenantScope, type Db, type Queryable } from "@mirabase/database"

import {
  CHUNK_LEXEMES_DISTRUST_KEY,
  CHUNK_LEXEMES_TABLE,
  FTS_PROBE_GUC,
  LEXICAL_INDEX_ENABLING,
  CHUNK_LEXEME_FUNCTION_CONTRACT,
  CHUNK_LEXEME_POLICIES_SQL,
  CHUNK_LEXEME_SHAPE_SQL,
  chunkLexemePolicyMismatch,
  chunkLexemeShapeFault,
  type ChunkLexemeFault,
  type ChunkLexemePolicyRow,
  type ChunkLexemeShape,
} from "../migrations/chunk-lexemes-schema.js"

export type LexicalIndexFault = ChunkLexemeFault

export class LexicalIndexUnusableError extends Error {
  override readonly name = "LexicalIndexUnusableError"
  constructor(readonly fault: LexicalIndexFault, readonly detail: string) {
    super(
      `the lexical side table ${CHUNK_LEXEMES_TABLE} is not as migration 0128 left it (${fault}${detail === "" ? "" : `: ${detail}`}). `
        + "serving with it would silently drop lexical results, fall back to full scans or widen what is readable, so the engine refuses to start. "
        + "fix: rerun the migration command with the migration role; if the objects were changed by hand, restore them as described at the top of migrations/0128-chunk-lexemes.ts",
    )
  }
}

/** Throws when the shape is wrong, so that the service does not start. */
export async function assertLexicalIndexUsable(queryable: Pick<Queryable, "query">): Promise<void> {
  const shape = (await queryable.query<ChunkLexemeShape>(
    CHUNK_LEXEME_SHAPE_SQL, [CHUNK_LEXEME_FUNCTION_CONTRACT.map((entry) => entry.signature)])).rows[0]
  if (shape === undefined) throw new Error("the lexical side-table probe returned no rows")
  const fault = chunkLexemeShapeFault(shape, true)
  if (fault !== undefined) throw new LexicalIndexUnusableError(fault.fault, fault.detail)
  const mismatch = chunkLexemePolicyMismatch((await queryable.query<ChunkLexemePolicyRow>(CHUNK_LEXEME_POLICIES_SQL)).rows,
    shape.distrust_flag === LEXICAL_INDEX_ENABLING)
  if (mismatch !== undefined) throw new LexicalIndexUnusableError("policies_outside_contract", mismatch)
}

/** Number of chunks sampled, one primary-key statement each. */
export const LEXICAL_INDEX_SAMPLE_SIZE = 24

/**
 * Samples the side table data (see the file header). Returns a description of the first mismatching chunk, or undefined
 * when all match. On a mismatch the distrust marker has already been written to `meta`. A database that already has the
 * marker is not sampled again.
 */
export async function checkLexicalIndexSample(
  db: Pick<Db, "query" | "transaction">,
  /** Test only: the ids to start sampling from. */
  starts: readonly string[] = Array.from({ length: LEXICAL_INDEX_SAMPLE_SIZE }, () => `chk_${randomBytes(8).toString("hex")}`),
): Promise<string | undefined> {
  const flagged = await db.query<{ readonly value: string }>("SELECT value FROM meta WHERE key = $1", [CHUNK_LEXEMES_DISTRUST_KEY])
  if (flagged.rows[0] !== undefined) return flagged.rows[0].value
  // Chunk ids are random hex, so taking the first chunk at or after each random start samples the database roughly
  // uniformly.
  const picked = await runAcrossAllTenants("lexical-index-sample", () => db.query<{ readonly id: string; readonly tenant: string; readonly entry_id: string }>(
    `SELECT DISTINCT found.id, e.tenant, e.id AS entry_id
       FROM unnest($1::text[]) AS start(id)
      CROSS JOIN LATERAL (SELECT c.id, c.entry_id FROM chunks AS c WHERE c.id >= start.id ORDER BY c.id LIMIT 1) AS found
       JOIN entries AS e ON e.id = found.entry_id
      UNION
     SELECT found.id, e.tenant, e.id
       FROM (SELECT c.id, c.entry_id FROM chunks AS c ORDER BY c.id LIMIT 1) AS found
       JOIN entries AS e ON e.id = found.entry_id`,
    [[...starts]]))
  for (const chunk of picked.rows) {
    // A chunk whose tenant is outside the value set of session tenants never enters the side table, and no session can
    // read it.
    if (!/^[A-Za-z0-9._:@-]{1,256}$/u.test(chunk.tenant)) continue
    const verdict = await runInTenantScope(chunk.tenant, () => db.transaction(async (tx) => {
      await tx.query("SELECT set_config($1, $2, true)", [FTS_PROBE_GUC, `e${chunk.entry_id}`])
      // One statement, one snapshot: the chunk, its entry and the side table rows are from the same instant.
      return (await tx.query<{ readonly verdict: string }>(
        `SELECT CASE
                  WHEN EXISTS (SELECT 1 FROM chunk_lexeme_rekeys AS r WHERE r.entry_id = e.id) THEN 'pending'
                  WHEN e.memory_scope IS NOT NULL OR e.deleted OR e.superseded_by IS NOT NULL
                       OR c.version_id IS DISTINCT FROM e.current_version_id
                    THEN CASE WHEN EXISTS (SELECT 1 FROM ${CHUNK_LEXEMES_TABLE} AS l WHERE l.chunk_id = c.id) THEN 'unexpected_row'
                              ELSE 'ok' END
                  WHEN (SELECT l.keys FROM ${CHUNK_LEXEMES_TABLE} AS l WHERE l.chunk_id = c.id)
                       IS NOT DISTINCT FROM mirabase_fts_keys(e.tenant, e.collection_id, e.id, c.fts) THEN 'ok'
                  WHEN EXISTS (SELECT 1 FROM ${CHUNK_LEXEMES_TABLE} AS l WHERE l.chunk_id = c.id) THEN 'keys_differ'
                  ELSE 'row_missing'
                END AS verdict
           FROM chunks AS c JOIN entries AS e ON e.id = c.entry_id
          WHERE c.id = $1`,
        [chunk.id])).rows[0]?.verdict
    }))
    // A chunk deleted between the two statements (undefined verdict) does not count.
    if (verdict === undefined || verdict === "ok" || verdict === "pending") continue
    const reason = `${verdict}: chunk ${chunk.id}`
    await db.query("INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING", [CHUNK_LEXEMES_DISTRUST_KEY, reason])
    return reason
  }
  return undefined
}

/**
 * For the worker gauges and logs: the number of entries waiting for keys, the distrust marker (undefined when absent)
 * and the age in seconds of the oldest removal mark (0 when there is none). One round trip.
 */
export async function lexicalIndexHealth(db: Pick<Db, "query">): Promise<{ readonly pendingEntries: number; readonly distrusted: string | undefined; readonly oldestMarkAgeSeconds: number }> {
  const row = (await runAcrossAllTenants("lexical-index-health", () => db.query<{ readonly pending: number; readonly distrusted: string | null; readonly oldest: number }>(
    `SELECT (SELECT count(DISTINCT r.entry_id)::int FROM chunk_lexeme_rekeys AS r) AS pending,
            (SELECT m.value FROM meta AS m WHERE m.key = $1) AS distrusted,
            COALESCE((SELECT extract(epoch FROM clock_timestamp() - min(x.marked_at))::float8 FROM chunk_lexeme_removals AS x), 0) AS oldest`,
    [CHUNK_LEXEMES_DISTRUST_KEY]))).rows[0]
  return { pendingEntries: row?.pending ?? 0, distrusted: row?.distrusted ?? undefined, oldestMarkAgeSeconds: Number(row?.oldest ?? 0) }
}
