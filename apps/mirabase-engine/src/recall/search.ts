import type { Engine } from "../engine.js"
import { legacyDefaultReferencePredicate } from "../db/space-truth.js"
import { DOCUMENT_ATTACHMENT_SOURCE_TYPE } from "./recall-scope.js"
import { snapEnd, snapStart } from "@mirabase/text-boundaries"
import { escapeLikePattern, lexicalQuery, segmentForFts } from "@mirabase/lexical"
import { compileLexicalCoverage } from "./lexical-coverage.js"

// Instant search fast path: FTS plus title ILIKE only, no embedding, rerank or LLM; the target is under 50 ms. The
// search box calls it on a 150 ms debounce to add entries whose text matches but whose title does not; semantic
// retrieval goes through /v1/recalls.
//
// Order: number of distinct query terms matched, then `ts_rank_cd` normalized by document length, then entry id.
// Unnormalized cover density only counts occurrences, so a long text repeating one term would outrank a short text
// containing the whole query; without the id tie-break, order would follow physical row order. The score is consistent
// with this order, so clients may sort by score.

const RESULT_LIMIT = 20
// Gives a stable rank to short queries that match the title by ILIKE but have no bigram coverage.
const TITLE_HIT_FLOOR = 0.05
// Normalization flag of `ts_rank_cd`: 1 divides by 1 + log(document length).
const RANK_NORMALIZATION = 1
const SNIPPET_RADIUS = 60
// Snapping gives up at most this many characters to find a boundary; otherwise it falls back to a hard cut.
const SNIPPET_SLACK = 30

export type InstantSearchResult = {
  readonly entryId: string
  readonly title: string
  readonly snippet: string
  readonly sourceType: string
  readonly kind: string
  readonly score: number
  readonly capturedAt: string
}

type SearchRow = {
  readonly entry_id: string
  readonly score: number
  readonly snippet_source: string | null
  readonly title: string | null
  readonly source_type: string
  readonly kind: string | null
  readonly captured_at: string
}

// Excerpt of ±60 characters around the matched token, or the beginning when there is no match. Both ends snap to
// sentence or word boundaries; snapping only shrinks the window and never removes the matched token.
export function makeSnippet(source: string, query: string): string {
  const text = source.replaceAll("\n", " ").trim()
  const lower = text.toLowerCase()
  const tokens = segmentForFts(query)
  let at = -1
  let hitLength = 0
  for (const token of tokens) {
    at = lower.indexOf(token.toLowerCase())
    if (at >= 0) {
      hitLength = token.length
      break
    }
  }
  if (at < 0) {
    at = 0
    hitLength = 0
  }
  const roughStart = Math.max(0, at - SNIPPET_RADIUS)
  const roughEnd = Math.min(text.length, at + SNIPPET_RADIUS)
  const start = snapStart(text, roughStart, Math.min(SNIPPET_SLACK, at - roughStart))
  const end = snapEnd(
    text,
    roughEnd,
    Math.max(0, Math.min(SNIPPET_SLACK, roughEnd - (at + hitLength))),
  )
  const body = text.slice(start, end).trim()
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`
}

export async function instantSearch(
  engine: Engine,
  rawQuery: string,
  collectionId?: string,
): Promise<InstantSearchResult[]> {
  const query = rawQuery.trim()
  if (query === "") return []

  // Entry-level visibility clauses are built once because both hit branches use them.
  const scopeClauses = [
    "en.tenant = $1",
    "en.deleted = FALSE",
    "en.superseded_by IS NULL",
    "en.tier = 'knowledge'",
    "en.memory_kind IS NULL AND en.source_type <> 'agent_profile'",
    "EXISTS (SELECT 1 FROM versions v WHERE v.id = en.current_version_id AND v.index_state = 'indexed')",
    // Document attachments never reach any retrieval surface (same invariant as `compileCandidateFilter`).
    `en.source_type <> '${DOCUMENT_ATTACHMENT_SOURCE_TYPE}'`,
  ]
  const params: unknown[] = [engine.tenant]
  if (collectionId !== undefined && collectionId !== "") {
    // The "__default__" sentinel means entries in no library, as in the recall scope.
    if (collectionId === "__default__") {
      scopeClauses.push(legacyDefaultReferencePredicate("en.collection_id", "en.tenant"))
    } else {
      params.push(collectionId)
      scopeClauses.push(`en.collection_id = $${params.length}`)
    }
  }

  params.push(`%${escapeLikePattern(query)}%`)
  const likeParam = `$${params.length}`

  // A query with no tokens (for example only symbols) falls back to title ILIKE only; an empty `to_tsquery` raises an
  // error.
  const lexical = lexicalQuery(query)
  // Score = (distinct terms matched + normalized rank) / (terms + 1). One more matched term outweighs any rank
  // difference, and rank is squeezed into [0,1) before adding, so the order is lexicographic and the score is monotonic
  // in it.
  const scale = lexical.terms.length + 1
  let ftsHitCte = ""
  if (lexical.match !== "") {
    params.push(lexical.match)
    const matchParam = `$${params.length}`
    params.push(lexical.terms)
    const termsParam = `$${params.length}::text[]`
    const coverage = compileLexicalCoverage(query, "c.fts", params)
    ftsHitCte = `
      fts_chunk AS (
        SELECT c.entry_id, c.seq, c.text,
               (SELECT count(*) FROM unnest(${termsParam}) AS term(value)
                 WHERE c.fts @@ to_tsquery('simple', term.value))::int AS matched,
               ts_rank_cd(c.fts, to_tsquery('simple', ${matchParam}), ${RANK_NORMALIZATION}) AS rank
          FROM chunks c
          JOIN scoped en ON en.id = c.entry_id
         WHERE c.version_id = en.current_version_id
           AND c.fts @@ to_tsquery('simple', ${matchParam})
           AND ${coverage}
      ),
      fts_hit AS (
        SELECT DISTINCT ON (entry_id)
               entry_id, matched, (rank / (rank + 1))::float8 AS fts_score, text AS snippet_source
          FROM fts_chunk
         ORDER BY entry_id, matched DESC, rank DESC, seq
      ),`
  } else {
    // The CTE must exist even with an empty tsquery; otherwise the FULL JOIN below would need two variants.
    ftsHitCte = `
      fts_hit AS (
        SELECT NULL::text AS entry_id, 0::int AS matched, NULL::float8 AS fts_score, NULL::text AS snippet_source
         WHERE FALSE
      ),`
  }

  params.push(RESULT_LIMIT)
  const limitParam = `$${params.length}`

  // Why this is not written as `(c.fts @@ … OR d.title ILIKE …)`: the two sides of that OR are on `chunks` and
  // `documents`, BitmapOr cannot combine bitmaps across tables, and the planner would join chunks and documents first
  // and test every row.
  //
  // It is split into two branches that each use an index:
  //   fts_hit reads only chunks (a role under row-level security cannot use the GIN index on `fts`, see migrations 0128
  //   and 0129: it tests chunk by chunk without joining documents);
  //   title_hit scans only documents (the title is a short column; content is in TOAST and not scanned).
  // The two are FULL JOINed, deduplicated, sorted and cut to 20 rows; metadata (title, source, kind) is fetched for
  // those 20 only.
  //
  // Semantics:
  // - The representative chunk of an entry is the one with the most matched terms, then the highest rank, then the
  //   smallest seq; it gives both the score and the snippet source.
  // - title_hit is equivalent to bool_or(d.title ILIKE); % and _ in the title match literally.
  // - For a title-only hit the chunk with the smallest seq is the snippet source.
  // - title_hit requires the entry's current version to have chunks: an entry without chunks cannot be retrieved and
  //   must not appear in search.
  const score = `((COALESCE(f.matched, 0) + greatest(
                   COALESCE(f.fts_score, 0::float8),
                   CASE WHEN t.entry_id IS NOT NULL THEN ${TITLE_HIT_FLOOR} ELSE 0 END
                 )) / ${scale})::float8`
  const sql = `
    WITH scoped AS (
      SELECT en.id, en.current_version_id, en.source_type,
             COALESCE(en.occurred_at, en.created_at) AS captured_at
        FROM entries en
       WHERE ${scopeClauses.join(" AND ")}
    ),${ftsHitCte}
    title_hit AS (
      SELECT DISTINCT en.id AS entry_id
        FROM documents d
        JOIN scoped en ON en.current_version_id = d.version_id
       WHERE d.title ILIKE ${likeParam}
         AND EXISTS (
           SELECT 1 FROM chunks c
            WHERE c.entry_id = en.id AND c.version_id = en.current_version_id
         )
    ),
    ranked AS (
      SELECT COALESCE(f.entry_id, t.entry_id) AS entry_id,
             ${score} AS score,
             f.snippet_source
        FROM fts_hit f
        FULL JOIN title_hit t ON t.entry_id = f.entry_id
       ORDER BY score DESC, COALESCE(f.entry_id, t.entry_id)
       LIMIT ${limitParam}
    )
    SELECT r.entry_id,
           r.score,
           COALESCE(r.snippet_source, fallback.text) AS snippet_source,
           (SELECT min(d.title) FROM documents d WHERE d.version_id = en.current_version_id) AS title,
           en.source_type,
           (SELECT min(cap.kind) FROM captures cap WHERE cap.version_id = en.current_version_id) AS kind,
           en.captured_at::text AS captured_at
      FROM ranked r
      JOIN scoped en ON en.id = r.entry_id
      LEFT JOIN LATERAL (
        SELECT c.text
          FROM chunks c
         WHERE c.entry_id = r.entry_id AND c.version_id = en.current_version_id
         ORDER BY c.seq
         LIMIT 1
      ) fallback ON r.snippet_source IS NULL
     ORDER BY r.score DESC, r.entry_id`

  const result = await engine.db.query<SearchRow>(sql, params)

  return result.rows.map((row) => ({
    entryId: row.entry_id,
    title: row.title ?? "",
    snippet: makeSnippet(row.snippet_source ?? "", query),
    sourceType: row.source_type,
    kind: row.kind ?? "content",
    score: Number(row.score),
    capturedAt: new Date(row.captured_at).toISOString(),
  }))
}
