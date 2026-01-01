import type { Engine } from "../engine.js"
import type { CandidateRef } from "./recall-candidates.js"
import type { CandidateFilter } from "./recall-scope.js"
import { compileCandidateFilter } from "./recall-scope.js"
import { withCandidateAuthority, type CandidateAuthority } from "./candidate-authority.js"
import { escapeLikePattern, lexicalQuery } from "@mirabase/lexical"
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"
import {
  chunkCarriesQuoteSql,
  sourcePositionJoinSql,
  sourcePositionsSql,
  supportedSourceExistsSql,
  usableSourceSql,
} from "./source-quote-support.js"

type CandidateRow = {
  readonly chunk_id: string
  readonly entry_id: string
  readonly relevance: number
  readonly source_quote: string
}

// Relations are routing projections, never evidence units. Candidate relations are scope-filtered through their raw
// endpoint evidence before the candidate LIMIT, then expanded into current published chunks carrying a verified
// verbatim quote. Endpoint sources use the same rule as relation sources. Persisted source Version/unit identities
// remain a separate write-path concern.
//
// Quote support and chunk selection follow the same rule as the fact branch (`source-quote-support.ts`): the quote is
// verified against the current text; a chunk that contains it verbatim is used, otherwise the chunk where the quote
// starts.
//
// Matching is lexical on `episode_relations.predicate`, the field `stableEpisodeRelationId` also uses, with the same
// tokenizer as the fact branch (`fact-projection-recall.ts`). The `memory` profile enables this branch by default
// (`recall-plan.ts`).
export async function episodeRelationProjectionBranch(
  engine: Engine,
  query: string,
  filter: CandidateFilter,
  limit: number,
  // Conversation history shares the 32-term budget of the FTS branch; the current question takes priority.
  context?: string,
  /**
   * Authorization pushdown for the developer API (`candidate-authority.ts`). When omitted, the statement is unchanged.
   */
  authority?: CandidateAuthority,
): Promise<readonly CandidateRef[]> {
  const tokens = lexicalQuery(query, context).terms
  if (tokens.length === 0) return []
  const scope = withCandidateAuthority(compileCandidateFilter(filter), authority)
  const params = [...scope.params]
  params.push(SOURCE_QUOTE_WHITESPACE)
  const whitespaceParam = `$${params.length}`
  // `%` and `_` match literally in the predicate (as in `fact-projection-recall.ts`).
  params.push(tokens.map(escapeLikePattern))
  const tokensParam = `$${params.length}::text[]`
  params.push(limit)
  const limitParam = `$${params.length}`
  const result = await engine.db.query<CandidateRow>(
    `WITH relation_candidates AS (
       SELECT relation.id AS relation_id,
              (SELECT count(*) FROM unnest(${tokensParam}) AS tok
                WHERE relation.predicate ILIKE '%' || tok || '%') AS relevance,
              (CASE WHEN jsonb_typeof(relation.sources) = 'array'
                    THEN relation.sources ELSE '[]'::jsonb END)
              || (CASE WHEN jsonb_typeof(subject.sources) = 'array'
                       THEN subject.sources ELSE '[]'::jsonb END)
              || (CASE WHEN jsonb_typeof(object.sources) = 'array'
                       THEN object.sources ELSE '[]'::jsonb END) AS evidence_sources
         FROM episode_relations relation
         JOIN facts subject ON subject.id = relation.subject_fact_id
         JOIN facts object ON object.id = relation.object_fact_id
        WHERE relation.tenant = $1
          AND subject.tenant = $1 AND subject.status <> 'deleted'
          AND object.tenant = $1 AND object.status <> 'deleted'
          AND EXISTS (
            SELECT 1 FROM unnest(${tokensParam}) AS tok WHERE relation.predicate ILIKE '%' || tok || '%'
          )
     ), selected_relations AS (
       SELECT candidate.relation_id, candidate.relevance, candidate.evidence_sources
         FROM relation_candidates candidate
        WHERE ${supportedSourceExistsSql({
          sources: "candidate.evidence_sources",
          scopeClauses: scope.clauses,
          whitespaceParam,
        })}
        ORDER BY candidate.relevance DESC, candidate.relation_id
        LIMIT ${limitParam}
     ), source_entries AS (
       SELECT source->>'rawEventId' AS entry_id,
              source->>'quote' AS source_quote,
              selected.relevance,
              selected.relation_id
         FROM selected_relations selected
         CROSS JOIN LATERAL jsonb_array_elements(selected.evidence_sources) source
        WHERE ${usableSourceSql("source", whitespaceParam)}
     ), source_positions AS (
       ${sourcePositionsSql("source_entries")}
     ), ranked_chunks AS (
       SELECT c.id AS chunk_id, c.entry_id,
              source.source_quote, source.relevance,
              ROW_NUMBER() OVER (
                PARTITION BY c.entry_id
                ORDER BY source.relevance DESC, source.relation_id, c.seq, c.id, source.source_quote
              ) AS entry_rank
         FROM source_entries source
         JOIN entries en ON en.id = source.entry_id
         JOIN chunks c ON c.entry_id = en.id AND c.version_id = en.current_version_id
         JOIN versions v ON v.id = c.version_id AND v.entry_id = en.id AND v.status = 'published'
         JOIN documents d ON d.id = c.document_id AND d.version_id = c.version_id
         LEFT JOIN source_positions position ON ${sourcePositionJoinSql("position", "source", "d")}
        WHERE ${scope.clauses.join(" AND ")}
          AND ${chunkCarriesQuoteSql("c", "source.source_quote", "position.quote_byte")}
     )
     SELECT best.chunk_id, best.entry_id, best.source_quote, best.relevance::float8 AS relevance
       FROM ranked_chunks best
      WHERE best.entry_rank = 1
      ORDER BY best.relevance DESC, best.entry_id
      LIMIT ${limitParam}`,
    params,
  )
  return result.rows.map((row) => ({
    chunkId: row.chunk_id,
    entryId: row.entry_id,
    score: Number((row.relevance / tokens.length).toFixed(6)),
    sourceQuotes: [row.source_quote],
  }))
}
