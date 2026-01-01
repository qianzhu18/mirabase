import type { Queryable } from "@mirabase/database"

import { factDigestSql } from "../dreaming/marks.js"
import type { MemoryFactInput } from "../memory-model/facts.js"
import { CANDIDATE_REVIEW_STATE } from "./entry-distillation.js"

/**
 * Facts that are on record without being in effect, and the links from an older fact to the one that took its place.
 * Shared by forgetting through the API (`cloud-api/memory-governance.ts`) and forgetting at the user's request
 * (`directive-retirement.ts`), so that both reach the same rows.
 */

/**
 * A corrected fact points to the entry that replaces it. A fact that was a candidate is recorded separately so that
 * undo returns it to a candidate, not a live fact.
 */
export const SUPERSEDED_STATE_PREFIX = "superseded:"
export const SUPERSEDED_CANDIDATE_STATE_PREFIX = "superseded-candidate:"

/**
 * Correction, rejection and a dreaming approval take a fact out of the ledger and keep it in history through
 * `review_state`. Such rows still hold text, readable through `?status=superseded|rejected`.
 */
export function closedFactSql(alias: string): string {
  return `(${alias}.review_state = 'rejected' OR ${alias}.review_state LIKE '${SUPERSEDED_STATE_PREFIX}%'
    OR ${alias}.review_state LIKE '${SUPERSEDED_CANDIDATE_STATE_PREFIX}%')`
}

/**
 * A fact that is readable although it is not in effect: a closed one (`closedFactSql`) or a candidate awaiting review.
 * Both are `deleted` rows whose `review_state` says what they are; a fact retired for any other reason is not read by
 * anything.
 */
export function standingFactSql(alias: string): string {
  return `(${alias}.status = 'deleted' AND (${alias}.review_state = '${CANDIDATE_REVIEW_STATE}' OR ${closedFactSql(alias)}))`
}

export function isClosedReviewState(reviewState: string | null): boolean {
  return reviewState !== null && (reviewState === "rejected"
    || reviewState.startsWith(SUPERSEDED_STATE_PREFIX) || reviewState.startsWith(SUPERSEDED_CANDIDATE_STATE_PREFIX))
}

/**
 * One step along the links in `memory_fact_links` that still count: from a fact a dreaming approval closed
 * (`link.fact_id`) to the fact kept in its place (`link.target_fact_id`). `merge` links only by default (the closed
 * fact made the same statement); with `kinds: "all"` also `supersede` links (the closed fact is the older wording the
 * kept one replaced).
 *
 * Distilled fact ids are reused: re-distillation rewrites the same row and leaves the link, so following ids alone
 * could treat an unrelated live fact as a source and physically delete it when `keep` is forgotten. All three must
 * hold: the source is still the row closed by that approval (`review_state`), and the content of both the source and
 * the kept fact equals the digest recorded at approval (nullable: rows written before migration 0110 are checked on the
 * first condition only). Aliases are passed only as constants by callers; `tenant` is a parameter placeholder.
 */
export function factLinkStepSql(input: {
  readonly tenant: string; readonly join?: string; readonly where?: string; readonly kinds?: "merge" | "all"
  /** Extra select-list items, each starting with a comma. */
  readonly columns?: string
}): string {
  const kinds = input.kinds === "all" ? "link.kind IN ('merge', 'supersede')" : "link.kind = 'merge'"
  return `SELECT link.fact_id, link.fact_version_id${input.columns ?? ""}
       FROM memory_fact_links AS link
       ${input.join ?? ""}
       JOIN facts AS link_source ON link_source.tenant = link.tenant AND link_source.id = link.fact_id
       JOIN facts AS link_target ON link_target.tenant = link.tenant AND link_target.id = link.target_fact_id
      WHERE link.tenant = ${input.tenant} AND ${kinds}
        AND link_source.review_state IN ('${SUPERSEDED_STATE_PREFIX}dream:' || link.dream_run_id, '${SUPERSEDED_CANDIDATE_STATE_PREFIX}dream:' || link.dream_run_id)
        AND (link.fact_digest IS NULL OR link.fact_digest = ${factDigestSql("link_source")})
        AND (link.target_digest IS NULL OR link.target_digest = ${factDigestSql("link_target")})
        ${input.where ?? ""}`
}

export type FoldedFact = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly review_state: string | null
  readonly valid_from: string | Date | null
  readonly sources: NonNullable<MemoryFactInput["sources"]> | null
  /** The facts of the request this one was merged into or replaced by, directly or through others. */
  readonly into: readonly string[]
}

/**
 * The facts a dreaming approval closed in favour of these, followed transitively: sources merged into them and the
 * older wordings they replaced. If A merged into B and B was later replaced by C, forgetting C includes A and B: the
 * provenance of the kept fact holds the merged wording, and an older wording left on record would still be the same
 * matter, readable under `status=superseded`.
 */
export async function factsFoldedInto(db: Queryable, tenant: string, factIds: readonly string[]): Promise<readonly FoldedFact[]> {
  if (factIds.length === 0) return []
  return (await db.query<FoldedFact>(
    `WITH RECURSIVE folded (fact_id, fact_version_id, root) AS (
       ${factLinkStepSql({ tenant: "$1", kinds: "all", columns: ", link.target_fact_id AS root", where: "AND link.target_fact_id = ANY($2::text[])" })}
       UNION
       ${factLinkStepSql({ tenant: "$1", kinds: "all", columns: ", folded.root", join: "JOIN folded ON link.target_fact_id = folded.fact_id" })}
     )
     SELECT f.id, f.kind, f.statement, f.review_state, f.valid_from, f.sources, array_agg(DISTINCT folded.root ORDER BY folded.root) AS into
       FROM facts AS f JOIN folded ON folded.fact_id = f.id
      WHERE f.tenant = $1 AND NOT (f.id = ANY($2::text[]))
      GROUP BY f.id, f.kind, f.statement, f.review_state, f.valid_from, f.sources
      ORDER BY f.id`,
    [tenant, [...new Set(factIds)]],
  )).rows
}

/**
 * The other direction: for each of these facts, the facts it was merged into or replaced by (transitively), whatever
 * their state now. A request to forget that covers one of those covers this one too.
 */
export async function factsFoldedFrom(db: Queryable, tenant: string, factIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
  if (factIds.length === 0) return new Map()
  const rows = (await db.query<{ readonly id: string; readonly heads: readonly string[] }>(
    `WITH RECURSIVE head (origin, fact_id, target_fact_id) AS (
       SELECT step.fact_id, step.fact_id, step.target_fact_id FROM (
         ${factLinkStepSql({ tenant: "$1", kinds: "all", columns: ", link.target_fact_id", where: "AND link.fact_id = ANY($2::text[])" })}
       ) AS step
       UNION
       SELECT head.origin, step.fact_id, step.target_fact_id FROM head JOIN LATERAL (
         ${factLinkStepSql({ tenant: "$1", kinds: "all", columns: ", link.target_fact_id", where: "AND link.fact_id = head.target_fact_id" })}
       ) AS step ON TRUE
     )
     SELECT origin AS id, array_agg(DISTINCT target_fact_id ORDER BY target_fact_id) AS heads FROM head GROUP BY origin`,
    [tenant, [...new Set(factIds)]],
  )).rows
  return new Map(rows.map((row) => [row.id, row.heads]))
}
