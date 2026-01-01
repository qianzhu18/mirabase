/**
 * The single rule for how a projection (fact, relation) is supported by and located in its source text.
 *
 * A projection is never an evidence unit: it only routes recall to the chunk of the current published version that
 * carries the verbatim quote. Candidate selection, chunk selection and the authoritative recheck all use the SQL
 * fragments here.
 *
 * 1. Support: the quote appears verbatim in the content of the current version (`documents.content`) or in the text of
 *    one of its chunks. Chunk text rewrites paragraph gaps to `\n\n` and long sentences are cut at chunk boundaries, so
 *    checking chunk text alone would reject valid quotes.
 * 2. Location: the chunk whose text contains the quote verbatim; otherwise the chunk whose `[char_start, char_end)`
 *    contains the quote's start offset in the content (UTF-8 bytes, the unit of `chunks.char_start/char_end`).
 *
 * Version (`current_version_id` and `published`), Space scope and live ACL are not checked here: callers apply the same
 * `compileCandidateFilter` clauses and the authoritative queries. This module only answers whether a chunk is the
 * source of a quote.
 */

/**
 * A `{ rawEventId, quote }` source is structurally usable: both are strings and the quote is not empty after trimming
 * whitespace.
 */
export function usableSourceSql(source: string, whitespaceParam: string): string {
  return `jsonb_typeof(${source}->'rawEventId') = 'string'
             AND NULLIF(${source}->>'rawEventId', '') IS NOT NULL
             AND jsonb_typeof(${source}->'quote') = 'string'
             AND btrim(${source}->>'quote', ${whitespaceParam}) <> ''`
}

/**
 * The source evidence of a historical claim itself. Reuses the source location and authorization checks and never
 * borrows the newer `sources` of facts.
 */
export function claimSourcesSql(claim: string): string {
  return `COALESCE((SELECT jsonb_agg(jsonb_build_object('rawEventId', o.entry_id, 'quote', o.quote) ORDER BY o.id)
    FROM claim_evidence ce JOIN observations o ON o.id = ce.observation_id AND o.tenant = ce.tenant
    WHERE ce.claim_id = ${claim}.id AND ce.tenant = ${claim}.tenant), '[]'::jsonb)`
}

/**
 * At least one source in `sources` (a jsonb array expression) is supported by a currently retrievable version.
 *
 * `scopeClauses` are the `compileCandidateFilter` clauses under the `en` alias: the scope filter applies before the
 * candidate LIMIT so unauthorized or stale sources take no slots.
 */
export function supportedSourceExistsSql(input: {
  readonly sources: string
  readonly scopeClauses: readonly string[]
  readonly whitespaceParam: string
}): string {
  return `EXISTS (
            SELECT 1
              FROM jsonb_array_elements(${input.sources}) scoped_source
              JOIN entries en ON en.id = scoped_source->>'rawEventId'
              JOIN versions v ON v.id = en.current_version_id AND v.entry_id = en.id AND v.status = 'published'
              JOIN documents d ON d.version_id = en.current_version_id
             WHERE ${usableSourceSql("scoped_source", input.whitespaceParam)}
               AND ${input.scopeClauses.join(" AND ")}
               AND EXISTS (
                 SELECT 1 FROM chunks c
                  WHERE c.document_id = d.id AND c.entry_id = en.id AND c.version_id = en.current_version_id
               )
               AND (
                 strpos(d.content, scoped_source->>'quote') > 0
                 OR EXISTS (
                   SELECT 1 FROM chunks c
                    WHERE c.document_id = d.id AND c.entry_id = en.id AND c.version_id = en.current_version_id
                      AND strpos(c.text, scoped_source->>'quote') > 0
                 )
               )
          )`
}

/**
 * Every source in `sources` (a jsonb array expression) that points to an entry has an entry that is alive, has a
 * published current version and is in scope.
 *
 * A fact may be synthesized from several entries, and its statement holds content from each. Chunk selection needs only
 * one supported source, which is right for routing (routing returns only that source's own text). The derived statement
 * is different: if source B moved to another Space, was deleted or became an invisible memory, a recall scoped to the
 * original Space could still return, through A, a statement containing B's content. The statement is therefore attached
 * only when all source entries are visible.
 *
 * A source with a quote must also still be supported by the current version (verbatim in the content or a chunk, the
 * same rule as chunk selection): if B published a new version without that sentence, B is visible but the statement no
 * longer reflects current content. A source without a quote is checked for visibility only.
 */
export function allSourceEntriesVisibleSql(input: {
  readonly sources: string
  readonly scopeClauses: readonly string[]
}): string {
  return `NOT EXISTS (
            SELECT 1
              FROM jsonb_array_elements(${input.sources}) every_source
             WHERE jsonb_typeof(every_source->'rawEventId') = 'string'
               AND NOT EXISTS (
                 SELECT 1
                   FROM entries en
                   JOIN versions v ON v.id = en.current_version_id AND v.entry_id = en.id AND v.status = 'published'
                  WHERE en.id = every_source->>'rawEventId'
                    AND ${input.scopeClauses.join(" AND ")}
                    AND (
                      jsonb_typeof(every_source->'quote') IS DISTINCT FROM 'string'
                      OR btrim(every_source->>'quote') = ''
                      OR EXISTS (
                        SELECT 1 FROM documents d
                         WHERE d.version_id = en.current_version_id
                           AND (
                             strpos(d.content, every_source->>'quote') > 0
                             OR EXISTS (
                               SELECT 1 FROM chunks c
                                WHERE c.document_id = d.id AND c.entry_id = en.id AND c.version_id = en.current_version_id
                                  AND strpos(c.text, every_source->>'quote') > 0
                             )
                           )
                      )
                    )
               )
          )`
}

/**
 * Start offset (UTF-8 bytes) of the quote in the current version's content. `sourceEntries` is a CTE with columns
 * `entry_id` and `source_quote`; the content is scanned once per (entry, quote), not once per chunk. Output columns:
 * `entry_id, source_quote, document_id, quote_byte`.
 */
export function sourcePositionsSql(sourceEntries: string): string {
  return `SELECT DISTINCT source.entry_id, source.source_quote, d.id AS document_id,
                  octet_length(left(d.content, strpos(d.content, source.source_quote) - 1)) AS quote_byte
             FROM ${sourceEntries} source
             JOIN entries en ON en.id = source.entry_id
             JOIN documents d ON d.version_id = en.current_version_id
            WHERE strpos(d.content, source.source_quote) > 0`
}

/** Join condition to a `sourcePositionsSql` row during chunk selection (by entry, quote and the chunk's document). */
export function sourcePositionJoinSql(position: string, source: string, document: string): string {
  return `${position}.entry_id = ${source}.entry_id
         AND ${position}.source_quote = ${source}.source_quote
         AND ${position}.document_id = ${document}.id`
}

/**
 * The chunk carries the quote: its text contains it verbatim, or the quote's start offset in the content falls in the
 * chunk's byte range.
 */
export function chunkCarriesQuoteSql(chunk: string, quote: string, quoteByte: string): string {
  return `(
             strpos(${chunk}.text, ${quote}) > 0
             OR (${chunk}.char_start <= ${quoteByte} AND ${quoteByte} < ${chunk}.char_end)
           )`
}

/**
 * For the authoritative recheck: when the chunk text lacks the verbatim quote, applies the same location rule against
 * the current content. `chunk` and `document` must be of the same version (`d.id = c.document_id AND d.version_id =
 * c.version_id`).
 */
export function quoteStartsInChunkSql(chunk: string, document: string, quote: string): string {
  const quoteByte = `octet_length(left(${document}.content, strpos(${document}.content, ${quote}) - 1))`
  return `strpos(${document}.content, ${quote}) > 0
          AND ${chunk}.char_start <= ${quoteByte}
          AND ${quoteByte} < ${chunk}.char_end`
}
