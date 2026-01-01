import type { Db, Transaction } from "@mirabase/database"
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"

import { countContextTokens } from "../adapters/context-tokenizer.js"
import { CANDIDATE_REVIEW_STATE } from "../consolidation/entry-distillation.js"
import { statementKeySql } from "../memory-model/statement-key.js"
import { usableSourceSql } from "../recall/source-quote-support.js"
import { entryInCellSql, type DreamCell } from "./cells.js"
import { confirmedFactSql, dormantMarkSql, dormantVetoSubjectSql, factDigestSql } from "./marks.js"

/**
 * D1 quote verification: deterministic, no model call. Two phases; the lock covers only the second.
 *
 * 1. Compute (no lock): one `REPEATABLE READ` read-only transaction takes the next chunk of candidates of the cell in
 *    ascending `fact_id`. Candidates are current distilled facts in the ledger (`status <> 'deleted'`, candidate facts
 *    excluded). Skipped: confirmed facts (`confirmedFactSql`), facts whose source version is not the current published
 *    version, and facts without quotes. Each carries its content digest (`factDigestSql`). A fact is `quote_missing`
 *    only when none of its quoted sources pointing at its own entry is found in the text or any chunk of the current
 *    version. One supported source is enough to keep it; sources quoting other entries are not checked, and a fact with
 *    such a source is never marked. The check reuses `usableSourceSql` and the two-step `strpos` of
 *    `source-quote-support.ts`.
 * 2. Apply (short, under lock): the caller holds the cell's exclusive suppression lock and the run row. Each
 *    `quote_missing` fact is confirmed again: still in the ledger, same ledger version, same content digest, still not
 *    confirmed, still in the cell, no veto, no effective mark. Then the mark and action are written.
 *
 * The phase 1 result depends on the text of the source version, which is immutable, and on the fact's own quotes. A
 * version can be distilled again and reuse ids such as `distill:<entry>:f1` with new statements and quotes, so the
 * digest is compared as well as the version. When both are unchanged the result still holds and phase 2 does not read
 * the text again.
 */

export type D1Category = "confirmed" | "not_ready" | "no_quote" | "quote_missing" | "kept"

export type D1Candidate = {
  readonly factId: string
  readonly entryId: string
  readonly versionId: string
  readonly factDigest: string
  readonly category: D1Category
}

export type D1Scope = { readonly tenant: string; readonly spaceId: string; readonly cell: DreamCell }

type CandidateRow = {
  readonly fact_id: string
  readonly entry_id: string
  readonly version_id: string
  readonly fact_digest: string
  readonly confirmed: boolean
  readonly ready: boolean
  readonly own_quotes: number
  readonly foreign_quotes: number
  readonly supported_quotes: number
}

/**
 * FROM clause for the current distilled facts of a cell in the ledger, candidates excluded. Aliases: `e` entry,
 * `ledger` ledger row, `f` fact. Parameters: `$1` tenant, `$2` Space.
 */
export function cellFactsFrom(cellPlaceholder: string): string {
  return `FROM entries AS e
    JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
    JOIN facts AS f ON f.tenant = e.tenant AND f.id = ANY(ledger.fact_ids)
   WHERE e.tenant = $1 AND e.collection_id = $2 AND ${entryInCellSql("e", cellPlaceholder)}
     AND e.deleted = FALSE AND e.source_type <> 'agent_profile' AND f.status <> 'deleted'`
}

function categoryOf(row: CandidateRow): D1Category {
  if (row.confirmed) return "confirmed"
  if (!row.ready) return "not_ready"
  if (row.own_quotes === 0) return "no_quote"
  if (row.supported_quotes === 0 && row.foreign_quotes === 0) return "quote_missing"
  return "kept"
}

/**
 * Phase 1: the chunk of candidates after `afterFactId` with their categories. `db` must be bound to the tenant of the
 * run. An empty array means the cell is done.
 */
export async function computeD1Chunk(
  db: Db,
  scope: D1Scope,
  input: { readonly afterFactId: string | null; readonly limit: number },
): Promise<readonly D1Candidate[]> {
  const sourcesOf = "jsonb_array_elements(CASE WHEN jsonb_typeof(c.sources) = 'array' THEN c.sources ELSE '[]'::jsonb END) AS s"
  const usable = usableSourceSql("s", "$6")
  const rows = await db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    return tx.query<CandidateRow>(
      `WITH candidates AS (
         SELECT f.id AS fact_id, e.id AS entry_id, ledger.version_id, f.sources, ${factDigestSql("f")} AS fact_digest,
                ${confirmedFactSql("f", "ledger")} AS confirmed,
                (ledger.version_id IS NOT DISTINCT FROM e.current_version_id AND EXISTS (
                   SELECT 1 FROM versions AS v WHERE v.id = e.current_version_id AND v.entry_id = e.id AND v.status = 'published'
                 )) AS ready
           ${cellFactsFrom("$3")}
            AND ($4::text IS NULL OR f.id > $4::text)
          ORDER BY f.id
          LIMIT $5
       )
       SELECT c.fact_id, c.entry_id, c.version_id, c.fact_digest, c.confirmed, c.ready,
              (SELECT count(*) FROM ${sourcesOf} WHERE ${usable} AND s->>'rawEventId' = c.entry_id)::int AS own_quotes,
              (SELECT count(*) FROM ${sourcesOf} WHERE ${usable} AND s->>'rawEventId' <> c.entry_id)::int AS foreign_quotes,
              CASE WHEN c.ready AND NOT c.confirmed THEN (
                SELECT count(*) FROM ${sourcesOf}
                 WHERE ${usable} AND s->>'rawEventId' = c.entry_id
                   AND EXISTS (
                     SELECT 1 FROM documents AS d
                      WHERE d.version_id = c.version_id
                        AND (strpos(d.content, s->>'quote') > 0
                          OR EXISTS (SELECT 1 FROM chunks AS ch
                                      WHERE ch.document_id = d.id AND ch.entry_id = c.entry_id AND ch.version_id = c.version_id
                                        AND strpos(ch.text, s->>'quote') > 0)))
              )::int ELSE 0 END AS supported_quotes
         FROM candidates AS c
        ORDER BY c.fact_id`,
      [scope.tenant, scope.spaceId, scope.cell, input.afterFactId, input.limit, SOURCE_QUOTE_WHITESPACE],
    )
  })
  return rows.rows.map((row) => ({
    factId: row.fact_id, entryId: row.entry_id, versionId: row.version_id, factDigest: row.fact_digest, category: categoryOf(row),
  }))
}

export type D1Applied = {
  readonly marked: number
  readonly stale: number
  readonly vetoed: number
  readonly already: number
}

type FreshRow = {
  readonly fact_id: string
  readonly entry_id: string
  readonly version_id: string
  readonly fact_digest: string
  readonly review_state: string | null
  readonly vetoed: boolean
  readonly marked: boolean
}

/**
 * Phase 2 write. The caller holds the exclusive suppression lock and the run row lock. `proposed` are the facts phase 1
 * classified as `quote_missing`.
 */
export async function applyD1Marks(
  tx: Transaction,
  scope: D1Scope & { readonly runId: string },
  proposed: readonly D1Candidate[],
): Promise<D1Applied> {
  if (proposed.length === 0) return { marked: 0, stale: 0, vetoed: 0, already: 0 }
  const fresh = (await tx.query<FreshRow>(
    `WITH proposed AS (
       SELECT * FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) AS p (fact_id, entry_id, version_id, fact_digest)
     )
     SELECT p.fact_id, p.entry_id, p.version_id, p.fact_digest, f.review_state,
            EXISTS (SELECT 1 FROM memory_dream_vetoes AS veto
                     WHERE veto.tenant = $1 AND veto.space_id = $2 AND veto.cell = $3 AND veto.action = 'dormant'
                       AND veto.subject = ${dormantVetoSubjectSql("p.fact_id", "p.version_id", "p.fact_digest")}) AS vetoed,
            EXISTS (SELECT 1 FROM memory_fact_marks AS mark
                     WHERE mark.tenant = $1 AND mark.fact_id = p.fact_id AND mark.reason = 'quote_missing'
                       AND mark.version_id = p.version_id
                       AND mark.entry_id = p.entry_id AND mark.fact_digest = p.fact_digest) AS marked
       FROM proposed AS p
       JOIN entries AS e ON e.tenant = $1 AND e.id = p.entry_id AND e.collection_id = $2 AND e.deleted = FALSE
        AND ${entryInCellSql("e", "$3")}
       JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
        AND ledger.version_id = p.version_id AND p.fact_id = ANY(ledger.fact_ids)
       JOIN facts AS f ON f.tenant = e.tenant AND f.id = p.fact_id AND f.status <> 'deleted'
        AND f.review_state IS DISTINCT FROM '${CANDIDATE_REVIEW_STATE}' AND ${factDigestSql("f")} = p.fact_digest
        AND NOT ${confirmedFactSql("f", "ledger")}
      ORDER BY p.fact_id`,
    [
      scope.tenant, scope.spaceId, scope.cell,
      proposed.map((fact) => fact.factId), proposed.map((fact) => fact.entryId), proposed.map((fact) => fact.versionId),
      proposed.map((fact) => fact.factDigest),
    ],
  )).rows
  const toMark = fresh.filter((row) => !row.vetoed && !row.marked)
  if (toMark.length > 0) {
    await tx.query(
      `INSERT INTO memory_fact_marks (tenant, fact_id, space_id, cell, entry_id, version_id, fact_digest, state, reason, dream_run_id)
       SELECT $1, m.fact_id, $2, $3, m.entry_id, m.version_id, m.fact_digest, 'dormant', 'quote_missing', $4
         FROM unnest($5::text[], $6::text[], $7::text[], $8::text[]) AS m (fact_id, entry_id, version_id, fact_digest)
       ON CONFLICT (tenant, fact_id, reason) DO UPDATE
          SET space_id = EXCLUDED.space_id, cell = EXCLUDED.cell, entry_id = EXCLUDED.entry_id,
              version_id = EXCLUDED.version_id, fact_digest = EXCLUDED.fact_digest, state = EXCLUDED.state,
              dream_run_id = EXCLUDED.dream_run_id, created_at = now()`,
      [
        scope.tenant, scope.spaceId, scope.cell, scope.runId,
        toMark.map((row) => row.fact_id), toMark.map((row) => row.entry_id), toMark.map((row) => row.version_id),
        toMark.map((row) => row.fact_digest),
      ],
    )
    await tx.query(
      `INSERT INTO memory_dream_actions (tenant, run_id, seq, fact_id, entry_id, action, reason, version_id, fact_digest, review_state_at)
       SELECT $1, $2, base.top + a.ordinal, a.fact_id, a.entry_id, 'dormant', 'quote_missing', a.version_id, a.fact_digest, a.review_state
         FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
              WITH ORDINALITY AS a (fact_id, entry_id, version_id, fact_digest, review_state, ordinal)
        CROSS JOIN (SELECT COALESCE(max(seq), 0) AS top FROM memory_dream_actions WHERE tenant = $1 AND run_id = $2) AS base`,
      [
        scope.tenant, scope.runId, toMark.map((row) => row.fact_id), toMark.map((row) => row.entry_id),
        toMark.map((row) => row.version_id), toMark.map((row) => row.fact_digest), toMark.map((row) => row.review_state),
      ],
    )
  }
  return {
    marked: toMark.length,
    stale: proposed.length - fresh.length,
    vetoed: fresh.filter((row) => row.vetoed).length,
    already: fresh.filter((row) => !row.vetoed && row.marked).length,
  }
}

export type CellView = { readonly live: number; readonly tokens: number }

/**
 * Counts the current, non-dormant (any reason) distilled facts of the cell and the tokens of their statements, one per
 * line. D1 and dormancy only add marks, so both numbers can only shrink. Computed in the apply transaction, at the same
 * instant as the chunk's writes.
 */
export async function measureCellView(tx: Transaction, scope: D1Scope): Promise<CellView> {
  const row = (await tx.query<{ readonly live: number; readonly text: string | null }>(
    `SELECT count(*)::int AS live, string_agg(f.statement, E'\\n' ORDER BY f.id) AS text
       ${cellFactsFrom("$3")}
        AND NOT ${dormantMarkSql("f", "ledger")}`,
    [scope.tenant, scope.spaceId, scope.cell],
  )).rows[0]
  return { live: row?.live ?? 0, tokens: row?.text === null || row?.text === undefined ? 0 : countContextTokens(row.text) }
}

/**
 * D2 writes nothing: the report records only how many groups of two or more the cell has and how many facts they hold.
 * Uses the same `STATEMENT_KEY`.
 */
export async function measureCellGroups(tx: Transaction, scope: D1Scope): Promise<{ readonly groups: number; readonly groupedFacts: number }> {
  const row = (await tx.query<{ readonly groups: number; readonly grouped_facts: number }>(
    `SELECT count(*)::int AS groups, COALESCE(sum(members), 0)::int AS grouped_facts
       FROM (SELECT count(*) AS members
               ${cellFactsFrom("$3")}
                AND NOT ${dormantMarkSql("f", "ledger")}
              GROUP BY ${statementKeySql("f.statement")}
             HAVING count(*) >= 2) AS grouped`,
    [scope.tenant, scope.spaceId, scope.cell],
  )).rows[0]
  return { groups: row?.groups ?? 0, groupedFacts: row?.grouped_facts ?? 0 }
}

export async function countRemaining(tx: Transaction, scope: D1Scope, afterFactId: string | null): Promise<number> {
  const row = (await tx.query<{ readonly remaining: number }>(
    `SELECT count(*)::int AS remaining ${cellFactsFrom("$3")} AND ($4::text IS NULL OR f.id > $4::text)`,
    [scope.tenant, scope.spaceId, scope.cell, afterFactId],
  )).rows[0]
  return row?.remaining ?? 0
}
