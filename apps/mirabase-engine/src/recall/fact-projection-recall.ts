import type { FactProjectionMatch } from "../contract.js"
import type { Engine } from "../engine.js"
import type { CandidateRef } from "./recall-candidates.js"
import type { AccountMemoryProfileKinds } from "./account-memory-scope.js"
import type { CandidateFilter, ScopeFilter } from "./recall-scope.js"
import type { QueryIntent } from "./evidence-ledger.js"
import { compileCandidateFilter } from "./recall-scope.js"
import { withCandidateAuthority, type CandidateAuthority } from "./candidate-authority.js"
import { escapeLikePattern, lexicalQuery } from "@mirabase/lexical"
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"
import {
  chunkCarriesQuoteSql,
  claimSourcesSql,
  sourcePositionJoinSql,
  sourcePositionsSql,
  supportedSourceExistsSql,
  usableSourceSql,
} from "./source-quote-support.js"

const EXPERIENCE_FACT_KINDS = ["experience", "workflow", "strategy", "outcome", "failure", "lesson"] as const

// Facts route recall to a current source chunk containing their verbatim quote. Missing/stale quotes cannot choose an
// arbitrary first chunk as a citation. This validates current source support; persisted Version/unit binding is
// separate.
//
// The quote is verified against the document text (`documents.content`) and then mapped to a chunk by byte range,
// because chunk text rewrites paragraph breaks as `\n\n` and long sentences are cut at chunk boundaries. A chunk that
// contains the quote verbatim is used; otherwise the chunk where the quote starts in the text (`char_start <= start <
// char_end`, UTF-8 bytes). The relation branch and authority verification share this rule in `source-quote-support.ts`.
// `%` and `_` match literally in statement term matching.
//
// `knowledge-facts` and `memory-facts` both cover all facts with no kind filter. They differ only in scope (tier),
// which the scope clause applies through the fact's source entry.
//
// Matching is lexical, not dense: the vector index holds no collection for facts. The query is tokenized with the
// shared lexical tokenizer (`lexicalQuery` terms, CJK bigrams, a budget of 32) and facts are ranked by the number of
// tokens found in `facts.statement` using `ILIKE`, because `facts` and `episode_relations` have no stored tsvector
// column. The `memory` and `experience` profiles enable this branch by default (`recall-plan.ts`).
type FactCandidateRow = {
  readonly chunk_id: string
  readonly entry_id: string
  readonly relevance: number
  readonly projection: FactProjectionMatch
}

/** Latin terms shorter than this (`i`, `a`, `ok`) carry no topic, either as substrings or with word boundaries. */
const MIN_LATIN_FACT_TERM_CHARS = 3
const ASCII_WORD = /^[a-z0-9_]+$/u
const LATIN_LETTER = /\p{Script=Latin}/u

/**
 * Builds PostgreSQL `~*` patterns for statement matching in the funnel tier. Terms come from the tokenizer and contain
 * only letters, digits, underscores and combining marks, so no escaping is needed. `\y` on non-ASCII letters depends on
 * the database locale, so only ASCII terms get word boundaries; other scripts (Chinese bigrams, `café`) still match as
 * substrings. Pure digits are not Latin terms: they get boundaries but no length limit.
 */
export function factTermPatterns(terms: readonly string[]): readonly string[] {
  return terms.flatMap((term) => {
    if (LATIN_LETTER.test(term) && [...term].length < MIN_LATIN_FACT_TERM_CHARS) return []
    return [ASCII_WORD.test(term) ? `\\y${term}\\y` : term]
  })
}

/**
 * Keeps historical claims of the same chunk from overwriting each other. Only chunks already in the fused result are
 * extended; later authorization, ranking and limits still apply.
 */
export function retainTemporalClaimCandidates(candidates: readonly CandidateRef[], projections: readonly CandidateRef[]): CandidateRef[] {
  const byChunk = new Map<string, Map<string, FactProjectionMatch>>()
  for (const ref of projections) {
    if (ref.projection?.claim_id === undefined) continue
    const claims = byChunk.get(ref.chunkId) ?? new Map<string, FactProjectionMatch>()
    claims.set(ref.projection.claim_id, ref.projection)
    byChunk.set(ref.chunkId, claims)
  }
  return candidates.flatMap((ref) => {
    const claims = byChunk.get(ref.chunkId)
    return claims === undefined ? [ref] : [...claims.values()].map((projection) => ({ ...ref, projection }))
  })
}

export async function factProjectionBranch(
  engine: Engine,
  query: string,
  filter: CandidateFilter,
  projection: "memory-facts" | "learned-experience" | "knowledge-facts",
  limit: number,
  // Low-priority text such as conversation history shares the 32-term budget of the FTS branch; the current question
  // takes priority.
  context?: string,
  intent?: QueryIntent,
  contentTermsOnly = false,
  /**
   * Authorization pushdown for the developer API (`candidate-authority.ts`). When omitted, the statement is unchanged.
   */
  authority?: CandidateAuthority,
): Promise<readonly CandidateRef[]> {
  return factProjectionBranchWithinScope(engine, query, withCandidateAuthority(compileCandidateFilter(filter), authority), projection, limit, context, true, undefined, intent, contentTermsOnly)
}

/** Shared fact-to-immutable-source routing for the separately authorized memory plane. */
export async function factProjectionBranchWithinScope(
  engine: Engine,
  query: string,
  scope: ScopeFilter,
  projection: "memory-facts" | "learned-experience" | "knowledge-facts",
  limit: number,
  context?: string,
  excludeAccountMemory = false,
  profileKinds?: AccountMemoryProfileKinds,
  intent?: QueryIntent,
  // Set by the funnel tier and the `/v2` evidence read path: the terms are the same as in `ftsBranch`, and Latin terms
  // match on word boundaries.
  contentTermsOnly = false,
): Promise<readonly CandidateRef[]> {
  const tokens = lexicalQuery(query, context, contentTermsOnly ? { dropStopwords: true } : undefined).terms
  const patterns = contentTermsOnly ? factTermPatterns(tokens) : tokens.map(escapeLikePattern)
  const profile = excludeAccountMemory ? undefined : profileKinds
  if (patterns.length === 0 && profile === undefined) return []
  const statementMatches = contentTermsOnly ? "f.statement ~* tok" : "f.statement ILIKE '%' || tok || '%'"
  const params = [...scope.params]
  const historical = intent?.temporalMode === "as_of" || intent?.temporalMode === "range"
  const at = intent?.timeInterval?.from
  const atParam = historical && at !== undefined ? `$${params.push(at)}::timestamptz` : undefined
  const end = intent?.timeInterval?.to
  const endParam = historical && end !== undefined ? `$${params.push(end)}::timestamptz` : undefined
  const temporalRank = atParam === undefined ? "0" : `CASE WHEN c.valid_from ${endParam === undefined ? `<= ${atParam}` : `< ${endParam}`}
    AND NOT EXISTS (SELECT 1 FROM claim_links l JOIN claims successor ON successor.id = l.subject_claim_id AND successor.tenant = l.tenant
      WHERE l.tenant = c.tenant AND l.object_claim_id = c.id AND l.kind IN ('updates', 'supersedes') AND successor.valid_from <= ${atParam}) THEN 1 ELSE 0 END`
  const factSource = historical ? `SELECT f.id, f.tenant, f.kind, f.status, f.created_at, c.id AS claim_id, c.statement, c.valid_from,
    ${claimSourcesSql("c")} AS sources, ${temporalRank} AS temporal_rank
    FROM claims c JOIN facts f ON f.id = c.source_fact_id AND f.tenant = c.tenant
    WHERE c.tenant = $1` : "SELECT f.*, NULL::text AS claim_id, 0 AS temporal_rank FROM facts f"
  const kindClause = (() => {
    if (profile !== undefined && profile !== "all") {
      return `AND f.kind = ANY($${params.push(profile)}::text[])`
    }
    if (projection === "memory-facts" || projection === "knowledge-facts") return ""
    params.push(EXPERIENCE_FACT_KINDS)
    return `AND f.kind = ANY($${params.length})`
  })()
  params.push(SOURCE_QUOTE_WHITESPACE)
  const whitespaceParam = `$${params.length}`
  const tokensParam = profile === undefined ? `$${params.push(patterns)}::text[]` : ""
  params.push(limit)
  const limitParam = `$${params.length}`
  const result = await engine.db.query<FactCandidateRow>(
    `WITH selected_facts AS (
       SELECT f.id AS fact_id, f.claim_id, f.statement, f.valid_from, f.sources, f.temporal_rank, f.created_at AS recorded_at,
              ${profile === undefined ? `(SELECT count(*) FROM unnest(${tokensParam}) AS tok
                WHERE ${statementMatches})` : "1"} AS relevance
         FROM (${factSource}) f
        WHERE f.tenant = $1 AND f.status <> 'deleted'
          ${excludeAccountMemory ? `AND NOT EXISTS (
            SELECT 1 FROM account_memory_items private_memory
             WHERE private_memory.tenant = f.tenant AND private_memory.fact_id = f.id
          )` : ""}
          ${kindClause}
          ${profile === undefined ? `AND EXISTS (
            SELECT 1 FROM unnest(${tokensParam}) AS tok WHERE ${statementMatches}
          )` : ""}
          AND ${supportedSourceExistsSql({
            sources: "CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END",
            scopeClauses: scope.clauses,
            whitespaceParam,
          })}
        ORDER BY f.temporal_rank DESC, ${profile === undefined ? "relevance DESC, f.id, f.claim_id" : "f.created_at DESC, f.id, f.claim_id"}
        LIMIT ${limitParam}
     ), source_entries AS (
       SELECT source->>'rawEventId' AS entry_id,
              selected.fact_id, selected.claim_id, selected.statement, selected.valid_from, selected.temporal_rank,
              source->>'quote' AS source_quote,
              selected.relevance, selected.recorded_at
         FROM selected_facts selected
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(selected.sources) = 'array'
                THEN selected.sources ELSE '[]'::jsonb END
        ) source
        WHERE ${usableSourceSql("source", whitespaceParam)}
     ), source_positions AS (
       -- Start of the quote in the body (UTF-8 bytes): once per source, without rescanning the body per chunk.
       ${sourcePositionsSql("source_entries")}
     ), ranked_chunks AS (
       SELECT c.id AS chunk_id, c.entry_id,
              source.relevance, source.temporal_rank, source.recorded_at,
              source.fact_id, source.claim_id, source.statement, source.valid_from, source.source_quote,
              ROW_NUMBER() OVER (
                PARTITION BY c.entry_id${historical && endParam !== undefined ? ", source.claim_id" : ""}
                ORDER BY source.temporal_rank DESC, source.relevance DESC, source.fact_id, source.claim_id, c.seq, c.id, source.source_quote
              ) AS entry_rank
         FROM source_entries source
         JOIN entries en ON en.id = source.entry_id
         JOIN facts f ON f.id = source.fact_id AND f.tenant = en.tenant
         JOIN chunks c ON c.entry_id = en.id AND c.version_id = en.current_version_id
         JOIN versions v ON v.id = c.version_id AND v.entry_id = en.id AND v.status = 'published'
         JOIN documents d ON d.id = c.document_id AND d.version_id = c.version_id
         LEFT JOIN source_positions position ON ${sourcePositionJoinSql("position", "source", "d")}
        WHERE ${scope.clauses.join(" AND ")}
          AND ${chunkCarriesQuoteSql("c", "source.source_quote", "position.quote_byte")}
     )
     SELECT best.chunk_id, best.entry_id,
            jsonb_strip_nulls(jsonb_build_object(
              'kind', 'fact',
              'fact_id', best.fact_id,
              'claim_id', best.claim_id,
              'statement', best.statement,
              'valid_from', to_char(
                best.valid_from AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
              ),
              'source_quote', best.source_quote
            )) AS projection,
            best.relevance::float8 AS relevance
       FROM ranked_chunks best
      WHERE best.entry_rank = 1
      ORDER BY best.temporal_rank DESC, ${profile === undefined ? "best.relevance DESC, best.entry_id, best.claim_id" : "best.recorded_at DESC, best.entry_id, best.claim_id"}
      LIMIT ${limitParam}`,
    params,
  )
  return result.rows.map((row) => ({
    chunkId: row.chunk_id,
    entryId: row.entry_id,
    score: Number((row.relevance / Math.max(1, tokens.length)).toFixed(6)),
    projection: row.projection,
  }))
}
