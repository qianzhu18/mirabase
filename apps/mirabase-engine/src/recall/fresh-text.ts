import { lexicalQuery } from "@mirabase/lexical"

import { entrySpaceAccessPredicate, type SpaceAccessMode } from "../access/space-access.js"
import type { Engine } from "../engine.js"
import { agentMemoryVisibilitySql, contextContentKindsSql } from "../entries/agent-memory-policy.js"
import { PENDING_VERSION_STATUSES } from "../fresh-text/buffer.js"
import { compileLexicalCoverage } from "./lexical-coverage.js"
import { isStrongLexicalMatch } from "./recall-candidates.js"
import { compileCandidateFilter, type CandidateFilter } from "./recall-scope.js"
import { makeSnippet } from "./search.js"

export type FreshTextAuthority = {
  readonly principalId: string
  readonly spaceAccessMode: SpaceAccessMode
  readonly agentGrantId?: string
}

export type FreshTextHit = {
  readonly entryId: string
  readonly versionId: string
  readonly spaceId: string
  readonly sourceType: string
  readonly title: string
  readonly text: string
  readonly score: number
  readonly ftsMatch: boolean
  readonly ftsStrong: boolean
  readonly freshness: "pending_index"
  /**
   * Fresh tail (`MIRABASE_CONTEXT_FRESH_TAIL`): a just-written version that shares a term with the query but does not
   * cover it lexically. Set by `withFreshTail`, never by the branch itself.
   */
  readonly tail?: true
}

/** Most not-yet-indexed versions a pack takes as fresh tail (beyond those that cover the query lexically). */
export const FRESH_TAIL_MAX = 3

/**
 * Fresh tail: content written seconds ago has no chunks or vectors yet, so only this lexical branch can see it, and its
 * coverage gate (most query terms present) drops a new statement that answers the question in other words ("工位搬到五楼" for
 * "我现在的工位在哪"). The newest content is exactly what a "current state" question needs, so up to `FRESH_TAIL_MAX` hits that
 * matched at least one term are admitted too, flagged `tail`. They still go in whole or not at all, under the knowledge
 * budget.
 */
export function withFreshTail(hits: readonly FreshTextHit[]): readonly FreshTextHit[] {
  let admitted = 0
  return hits.map((hit) => {
    if (hit.ftsMatch || admitted >= FRESH_TAIL_MAX) return hit
    admitted += 1
    return { ...hit, tail: true as const }
  })
}

/** Whether a fresh hit goes into the pack: it covers the query, or it is admitted as fresh tail. */
export function freshHitPacked(hit: Pick<FreshTextHit, "ftsMatch" | "tail">): boolean {
  return hit.ftsMatch || hit.tail === true
}

type FreshTextRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly space_id: string
  readonly source_type: string
  readonly title: string | null
  readonly text: string
  readonly score: number
  readonly lexical_coverage: boolean
  readonly matched_terms: readonly string[]
}

/**
 * Lexical branch over the fresh buffer. Its rows have no chunks, so they cannot go through `chunk_id` candidates and
 * authority rehydration. One SQL statement therefore reads the text and checks scope and access together: the scope is
 * the same `compileCandidateFilter` descriptor and the access clause matches the final check in `recall-authority.ts`,
 * so there is no second criterion.
 *
 * Returns only a latest version that is still being processed. SQL checks both conditions instead of trusting that the
 * row still exists: nothing is returned once the entry has a newer version or this version has finished processing. An
 * entry can have both chunks of an older version and a hit here; whoever merges the results deduplicates by entry.
 */
export async function freshTextBranch(
  engine: Engine,
  input: {
    readonly query: string
    readonly filter: CandidateFilter
    readonly authority: FreshTextAuthority
    readonly limit: number
  },
): Promise<readonly FreshTextHit[]> {
  const { query, filter, authority, limit } = input
  const lexical = lexicalQuery(query)
  if (lexical.match === "") return []
  const scope = compileCandidateFilter(filter)
  const params = [...scope.params]
  const access = entrySpaceAccessPredicate("en", `$${String(params.push(authority.principalId))}`, authority.spaceAccessMode)
  const visible = agentMemoryVisibilitySql("en", params, authority.principalId, authority.agentGrantId)
  const pending = `$${String(params.push([...PENDING_VERSION_STATUSES]))}::text[]`
  const queryParam = `$${String(params.push(lexical.match))}`
  const termsParam = `$${String(params.push(lexical.terms))}::text[]`
  const coverage = compileLexicalCoverage(query, "f.fts", params)
  const matched = `ARRAY(SELECT term.value FROM unnest(${termsParam}) AS term(value)
                         WHERE f.fts @@ to_tsquery('simple', term.value))`
  const result = await engine.db.query<FreshTextRow>(
    `SELECT f.entry_id, f.version_id, en.collection_id AS space_id, en.source_type, f.text,
            COALESCE(node.name, cap.provenance ->> 'title') AS title,
            ts_rank_cd(f.fts, to_tsquery('simple', ${queryParam}), 1) AS score,
            ${coverage} AS lexical_coverage,
            ${matched} AS matched_terms
       FROM entry_fresh_text f
       JOIN entries en ON en.id = f.entry_id AND en.tenant = f.tenant AND en.latest_version_id = f.version_id
       JOIN versions v ON v.id = f.version_id AND v.status = ANY(${pending})
       LEFT JOIN captures cap ON cap.version_id = f.version_id
       LEFT JOIN path_nodes node ON node.tenant = en.tenant AND node.entry_id = en.id
      WHERE ${[...scope.clauses, access, visible, contextContentKindsSql("en")].join(" AND ")}
        AND f.fts @@ to_tsquery('simple', ${queryParam})
      ORDER BY cardinality(${matched}) DESC, score DESC, f.entry_id
      LIMIT $${String(params.push(limit))}`,
    params,
  )
  return result.rows.map((row) => ({
    entryId: row.entry_id,
    versionId: row.version_id,
    spaceId: row.space_id,
    sourceType: row.source_type,
    title: row.title ?? "",
    text: makeSnippet(row.text, query),
    score: row.score,
    ftsMatch: row.lexical_coverage,
    ftsStrong: isStrongLexicalMatch({ phrase: lexical.phrased, terms: lexical.terms, matched: row.matched_terms }),
    freshness: "pending_index",
  }))
}

/**
 * Returns the fresh hits that finished processing during the request: the version left the buffer and became the
 * entry's current version. The content did not change, so such a hit still counts at the final check. The criterion is
 * the same scope and access as `freshTextBranch`, plus that this version is the current version. Without it, a caller
 * that searches right after a write would intermittently miss the new entry, and a context pack would return 409
 * `evidence_changed`.
 *
 * Returns `entryId\0versionId` keys. An entry that was deleted, got a newer version, or changed access or scope is
 * absent.
 */
export async function settledFreshHits(
  engine: Engine,
  input: {
    readonly filter: CandidateFilter
    readonly authority: FreshTextAuthority
    readonly hits: readonly Pick<FreshTextHit, "entryId" | "versionId">[]
  },
): Promise<ReadonlySet<string>> {
  const { filter, authority, hits } = input
  if (hits.length === 0) return new Set()
  const scope = compileCandidateFilter({ ...filter, entryIds: hits.map((hit) => hit.entryId) })
  const params = [...scope.params]
  const access = entrySpaceAccessPredicate("en", `$${String(params.push(authority.principalId))}`, authority.spaceAccessMode)
  const visible = agentMemoryVisibilitySql("en", params, authority.principalId, authority.agentGrantId)
  const entryIds = `$${String(params.push(hits.map((hit) => hit.entryId)))}::text[]`
  const versionIds = `$${String(params.push(hits.map((hit) => hit.versionId)))}::text[]`
  const result = await engine.db.query<{ readonly entry_id: string; readonly version_id: string }>(
    `SELECT en.id AS entry_id, en.current_version_id AS version_id
       FROM entries en
      WHERE ${[...scope.clauses, access, visible, contextContentKindsSql("en")].join(" AND ")}
        -- A newer version accepted after it (latest ahead of current) makes the settled one stale too.
        AND en.latest_version_id = en.current_version_id
        AND (en.id, en.current_version_id) IN (
          SELECT pair.entry_id, pair.version_id FROM unnest(${entryIds}, ${versionIds}) AS pair(entry_id, version_id)
        )`,
    params,
  )
  return new Set(result.rows.map((row) => freshKey(row.entry_id, row.version_id)))
}

export function freshKey(entryId: string, versionId: string): string {
  return `${entryId}\0${versionId}`
}
