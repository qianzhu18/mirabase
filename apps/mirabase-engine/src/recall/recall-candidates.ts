import type { FactProjectionMatch } from "../contract.js"
import type { Engine } from "../engine.js"
import { chunkPreviewSql, type PreviewLimit } from "./preview-limits.js"
import { resolveCandidatesPerBranch } from "@mirabase/retrieval-policy"
import type { CandidateFilter } from "./recall-scope.js"
import { compileCandidateFilter } from "./recall-scope.js"
import type { DenseCandidate } from "../search-projection/search-index.js"
import { lexicalQuery } from "@mirabase/lexical"
import { lexicalIndexEnabled } from "./lexical-index-switch.js"
import { compileLexicalCoverage } from "./lexical-coverage.js"
import { contextScopeSql, contextVersionSql, historicalContext, type ContextReadSelection } from "./context-scope.js"
import type { LexicalStrength } from "./retrieval-explain.js"
import { withCandidateAuthority, type CandidateAuthority } from "./candidate-authority.js"

// Candidate layer of recall: finds ids and ranks them, and never reads text.
//
// The `vector`, `entry_vector` and `fts` branches are candidate retrieval for the durable tier and are exported so that
// cloud recall (`cloud-api/resources/recall-routes.ts`) uses the same implementation: two copies of the SQL would let
// one scope diverge. Orchestration (dual time-window runs, fact and episode projections, footprint, answers) is
// deliberately not here.
//
// Both dense branches (chunk and entry/version centroid) go through read-path ports, `engine.candidateIndex` and
// `engine.entryCentroidCandidateIndex`, implemented only by the vector index. Both ports are optional and wired only
// under `MIRABASE_SEARCH_PROJECTION_STORE=qdrant`. When a port is missing or its call fails, `vectorBranch` /
// `entryVectorBranch` throw `DenseCandidateIndexUnavailableError`, and `recall.ts` degrades to FTS-only
// (`mirabase_recall_degraded_total`) instead of returning 5xx. The `fts` branch is a built-in PostgreSQL query that a
// different retrieval backend does not replace. See `docs/adr-0004-retrieval-candidate-port.md`.

/**
 * A candidate in the fusion layer: the port's `DenseCandidate` plus an optional semantic explanation.
 *
 * `projection` comes from the engine's built-in fact and relation projection branches (an external port cannot and must
 * not return it). It explains why the candidate was routed back; the citation unit is still the raw chunk.
 *
 * `ftsMatch` comes from `ftsBranch`: true means terms matched and cover enough of a Chinese query, false means
 * insufficient coverage. It is separate from the semantic reranker's relevance score: the floor filter (see
 * `recall-selection.ts`) uses it to pass true lexical matches that the reranker underrates.
 */
export type CandidateRef = DenseCandidate & {
  readonly projection?: FactProjectionMatch
  readonly ftsMatch?: boolean
  /**
   * Strong lexical match (`isStrongLexicalMatch`): the only thing that bypasses the rerank floor on the answer path.
   * `ftsMatch: true` has passed the Chinese coverage check, but single English words still match by OR, so answers
   * require strong lexical evidence in addition. The search endpoints and the `/v1` compatibility path pass on
   * `ftsMatch` (`RecallSelectionInput.floorPolicy`).
   */
  readonly ftsStrong?: boolean
  /** Relation-only routes must retain at least one verified quote at each authority read. */
  readonly sourceQuotes?: readonly string[]
}

export type QueryEmbedding = Promise<readonly number[] | undefined>

type CandidateRow = {
  readonly chunk_id: string
  readonly entry_id: string
  readonly score: number
}

type FtsCandidateRow = CandidateRow & {
  readonly matched_terms: readonly string[]
  readonly lexical_coverage: boolean
}

/**
 * At least half of the terms must match to cover the question. Chinese is split into bigrams and function-word bigrams
 * dilute the ratio, so the threshold is not higher.
 */
const STRONG_LEXICAL_COVERAGE = 0.5
/**
 * A string of at least three characters mixing Latin letters and digits (a passcode, model or serial number): one match
 * is enough to show the chunk is about it.
 */
const DISTINCTIVE_TOKEN = /^(?=.*[a-z])(?=.*\d)[a-z\d]{3,}$/iu
/** The query is a single non-CJK word of at least this length (Tailscale, Kubernetes): that word is the question. */
const LONE_WORD_MIN_CHARS = 4
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/**
 * Whether an FTS match is strong enough to bypass the rerank floor; a lexical match can be a namesake, the same topic
 * or an unrelated mention.
 *
 * - A quoted phrase query (`phrase`, from `lexicalQuery().phrased`): a match means every phrase is present. It is not
 *   inferred from the text of `match`: a phrase clause in the legacy form also contains ` | `, and a single unquoted
 *   term has no operator.
 * - A mixed letter-digit string matched: exact strings such as passcodes and model numbers are what the reranker
 *   underrates and the user wants.
 * - At least two terms matched and at least half covered: most of the question's wording is in the chunk.
 * - The query is a single long non-CJK word and it matched.
 *
 * A single matched term is never enough: one common bigram ("什么", "多少") is already half of a two-term question.
 */
export function isStrongLexicalMatch(input: {
  readonly phrase: boolean
  readonly terms: readonly string[]
  readonly matched: readonly string[]
}): boolean {
  if (input.phrase) return true
  if (input.terms.length === 0 || input.matched.length === 0) return false
  if (input.matched.some((term) => DISTINCTIVE_TOKEN.test(term))) return true
  if (input.matched.length >= 2) return input.matched.length / input.terms.length >= STRONG_LEXICAL_COVERAGE
  const [only] = input.terms
  return input.terms.length === 1 && only !== undefined && input.matched[0] === only &&
    only.length >= LONE_WORD_MIN_CHARS && !CJK_CHAR.test(only)
}

function toRef(row: FtsCandidateRow): CandidateRef {
  return { chunkId: row.chunk_id, entryId: row.entry_id, score: row.score, ftsMatch: row.lexical_coverage }
}

/**
 * Thrown when the dense candidate port is not wired or its call fails. Both mean there is no dense candidate source
 * this time, which differs from the port returning an empty array (see the `DenseCandidateIndex` contract in
 * `search-index.ts`).
 *
 * `recall.ts` detects this class with `instanceof` and marks the recall as degraded to FTS-only
 * (`mirabase_recall_degraded_total`) instead of counting one branch failure.
 */
export class DenseCandidateIndexUnavailableError extends Error {
  override readonly name = "DenseCandidateIndexUnavailableError"

  constructor() {
    super("dense candidate index (Qdrant) is not configured")
  }
}

/**
 * Dense candidates at chunk level, through the read-path port.
 *
 * This function only obtains the query vector; filtering, ranking and limiting live in the port implementation
 * (`search-projection/qdrant/candidate-index.ts`). It throws `DenseCandidateIndexUnavailableError` when the port is not
 * wired and lets a port failure propagate; `recall.ts` handles both in its degradation check.
 */
export async function vectorBranch(
  engine: Engine,
  queryEmbedding: QueryEmbedding,
  filter: CandidateFilter,
  limit = resolveCandidatesPerBranch(engine.env),
): Promise<readonly CandidateRef[]> {
  const embedding = await queryEmbedding
  if (embedding === undefined) return []
  if (engine.candidateIndex === undefined) throw new DenseCandidateIndexUnavailableError()
  return engine.candidateIndex.searchDense({
    // Only vectors from the current embedder are compared: after a model change old vectors are in another space and
    // cross-space cosine distance is noise. A re-embedding job at startup replaces the old vectors.
    modelId: engine.embedder.model,
    vector: embedding,
    filter,
    limit,
  })
}

/**
 * Entry centroid candidates: the vector index selects entries by centroid similarity, PostgreSQL verifies their current
 * version and scope/ACL, and each surviving entry contributes one representative chunk.
 *
 * The vector index only proposes candidates and does not authorize: a centroid point may come from an entry that has
 * since changed version or lost access. `en.current_version_id = qc.source_version_id` rejects stale centroid matches
 * and, with the scope clause of `compileCandidateFilter`, is the authoritative check of this step. The representative
 * chunk is the one with the lowest sequence number; the score is the centroid similarity returned by the index, with
 * the same meaning as `DenseCandidate.score` (higher is more relevant).
 */
export async function entryVectorBranch(
  engine: Engine,
  queryEmbedding: QueryEmbedding,
  filter: CandidateFilter,
  limit = resolveCandidatesPerBranch(engine.env),
): Promise<readonly CandidateRef[]> {
  const embedding = await queryEmbedding
  if (embedding === undefined) return []
  const centroidIndex = engine.entryCentroidCandidateIndex
  if (centroidIndex === undefined) throw new DenseCandidateIndexUnavailableError()
  const centroidCandidates = await centroidIndex.searchCentroids({
    modelId: engine.embedder.model,
    vector: embedding,
    filter,
    limit,
  })
  if (centroidCandidates.length === 0) return []

  const scope = compileCandidateFilter(filter)
  const params = [...scope.params]
  params.push(centroidCandidates.map((candidate) => candidate.entryId))
  const entryIdsParam = `$${params.length}::text[]`
  params.push(centroidCandidates.map((candidate) => candidate.sourceVersionId))
  const versionIdsParam = `$${params.length}::text[]`
  const result = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `SELECT DISTINCT ON (qc.entry_id) c.id AS chunk_id, qc.entry_id
       FROM unnest(${entryIdsParam}, ${versionIdsParam}) AS qc(entry_id, source_version_id)
       JOIN entries en ON en.id = qc.entry_id AND en.current_version_id = qc.source_version_id
       JOIN chunks c ON c.entry_id = en.id AND c.version_id = en.current_version_id
      WHERE ${scope.clauses.join(" AND ")}
      ORDER BY qc.entry_id, c.seq`,
    params,
  )
  const scoreByEntry = new Map(centroidCandidates.map((candidate) => [candidate.entryId, candidate.score]))
  const rankByEntry = new Map(centroidCandidates.map((candidate, index) => [candidate.entryId, index]))
  return result.rows
    .map((row) => ({ chunkId: row.chunk_id, entryId: row.entry_id, score: scoreByEntry.get(row.entry_id) ?? 0 }))
    .sort((a, b) => (rankByEntry.get(a.entryId) ?? 0) - (rankByEntry.get(b.entryId) ?? 0))
}

/**
 * Lexical candidates: PostgreSQL FTS, with Chinese split into bigrams and the `simple` configuration.
 *
 * Not behind a port: projection points carry a sparse vector from the same tokenizer
 * (`SearchProjectionPoint.sparseVector`), but the read path has no sparse port, so lexical candidates use this query
 * and RRF fusion stays built in. Only the dense side is pluggable.
 *
 * Order: number of distinct matched terms, then `ts_rank_cd` normalized by document length, then `(entry_id, seq)`. The
 * last key is not the chunk id: chunk ids change with every version and would reorder ties, while entry id and chunk
 * sequence are stable across versions.
 *
 * `context` (optional) is low-priority text such as conversation history: its terms come after the current question
 * within the 32-term budget, and its quotes do not form required phrases (`lexicalQuery`).
 *
 * `contentTermsOnly` is set by the funnel tier and the `/v2` evidence read path: English stop words are removed from
 * the query, and matching, coverage and strength use the same terms. Otherwise words such as `what` and `my` would make
 * the whole store a lexical match.
 */
export async function ftsBranch(
  engine: FtsEngine,
  query: string,
  filter: CandidateFilter,
  limit = resolveCandidatesPerBranch(engine.env),
  ...rest: FtsBranchOptions
): Promise<readonly CandidateRef[]> {
  // With `MIRABASE_LEXICAL_INDEX` off (the default) the candidate function is never called and the statement is
  // identical to the one before 0128 (`recall/fts-statement-pre-0128.test.ts` compares it verbatim).
  return ftsCandidates(lexicalIndexEnabled(engine.env) ? "index" : "scan", engine.db, query, filter, limit, ...rest)
}

/** What `ftsBranch` needs: a way to send statements and the deployment switch. Production passes the whole `Engine`. */
export type FtsEngine = { readonly db: Pick<Engine["db"], "query">; readonly env: Engine["env"] }

/**
 * The statement from before migration 0128: reads `chunks` directly and evaluates the match per chunk after row-level
 * security. `ftsBranch` sends it when `MIRABASE_LEXICAL_INDEX` is off. This entry point ignores the switch and serves
 * as the reference for `developer-api/fts-candidate-equivalence.test.ts` and
 * `migrations/chunk-lexemes-migration.test.ts` (both statements return the same rows).
 */
export async function ftsBranchByScan(
  engine: FtsEngine,
  query: string,
  filter: CandidateFilter,
  limit = resolveCandidatesPerBranch(engine.env),
  ...rest: FtsBranchOptions
): Promise<readonly CandidateRef[]> {
  return ftsCandidates("scan", engine.db, query, filter, limit, ...rest)
}

/** Arguments of `ftsBranch` after `limit`; order and meaning as in `ftsCandidates`. */
export type FtsBranchOptions = [
  context?: string,
  contextSelection?: ContextReadSelection,
  contentTermsOnly?: boolean,
  extraCoverage?: (matchedTerms: readonly string[]) => boolean,
  onLexical?: (chunkId: string, matched: readonly string[], strength: LexicalStrength) => void,
  authority?: CandidateAuthority,
  previewLimits?: readonly PreviewLimit[],
]

/**
 * The lexical candidate statement.
 *
 * - `scan`: the form from before 0128 (`ftsBranchByScan`), called the original arm below.
 * - `index` (production): when the caller can read the full text of the Spaces and names 1 to 16 of them
 *   (`indexedSpaces`), a CTE evaluated once calls `mirabase_fts_candidate_ids(Space, tsquery)` (migration 0128,
 *   security invoker). Through the GIN on `chunk_lexemes`, keyed by tenant and Space, it returns the ids of the text
 *   chunks in the session tenant and those Spaces that may match, touching only those Spaces' keys. The original arm is
 *   then written three times and joined with `UNION ALL`:
 *   - The function returns NULL (do not use: the side table cannot express the query, too many matches, an entry moved
 *     Space and its keys are not rewritten yet, or the session has tenant-wide scope): the first arm's `… IS NULL` is
 *     true and it is the original arm; the other two return no rows.
 *   - The function returns an array: the first arm's `… IS NULL` has no column reference, so the executor evaluates it
 *     once and skips the arm. The second arm reads text: `chunks c` becomes the rows of `chunks` whose id is in the
 *     array, entries and documents are found by primary key, and only `memory_scope IS NULL` rows are kept. The third
 *     arm reads memories: the original arm plus `memory_scope IS NOT NULL` (memory entries are not in the side table;
 *     see the migration header), entered through the partial index on memory entries.
 *   Other reads send the original arm unchanged.
 *   Every original condition is kept in all three arms, including `c.fts @@ …`, and `chunks`, `entries` and `documents`
 *   remain subject to row-level security under the caller's role. The function returns a superset of the text chunks
 *   that match lexically in the session tenant and those Spaces. Every `memory_scope IS NULL` row of the original arm
 *   is in the session tenant (row-level security), in those Spaces (`en.collection_id = ANY(…)` in the scope) and has
 *   `@@` true, so it is in the array; rows with `memory_scope` set are all in the third arm. The last two arms together
 *   are therefore the same row set as the original arm, without overlap, and the scoring expressions are unchanged.
 *
 * The indexed form adds `m.id` as the last sort key. The original key is `(count, score, entry_id, seq)`; all four can
 * tie only in a history read with `relatedRefs` (a chunk of another version of the same entry with the same `seq`), and
 * history reads never use the index. Both forms therefore order rows identically. The original statement omits the
 * extra key so that it stays identical to the statement before 0128 when the switch is off.
 */
/**
 * Whether this read may take candidates through `chunk_lexemes`: returns the Spaces it names, or undefined (the
 * statement from before 0128 is sent).
 *
 * The index yields every text chunk in those Spaces that may match lexically, and the work to fetch them grows with the
 * match count. It is therefore used only when the caller can read the full text of the Spaces: for a read narrowed
 * below Space level, the duration would reveal how many unreadable matches exist. All criteria come from the caller's
 * own descriptor, and anything uncertain counts as narrowed:
 * - No Space named, more than `FTS_CANDIDATE_MAX_SPACES` named, or combined with the legacy "not in any Space"
 *   criterion (which is not a `collection_id` equality).
 * - Entries named (such a read only reads those entries' chunks and the original statement already follows them).
 * - Read roots (`readRootScope`, `pathAncestors`, `authority.readScope`).
 * - Label conditions (`labels`, `labelExpression`): the metadata scope of a key is pushed down through them and is
 *   indistinguishable here from the caller's own label filter, so neither uses the index.
 * - Share previews (`previewLimits`).
 * Other agents' private memories and entries in the trash are not checked here: they are never in the index (memory
 * entries have their own arm).
 *
 * A second group is excluded for speed, not for leakage: reads whose own filter keeps few entries (source type,
 * language, label set, topic, time range; entries or folders named by a context read). Content kinds (`includeKinds`)
 * do not count: most context reads carry them and they are not narrow. The original statement enters from the entry
 * side and reads no chunks of filtered-out entries, while the by-id arm has a fixed join order that fetches every
 * lexically matching chunk before filtering, so a stricter filter costs more. These reads send the original statement.
 * The criteria look only at which fields the request carries, never at data.
 */
function indexedSpaces(
  filter: CandidateFilter,
  authority: CandidateAuthority | undefined,
  previewLimits: readonly PreviewLimit[] | undefined,
  contextSelection: ContextReadSelection | undefined,
): readonly string[] | undefined {
  const libraries = filter.libraries
  if (libraries === undefined || libraries.includeUncollected || filter.entryIds !== undefined) return undefined
  if (filter.readRootScope !== undefined || filter.pathAncestors !== undefined) return undefined
  if (filter.labels !== undefined || filter.labelExpression !== undefined) return undefined
  if (authority?.readScope === true || previewLimits !== undefined) return undefined
  const given = (values: readonly string[] | undefined): boolean => values !== undefined && values.length > 0
  if (given(filter.sourceTypes) || given(filter.languages) || given(filter.tagCollections) || given(filter.topics)) return undefined
  if (filter.entryTimeFrom !== undefined || filter.entryTimeTo !== undefined) return undefined
  if (contextSelection?.entryIds !== undefined || contextSelection?.folderIds !== undefined) return undefined
  // History reads (as of a time, pinned versions, server-selected related chunks) read chunks of old versions and
  // superseded entries, which are not in the side table, so they use the original statement.
  if (historicalContext(contextSelection)) return undefined
  const ids = [...new Set(libraries.ids)]
  return ids.length >= 1 && ids.length <= FTS_CANDIDATE_MAX_SPACES ? ids : undefined
}

/**
 * Same value as `FTS_CANDIDATE_MAX_SPACES` in migration 0128 (pinned by `migrations/chunk-lexemes-migration.test.ts`).
 */
export const FTS_CANDIDATE_MAX_SPACES = 16

export async function ftsCandidates(
  source: "index" | "scan",
  db: Pick<Engine["db"], "query">,
  query: string,
  filter: CandidateFilter,
  limit: number,
  context?: string,
  contextSelection?: ContextReadSelection,
  contentTermsOnly = false,
  /**
   * Asked again when the candidate layer's coverage criterion fails (set by the `fast` tier of the `/v2` context
   * router, see `context-router/task-coverage.ts`). It can only turn a fail into a pass, never the reverse; when
   * omitted `ftsMatch` is unchanged.
   */
  extraCoverage?: (matchedTerms: readonly string[]) => boolean,
  /**
   * `explain: true` in the developer API: which terms each matching chunk matched and how strongly. Nothing runs when
   * omitted.
   */
  onLexical?: (chunkId: string, matched: readonly string[], strength: LexicalStrength) => void,
  /**
   * Developer API: pushes the read criterion of authority verification down into the candidates
   * (`candidate-authority.ts`). When omitted, the statement is unchanged.
   */
  authority?: CandidateAuthority,
  /**
   * Internal share preview (share-answers under `/internal`): only chunks inside the visible prefix. When omitted, the
   * statement is unchanged.
   */
  previewLimits?: readonly PreviewLimit[],
): Promise<readonly CandidateRef[]> {
  const lexicalOptions = contentTermsOnly ? { dropStopwords: true } : undefined
  const lexical = lexicalQuery(query, context, lexicalOptions)
  if (lexical.match === "") return []
  const scope = withCandidateAuthority(compileCandidateFilter(filter, historicalContext(contextSelection)), authority)
  const params = [...scope.params, lexical.match]
  const queryParam = `$${params.length}`
  params.push(lexical.terms)
  const termsParam = `$${params.length}::text[]`
  // Coverage uses only the current query, so conversation history does not dilute the terms the user is looking for
  // now.
  const coverage = compileLexicalCoverage(query, "m.fts", params, lexicalOptions)
  const selection = contextSelection === undefined ? "c.version_id = en.current_version_id"
    : `${contextScopeSql(contextSelection, params)} AND ${contextVersionSql(contextSelection, params)}`
  const preview = chunkPreviewSql(params, previewLimits)
  const spaces = indexedSpaces(filter, authority, previewLimits, contextSelection)
  const result = source === "index" && spaces !== undefined
    ? await db.query<FtsCandidateRow>(indexedStatement(spaces, params, { queryParam, termsParam, coverage, clauses: scope.clauses, selection, preview, limit }), params)
    : await legacyStatement()
  // The statement from before 0128. Do not change it, whitespace included: it must stay verbatim. Sent when the switch
  // is off or the read does not use the index.
  async function legacyStatement(): Promise<{ readonly rows: readonly FtsCandidateRow[] }> {
    params.push(limit)
    // Returns the same rows as a single-level query without repeating work:
    // - Each term's tsquery is converted once (`terms`), not once per matching row and term in both SELECT and ORDER
    //   BY.
    // - A chunk's `fts` is mostly stored out of line and would be detoasted for every `@@`. `|| ''::tsvector` in `f`
    //   yields the detoasted copy, which scoring, per-term matching and coverage all use. Do not remove the two `OFFSET
    //   0`: without them the planner flattens the subqueries and the expressions are recomputed everywhere.
    // - The matched terms are computed once per row and their count is the sort key. Terms come out in the order given.
    // - Not materialized as a CTE: that would put every matching row's `fts` into temporary storage and spill to disk
    //   under the default 4MB work_mem. Only the top N rows kept by the sort carry it, and coverage is computed for
    //   those N rows.
    return db.query<FtsCandidateRow>(
      // The join on documents is not used by SELECT; it is kept so that the row set stays equivalent.
      `WITH terms AS MATERIALIZED (
       SELECT term.value, term.ord, to_tsquery('simple', term.value) AS q
         FROM unnest(${termsParam}) WITH ORDINALITY AS term(value, ord)
     )
     SELECT m.id AS chunk_id, m.entry_id, m.score,
            ${coverage} AS lexical_coverage,
            m.matched_terms
       FROM (
         SELECT c.id, c.entry_id, c.seq, f.fts,
                ts_rank_cd(f.fts, to_tsquery('simple', ${queryParam}), 1) AS score,
                ARRAY(SELECT terms.value FROM terms WHERE f.fts @@ terms.q ORDER BY terms.ord) AS matched_terms
           FROM chunks c
           JOIN entries en ON en.id = c.entry_id
           JOIN documents d ON d.id = c.document_id
           CROSS JOIN LATERAL (SELECT c.fts || ''::tsvector AS fts OFFSET 0) AS f
          WHERE ${scope.clauses.join(" AND ")}
            AND ${selection}
            ${preview}
            AND c.fts @@ to_tsquery('simple', ${queryParam})
         OFFSET 0
       ) AS m
      ORDER BY cardinality(m.matched_terms) DESC, m.score DESC, m.entry_id, m.seq
      LIMIT $${params.length}`,
      params,
    )
  }
  return result.rows.map((row) => {
    const strong = isStrongLexicalMatch({ phrase: lexical.phrased, terms: lexical.terms, matched: row.matched_terms })
    const ref = toRef(row)
    const covered = ref.ftsMatch === true || extraCoverage === undefined ? ref : { ...ref, ftsMatch: extraCoverage(row.matched_terms) }
    onLexical?.(row.chunk_id, row.matched_terms, strong ? "strong" : covered.ftsMatch === true ? "covered" : "partial")
    return { ...covered, ...(strong ? { ftsStrong: true } : {}) }
  })
}


/** The fragments the indexed statement needs, already built by `ftsCandidates`. */
type StatementParts = {
  readonly queryParam: string
  readonly termsParam: string
  readonly coverage: string
  readonly clauses: readonly string[]
  readonly selection: string
  readonly preview: string
  readonly limit: number
}

/**
 * The indexed statement (`MIRABASE_LEXICAL_INDEX=on` and the read accepted by `indexedSpaces`): the candidate function
 * runs in a CTE evaluated once and the original arm is written three times, joined with `UNION ALL` (see the comment
 * above `ftsCandidates`). Pushes the Spaces and `limit` onto `params`.
 */
function indexedStatement(spaces: readonly string[], params: unknown[], parts: StatementParts): string {
  const { queryParam, termsParam, coverage, clauses, selection, preview } = parts
  type ArmShape = { readonly gate: string; readonly from?: string; readonly match?: string }
  const arm = (shape: ArmShape): string => `
         SELECT c.id, c.entry_id, c.seq, f.fts,
                ts_rank_cd(f.fts, to_tsquery('simple', ${queryParam}), 1) AS score,
                ARRAY(SELECT terms.value FROM terms WHERE f.fts @@ terms.q ORDER BY terms.ord) AS matched_terms
           FROM ${shape.from ?? `chunks c
           JOIN entries en ON en.id = c.entry_id
           JOIN documents d ON d.id = c.document_id`}
           CROSS JOIN LATERAL (SELECT c.fts || ''::tsvector AS fts OFFSET 0) AS f
          WHERE ${clauses.join(" AND ")}
            AND ${selection}
            ${preview}
            AND c.fts @@ ${shape.match ?? `to_tsquery('simple', ${queryParam})`}
            ${shape.gate}`
  const candidateCte = `,
     cand AS MATERIALIZED (
       SELECT mirabase_fts_candidate_ids($${String(params.push(spaces))}::text[], ${queryParam}) AS ids
     )`
  // In the by-id arm and the memory arm the tsquery is an unparameterized subquery: the planner cannot see its value,
  // so row estimates do not depend on how common the term is in database-wide statistics, which other tenants' wording
  // affects. It is evaluated once at execution.
  const hiddenQuery = `(SELECT to_tsquery('simple', ${queryParam}))`
  // By-id arm: the join order is fixed as fetched chunks, then the entry by primary key, then the document by primary
  // key. All three subqueries carry `OFFSET 0` so the planner can neither flatten nor reorder them; left alone, on a
  // database with many Spaces it enters from the side estimated at one entry and reruns the chunk subquery per entry.
  // The rows equal the original arm: the inner joins become lateral primary-key subqueries, and a row that is missing
  // or blocked by row-level security is still dropped.
  const pinned = `(SELECT picked.* FROM chunks picked WHERE picked.id = ANY((SELECT cand.ids FROM cand)::text[]) OFFSET 0) c
           CROSS JOIN LATERAL (SELECT owner.* FROM entries owner WHERE owner.id = c.entry_id OFFSET 0) en
           CROSS JOIN LATERAL (SELECT parsed.* FROM documents parsed WHERE parsed.id = c.document_id OFFSET 0) d`
  const arms = `${arm({ gate: "AND (SELECT cand.ids FROM cand) IS NULL" })}
         UNION ALL${arm({ gate: "AND en.memory_scope IS NULL", from: pinned, match: hiddenQuery })}
         UNION ALL${arm({ gate: "AND (SELECT cand.ids FROM cand) IS NOT NULL AND en.memory_scope IS NOT NULL", match: hiddenQuery })}`
  const limitParam = params.push(parts.limit)
  // The last sort key adds the chunk id: indexed reads see only the current version, so (entry_id, seq) is already
  // unique, and the extra key makes the order total under any plan.
  return `WITH terms AS MATERIALIZED (
       SELECT term.value, term.ord, to_tsquery('simple', term.value) AS q
         FROM unnest(${termsParam}) WITH ORDINALITY AS term(value, ord)
     )${candidateCte}
     SELECT m.id AS chunk_id, m.entry_id, m.score,
            ${coverage} AS lexical_coverage,
            m.matched_terms
       FROM (${arms}
         OFFSET 0
       ) AS m
      ORDER BY cardinality(m.matched_terms) DESC, m.score DESC, m.entry_id, m.seq, m.id
      LIMIT $${String(limitParam)}`
}
/**
 * Recent candidates: chunks of the newest entries in scope, taken from the end of each entry because the newest content
 * of a message batch is at the end. Returns identities only and does not vote: they skip RRF, the caller adds them to
 * the rerank pool and the rerank score decides. Entries are selected before chunks, so a large tenant does not sort all
 * chunks.
 */
export async function recentBranch(engine: Engine, filter: CandidateFilter, limit: number): Promise<readonly CandidateRef[]> {
  const scope = compileCandidateFilter(filter)
  const params = [...scope.params, limit]
  const result = await engine.db.query<{ readonly chunk_id: string; readonly entry_id: string }>(
    `WITH latest AS (
       SELECT en.id, en.current_version_id, COALESCE(en.occurred_at, en.created_at) AS at
         FROM entries en
        WHERE ${scope.clauses.join(" AND ")}
        ORDER BY at DESC, en.id
        LIMIT $${params.length}
     )
     SELECT c.id AS chunk_id, c.entry_id
       FROM latest l JOIN chunks c ON c.entry_id = l.id AND c.version_id = l.current_version_id
      ORDER BY l.at DESC, l.id, c.seq DESC
      LIMIT $${params.length}`,
    params,
  )
  return result.rows.map((row) => ({ chunkId: row.chunk_id, entryId: row.entry_id, score: 0 }))
}

const RRF_K = 60

/**
 * Reciprocal rank fusion: deduplicates by chunk identity and sums reciprocal ranks.
 *
 * The key is `chunkId`, not `entryId`: different chunks of one entry are different evidence.
 */
export function rrfFuse(branches: readonly (readonly CandidateRef[])[]): CandidateRef[] {
  const scores = new Map<string, { ref: CandidateRef; score: number }>()
  for (const branch of branches) {
    branch.forEach((ref, rank) => {
      const existing = scores.get(ref.chunkId)
      const contribution = 1 / (RRF_K + rank + 1)
      if (existing === undefined) {
        scores.set(ref.chunkId, { ref, score: contribution })
      } else {
        existing.score += contribution
        existing.ref = mergeSourceQuotes(existing.ref, ref)
        // The first hit keeps the evidence identity, but a later one's semantic explanation must not be lost.
        if (existing.ref.projection === undefined && ref.projection !== undefined) {
          existing.ref = { ...existing.ref, projection: ref.projection }
        }
        // Keeps the FTS coverage verdict: one sufficient coverage can bypass the floor, and insufficient coverage still
        // needs a semantic score.
        if (existing.ref.ftsMatch !== true && ref.ftsMatch !== undefined) {
          existing.ref = { ...existing.ref, ftsMatch: ref.ftsMatch }
        }
        if (existing.ref.ftsStrong !== true && ref.ftsStrong === true) {
          existing.ref = { ...existing.ref, ftsStrong: true }
        }
      }
    })
  }
  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .map(({ ref, score }) => ({ ...ref, score }))
}


function mergeSourceQuotes(first: CandidateRef, next: CandidateRef): CandidateRef {
  const { sourceQuotes, ...identity } = first
  // A direct candidate supplies an independent route to this chunk. A stale
  // relation must not suppress a genuine FTS/dense hit; fact projection checks
  // remain independent. Pure relation routes retain their alternative quotes.
  if (sourceQuotes === undefined || next.sourceQuotes === undefined) return identity
  return { ...identity, sourceQuotes: [...new Set([...sourceQuotes, ...next.sourceQuotes])] }
}
