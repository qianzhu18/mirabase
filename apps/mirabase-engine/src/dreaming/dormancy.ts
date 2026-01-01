import type { Db, Transaction } from "@mirabase/database"

import { CANDIDATE_REVIEW_STATE } from "../consolidation/entry-distillation.js"
import { entryInCellSql } from "./cells.js"
import { cellFactsFrom, type D1Scope } from "./d1-quotes.js"
import { maySleepSql } from "./layers.js"
import { confirmedFactSql, dormantMarkSql, dormantVetoSubjectSql, factDigestSql } from "./marks.js"
import type { MemoryDormancyMode } from "./settings.js"

/**
 * Dormancy `dormant(unused)`: deterministic, no model call, runs after D1. Like D1 it has two phases and the lock
 * covers only the second.
 *
 * Compute (one `REPEATABLE READ` read-only transaction, all times compared in the database): a distilled fact of the
 * cell that is current, not a candidate, not confirmed (`confirmedFactSql`), without an effective mark of any reason
 * and outside the `rule` layer is a candidate when all of these hold:
 * - `last = GREATEST(COALESCE(memory_served.last_served_at, f.created_at), ledger.distilled_at)` is more than 90 days
 *   ago. Re-distillation rewrites the same id while `created_at` stays and served counts carry over, so `distilled_at`
 *   keeps new content from inheriting the idle time of the old fact.
 * - At least N − 1 = 2 successful runs of the cell have `started_at > last`, not counting this one: with this run that
 *   is 3 consecutive runs without being served.
 * - It is outside the keep set of its kind: among awake, sleepable facts of the same cell and kind ordered by
 *   `served_count` descending, `last_served_at` descending (NULL last), `created_at` descending, `id` ascending, the
 *   first K = 20 never sleep. Marked facts were already outside it, so the keep set does not change between chunks of
 *   one run.
 * Also excluded: a `dormant:unused` veto on the same content (an undone mark is not repeated) and facts this run
 * already handled (an `unused` action of this run exists). The phase therefore needs no cursor, and neither a crash
 * retry nor recomputing each chunk in `report` mode repeats work.
 *
 * Apply (the caller holds, in D1's order, the Space row `FOR KEY SHARE`, the exclusive suppression lock and the run
 * row): each fact is re-checked for version, digest, still current, still awake, no veto, not handled by this run, and
 * still unserved for over 90 days. Then the Space's `dormancy` setting decides: `apply` upserts
 * `memory_fact_marks(reason='unused')`, refreshing `created_at` so a mark that had woken takes effect again, and writes
 * an `applied` action; `report` writes only a `reported` action and no mark, with no effect on any reader. A changed
 * fact counts as `stale_skipped`.
 */

/** Consecutive runs without being served, including the current one. */
export const DORMANCY_RUNS = 3
/** Idle days since the fact was last served, or since it was written if never served. */
export const DORMANCY_IDLE_DAYS = 90
/** Facts per cell and kind that always stay awake. */
export const DORMANCY_KEEP_PER_KIND = 20
export const DORMANCY_RUN_LIMIT = 1000

export type DormancyCandidate = {
  readonly factId: string
  readonly entryId: string
  readonly versionId: string
  readonly factDigest: string
}

/**
 * FROM and WHERE for current, non-candidate, awake, sleepable facts (the set before ranking). Aliases as in
 * `cellFactsFrom`.
 */
function awakeSleepersFrom(): string {
  return `${cellFactsFrom("$3")}
      AND f.review_state IS DISTINCT FROM '${CANDIDATE_REVIEW_STATE}'
      AND ${maySleepSql("f")}
      AND NOT ${confirmedFactSql("f", "ledger")}
      AND NOT ${dormantMarkSql("f", "ledger")}`
}

/**
 * SQL for a `dormant:unused` veto on the same content in this cell. The three arguments are SQL expressions and must be
 * constants from the call site.
 */
function vetoedSql(factId: string, versionId: string, digest: string): string {
  return `EXISTS (SELECT 1 FROM memory_dream_vetoes AS veto
     WHERE veto.tenant = $1 AND veto.space_id = $2 AND veto.cell = $3 AND veto.action = 'dormant:unused'
       AND veto.subject = ${dormantVetoSubjectSql(factId, versionId, digest)})`
}

/** SQL for whether this run already handled the fact (`applied` or `reported`). `$4` is the run id. */
function handledSql(factId: string): string {
  return `EXISTS (SELECT 1 FROM memory_dream_actions AS handled
     WHERE handled.tenant = $1 AND handled.run_id = $4 AND handled.reason = 'unused' AND handled.fact_id = ${factId})`
}

/**
 * Phase 1: at most `limit` facts of the cell that should sleep next, ordered by id. `db` must be bound to the tenant of
 * the run.
 */
export async function computeDormancyChunk(
  db: Db,
  scope: D1Scope & { readonly runId: string },
  input: { readonly limit: number; readonly keepPerKind?: number },
): Promise<readonly DormancyCandidate[]> {
  const rows = await db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    return tx.query<{ readonly fact_id: string; readonly entry_id: string; readonly version_id: string; readonly fact_digest: string }>(
      `WITH facts_awake AS (
         SELECT f.id AS fact_id, e.id AS entry_id, ledger.version_id, f.kind, f.created_at, ledger.distilled_at, ${factDigestSql("f")} AS fact_digest
           ${awakeSleepersFrom()}
       ), awake AS (
         SELECT facts_awake.*, served.served_count, served.last_served_at,
                GREATEST(COALESCE(served.last_served_at, facts_awake.created_at), facts_awake.distilled_at) AS last_used
           FROM facts_awake
           LEFT JOIN memory_served AS served ON served.tenant = $1 AND served.fact_id = facts_awake.fact_id
       ), ranked AS (
         SELECT awake.*, row_number() OVER (
                  PARTITION BY awake.kind
                  ORDER BY COALESCE(awake.served_count, 0) DESC, awake.last_served_at DESC NULLS LAST,
                           awake.created_at DESC, awake.fact_id) AS keep_rank
           FROM awake
       )
       SELECT ranked.fact_id, ranked.entry_id, ranked.version_id, ranked.fact_digest
         FROM ranked
        WHERE ranked.keep_rank > $5
          AND ranked.last_used < now() - make_interval(days => $6)
          AND (SELECT count(*) FROM memory_dream_runs AS earlier
                WHERE earlier.tenant = $1 AND earlier.space_id = $2 AND earlier.cell = $3 AND earlier.id <> $4
                  AND earlier.status = 'succeeded' AND earlier.started_at > ranked.last_used) >= $7
          AND NOT ${vetoedSql("ranked.fact_id", "ranked.version_id", "ranked.fact_digest")}
          AND NOT ${handledSql("ranked.fact_id")}
        ORDER BY ranked.fact_id
        LIMIT $8`,
      [
        scope.tenant, scope.spaceId, scope.cell, scope.runId, input.keepPerKind ?? DORMANCY_KEEP_PER_KIND, DORMANCY_IDLE_DAYS,
        DORMANCY_RUNS - 1,
        input.limit,
      ],
    )
  })
  return rows.rows.map((row) => ({
    factId: row.fact_id, entryId: row.entry_id, versionId: row.version_id, factDigest: row.fact_digest,
  }))
}

export type DormancyApplied = {
  /** Facts in this chunk judged to sleep and still valid on re-check (`reported` plus `applied`). */
  readonly candidates: number
  readonly marked: number
  readonly stale: number
}

/**
 * Phase 2. The caller holds the Space row `FOR KEY SHARE`, the cell's exclusive suppression lock and the run row lock,
 * taken in that order.
 */
export async function applyDormancy(
  tx: Transaction,
  scope: D1Scope & { readonly runId: string },
  mode: MemoryDormancyMode,
  proposed: readonly DormancyCandidate[],
): Promise<DormancyApplied> {
  if (proposed.length === 0) return { candidates: 0, marked: 0, stale: 0 }
  const fresh = (await tx.query<{
    readonly fact_id: string
    readonly entry_id: string
    readonly version_id: string
    readonly fact_digest: string
    readonly review_state: string | null
  }>(
    `WITH proposed AS (
       SELECT * FROM unnest($5::text[], $6::text[], $7::text[], $8::text[]) AS p (fact_id, entry_id, version_id, fact_digest)
     )
     SELECT p.fact_id, p.entry_id, p.version_id, p.fact_digest, f.review_state
       FROM proposed AS p
       JOIN entries AS e ON e.tenant = $1 AND e.id = p.entry_id AND e.collection_id = $2 AND e.deleted = FALSE
        AND e.source_type <> 'agent_profile' AND ${entryInCellSql("e", "$3")}
       JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
        AND ledger.version_id = p.version_id AND p.fact_id = ANY(ledger.fact_ids)
       JOIN facts AS f ON f.tenant = e.tenant AND f.id = p.fact_id AND f.status <> 'deleted'
        AND f.review_state IS DISTINCT FROM '${CANDIDATE_REVIEW_STATE}' AND ${factDigestSql("f")} = p.fact_digest
        AND ${maySleepSql("f")}
      WHERE NOT ${confirmedFactSql("f", "ledger")}
        AND NOT ${dormantMarkSql("f", "ledger")}
        AND NOT ${vetoedSql("p.fact_id", "p.version_id", "p.fact_digest")}
        AND NOT ${handledSql("p.fact_id")}
        AND GREATEST(COALESCE((SELECT served.last_served_at FROM memory_served AS served
                       WHERE served.tenant = f.tenant AND served.fact_id = f.id), f.created_at), ledger.distilled_at)
            < now() - make_interval(days => $9)
      ORDER BY p.fact_id`,
    [
      scope.tenant, scope.spaceId, scope.cell, scope.runId,
      proposed.map((fact) => fact.factId), proposed.map((fact) => fact.entryId), proposed.map((fact) => fact.versionId),
      proposed.map((fact) => fact.factDigest), DORMANCY_IDLE_DAYS,
    ],
  )).rows
  if (fresh.length > 0) {
    if (mode === "apply") {
      await tx.query(
        `INSERT INTO memory_fact_marks (tenant, fact_id, space_id, cell, entry_id, version_id, fact_digest, state, reason, dream_run_id)
         SELECT $1, m.fact_id, $2, $3, m.entry_id, m.version_id, m.fact_digest, 'dormant', 'unused', $4
           FROM unnest($5::text[], $6::text[], $7::text[], $8::text[]) AS m (fact_id, entry_id, version_id, fact_digest)
         ON CONFLICT (tenant, fact_id, reason) DO UPDATE
            SET space_id = EXCLUDED.space_id, cell = EXCLUDED.cell, entry_id = EXCLUDED.entry_id,
                version_id = EXCLUDED.version_id, fact_digest = EXCLUDED.fact_digest, state = EXCLUDED.state,
                dream_run_id = EXCLUDED.dream_run_id, created_at = now()`,
        [
          scope.tenant, scope.spaceId, scope.cell, scope.runId,
          fresh.map((row) => row.fact_id), fresh.map((row) => row.entry_id), fresh.map((row) => row.version_id),
          fresh.map((row) => row.fact_digest),
        ],
      )
    }
    await tx.query(
      `INSERT INTO memory_dream_actions
         (tenant, run_id, seq, fact_id, entry_id, action, reason, version_id, fact_digest, review_state_at, state)
       SELECT $1, $2, base.top + a.ordinal, a.fact_id, a.entry_id, 'dormant', 'unused', a.version_id, a.fact_digest,
              a.review_state, $8
         FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
              WITH ORDINALITY AS a (fact_id, entry_id, version_id, fact_digest, review_state, ordinal)
        CROSS JOIN (SELECT COALESCE(max(seq), 0) AS top FROM memory_dream_actions WHERE tenant = $1 AND run_id = $2) AS base`,
      [
        scope.tenant, scope.runId, fresh.map((row) => row.fact_id), fresh.map((row) => row.entry_id),
        fresh.map((row) => row.version_id), fresh.map((row) => row.fact_digest), fresh.map((row) => row.review_state),
        mode === "apply" ? "applied" : "reported",
      ],
    )
  }
  return { candidates: fresh.length, marked: mode === "apply" ? fresh.length : 0, stale: proposed.length - fresh.length }
}
