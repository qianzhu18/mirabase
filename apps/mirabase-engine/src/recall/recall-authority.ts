import { generatedSourcesSql, staleGeneratedSourcesSql, type GeneratedSource } from "../entries/generated-sources.js"
import { agentMemoryVisibilitySql, contextContentKindsSql } from "../entries/agent-memory-policy.js"
import type { Engine } from "../engine.js"
import { entrySpaceAccessPredicate, type SpaceAccessMode } from "../access/space-access.js"
import type { CandidateRef } from "./recall-candidates.js"
import type { CandidateFilter, ScopeFilter } from "./recall-scope.js"
import { compileCandidateFilter } from "./recall-scope.js"
import { accountMemoryScope, type AccountMemoryContext } from "./account-memory-scope.js"
import { ChunkEvidenceMetadataSchema, EvidenceUnitSchema, sourceQuoteMatches, type ChunkLocatorFacts, type EvidenceUnit } from "@mirabase/evidence"
import type { ChunkHit } from "./chunk-hit.js"
import type { FactProjectionMatch } from "../contract.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { isMirabaseAnswerSelfReference, MIRABASE_ANSWER_UI_MARKERS, MIRABASE_HOME_UI_MARKERS } from "../processing/source-quality.js"
import { CLASSIFICATION_KEY_PREFIX } from "../organization/classification.js"
import { allSourceEntriesVisibleSql, claimSourcesSql, quoteStartsInChunkSql } from "./source-quote-support.js"
import { readAdmissibleVersionsAt } from "../entries/as-of.js"
import { contextChunkSource, contextScopeSql, contextVersionSql, historicalContext, type ContextReadSelection } from "./context-scope.js"
import type { ContextSource } from "./context-pack.js"
import { chunkPreviewSql, type PreviewLimit } from "./preview-limits.js"
import { CONTEXT_NOTE_PREDICATE, contextNoteParentSql } from "./context-parent.js"

type AuthoritativeChunk = Omit<ChunkHit, "score" | "projection" | "ftsMatch" | "ftsStrong" | "belowFloor" | "recent" | "sourceQuotes">

/**
 * Authoritative identity of footprint rows: the tenant comes from the engine, the client and session from this
 * request's trusted scope (`bindTrustedFootprintRecall` in `tier-routes.ts` replaces the pair reported in the request
 * body with the trusted header values).
 */
export type FootprintAuthorityScope = {
  readonly clientId: string
  readonly sessionId: string
}

/**
 * Authority boundary of one recall. Durable and footprint rows each have an authoritative table, and both must be
 * verified.
 */
export type RecallAuthorityBoundary = {
  readonly previewLimits?: readonly PreviewLimit[]
  readonly context?: ContextReadSelection
  /** Reads OCR source markers only for answer filtering; ordinary retrieval does not scan document text. */
  readonly answerSourceQuality?: true
  /**
   * Tenant, liveness and tier policy for durable candidates (without the time window inferred at query time).
   *
   * Takes a neutral descriptor instead of compiled SQL: the candidate layer and the authority check share one scope,
   * and the candidate layer may be an external implementation (read-path port). SQL is compiled only where a query is
   * sent, so both renderings have one source. See `recall-scope.ts`.
   */
  readonly durableFilter: CandidateFilter
  /**
   * From server-side authentication. When set, the current Space access is checked in the same snapshot as the text
   * SQL.
   */
  readonly agentGrantId?: string
  readonly spacePrincipalId?: string
  /** Personal delegation cannot inherit viewer/editor ACL during asynchronous selection. */
  readonly spaceAccessMode?: SpaceAccessMode
  /** Only set by authenticated owner memory recall; independent of the Space knowledge scope. */
  readonly accountMemoryPrincipalId?: string
  readonly accountMemoryContext?: AccountMemoryContext
  /**
   * Undefined when the footprint tier was not requested or the identity triple is incomplete; all footprint candidates
   * are then excluded.
   */
  readonly footprintScope: FootprintAuthorityScope | undefined
  /**
   * `chunk_id -> entry_id` actually produced by this request's footprint branch.
   *
   * It only routes a candidate to the table that verifies it and is not an exemption list: passing these rows without
   * verification would keep results that a concurrent session clear or expiry should remove during the asynchronous
   * rerank. The candidate's self-reported `tier` and `chunk_id` prefix are not used because they are untrusted input
   * when the candidate layer is external.
   */
  readonly footprintCandidates: ReadonlyMap<string, string>
}

/**
 * The candidate layer only finds ids and ranks them. Every step before the response leaves, including handing text to
 * an external reranker, must verify and rehydrate from PostgreSQL. The boundary holds whatever implements the candidate
 * layer.
 *
 * Call sites are in `recall-selection.ts`: authorization runs before rerank (no unverified text leaves) and again after
 * truncation (rerank is an asynchronous window of hundreds of milliseconds in which an ACL revocation, a tombstone or a
 * version change can happen).
 */
export async function rehydrateAuthorizedRecallCandidates(
  engine: Engine,
  candidates: readonly CandidateRef[],
  boundary: RecallAuthorityBoundary,
): Promise<ChunkHit[]> {
  const durableChunkIds: string[] = []
  const footprintEntryIds: string[] = []
  for (const candidate of candidates) {
    const footprintEntryId = boundary.footprintCandidates.get(candidate.chunkId)
    if (footprintEntryId === undefined) durableChunkIds.push(candidate.chunkId)
    else footprintEntryIds.push(footprintEntryId)
  }

  // The two verifications run in parallel: they query different tables and have no ordering dependency. Neither is
  // caught: when the authoritative database is unavailable the request fails and must never fall back to unverified
  // candidates.
  const accountScope = boundary.accountMemoryPrincipalId === undefined ? undefined
    : accountMemoryScope(engine.tenant, boundary.accountMemoryPrincipalId, boundary.accountMemoryContext, undefined, boundary.durableFilter)
  const [durable, footprint, account] = await Promise.all([
    queryDurableChunks(engine, boundary.durableFilter, durableChunkIds, boundary.spacePrincipalId, boundary.spaceAccessMode,
      undefined, boundary.answerSourceQuality, boundary.context, boundary.agentGrantId, boundary.previewLimits),
    queryFootprintChunks(engine, boundary, footprintEntryIds),
    accountScope === undefined ? Promise.resolve([])
      : queryDurableChunks(engine, boundary.durableFilter, durableChunkIds, undefined, undefined, accountScope,
        boundary.answerSourceQuality),
  ])
  const byChunkId = new Map<string, AuthoritativeChunk>()
  const moment = boundary.context?.strictAsOf
  if (moment === undefined) {
    for (const row of [...durable, ...footprint, ...account]) byChunkId.set(row.chunk_id, row)
  } else {
    // A read at a moment: only durable chunks of the version each entry had then. Footprints and account memory have
    // no history to read at a moment and are left out.
    const admissible = await readAdmissibleVersionsAt(engine.db, engine.tenant, durable.map((row) => row.entry_id), moment)
    for (const row of durable) {
      if (admissible.get(row.entry_id) === row.version_id) byChunkId.set(row.chunk_id, row)
    }
  }
  // A fact's `source_quote` and a relation's `sourceQuotes` follow the same rule: a chunk that contains the quote
  // verbatim passes; otherwise the quote is located in the current text and must start inside this chunk.
  const locatedQuotes = await quotesLocatedInChunks(engine, candidates.flatMap((candidate) => {
    const authoritative = byChunkId.get(candidate.chunkId)
    if (authoritative === undefined) return []
    const quotes = [candidate.projection?.source_quote, ...(candidate.sourceQuotes ?? [])]
    return quotes.flatMap((quote) =>
      typeof quote !== "string" || sourceQuoteMatches(authoritative.text, quote)
        ? []
        : [{ chunkId: candidate.chunkId, quote }])
  }))
  const supported = (chunkId: string, text: string, quote: unknown): boolean =>
    sourceQuoteMatches(text, quote) || (typeof quote === "string" && locatedQuotes.has(quoteKey(chunkId, quote)))
  // A fact's derived statement is synthesized from several entries, and another source may be deleted, moved out of
  // scope or never visible. The route still returns this chunk's own raw text; the statement is attached only when
  // every source entry is visible within the same boundary.
  const projections = candidates.flatMap((candidate) =>
    byChunkId.has(candidate.chunkId) && candidate.projection?.kind === "fact" ? [candidate.projection] : [])
  const [durableFacts, accountFacts] = await Promise.all([
    factsWithEverySourceAuthorized(engine, boundary, projections),
    boundary.accountMemoryPrincipalId === undefined ? Promise.resolve(new Set<string>())
      : factsWithEverySourceAuthorized(engine, boundary, projections,
        accountMemoryScope(engine.tenant, boundary.accountMemoryPrincipalId, boundary.accountMemoryContext, "f.id", boundary.durableFilter)),
  ])
  const currentFacts = new Set([...durableFacts, ...accountFacts])
  // Quotes and fact support required additional awaits after the first raw
  // capture read. Recheck the private policy once more at the final boundary;
  // a revoked account hit cannot fall back to serving its raw capture.
  const accountChunkIds = [...byChunkId.values()]
    .filter((hit) => hit.source_type === "account_memory")
    .map((hit) => hit.chunk_id)
  const liveAccountChunks = new Set<string>()
  if (accountScope !== undefined && accountChunkIds.length > 0) {
    const params = [...accountScope.params]
    const ids = `$${params.push(accountChunkIds)}::text[]`
    const current = await engine.db.query<{ readonly id: string }>(
      `SELECT c.id FROM chunks c
       JOIN entries en ON en.id = c.entry_id
       JOIN versions v ON v.id = c.version_id AND v.entry_id = en.id
       WHERE c.id = ANY(${ids}) AND c.version_id = en.current_version_id AND v.status = 'published' AND v.index_state = 'indexed'
         AND ${accountScope.clauses.join(" AND ")}`,
      params,
    )
    for (const row of current.rows) liveAccountChunks.add(row.id)
  }

  return candidates.flatMap((candidate) => {
    const authoritative = byChunkId.get(candidate.chunkId)
    if (authoritative === undefined) return []
    if (authoritative.source_type === "account_memory"
      && (!liveAccountChunks.has(candidate.chunkId)
        || (candidate.projection !== undefined && !currentFacts.has(candidate.projection.claim_id ?? candidate.projection.fact_id)))) return []
    const sourceQuotes = candidate.sourceQuotes?.filter((quote) =>
      supported(candidate.chunkId, authoritative.text, quote))
    if (sourceQuotes !== undefined && sourceQuotes.length === 0) return []
    // Recheck after candidate selection and again after the async rerank window.
    if (candidate.projection !== undefined
      && !supported(candidate.chunkId, authoritative.text, candidate.projection.source_quote)) return []
    // Scores, projections and FTS match flags come from the candidate layer (RRF, rerank, fact matching, lexical
    // matching); text and identity always come from the authoritative row, so text carried by a stale candidate stops
    // here.
    const projection = candidate.projection?.kind === "fact" && !currentFacts.has(candidate.projection.claim_id ?? candidate.projection.fact_id)
      ? undefined
      : candidate.projection
    return [{
      ...authoritative,
      score: candidate.score,
      ...(projection === undefined ? {} : { projection }),
      ...(candidate.ftsMatch === true ? { ftsMatch: true } : {}),
      ...(candidate.ftsStrong === true ? { ftsStrong: true } : {}),
      ...(sourceQuotes === undefined ? {} : { sourceQuotes }),
    }]
  })
}

/**
 * Returns the facts whose every source entry is still visible within this boundary (see `allSourceEntriesVisibleSql`).
 */
async function factsWithEverySourceAuthorized(
  engine: Engine,
  boundary: RecallAuthorityBoundary,
  projections: readonly FactProjectionMatch[],
  authorityScope?: ScopeFilter,
): Promise<ReadonlySet<string>> {
  const unique = [...new Set(projections.filter((projection) => projection.claim_id === undefined).map((projection) => projection.fact_id))]
  const claims = projections.filter((projection) => projection.claim_id !== undefined)
  if (unique.length === 0 && claims.length === 0) return new Set()
  if (authorityScope !== undefined) {
    // Account facts include their private immutable capture plus optional
    // original knowledge entries. The account scope checks all original sources
    // with the domain's live ownership predicate; they need not themselves be
    // account_memory captures or belong to the current Space search selection.
    const params = [...authorityScope.params]
    const ids = `$${params.push(unique)}::text[]`
    const claimsParam = `$${params.push(JSON.stringify(claims.map((projection) => ({ id: projection.claim_id, fact_id: projection.fact_id, statement: projection.statement }))))}::jsonb`
    const result = await engine.db.query<{ readonly id: string }>(
      `SELECT authorized.id FROM facts f
       JOIN LATERAL (
         SELECT f.id WHERE f.id = ANY(${ids})
         UNION ALL
         SELECT c.id FROM claims c
         JOIN jsonb_to_recordset(${claimsParam}) requested(id text, fact_id text, statement text)
           ON requested.id = c.id AND requested.fact_id = c.source_fact_id AND requested.statement = c.statement
         WHERE c.source_fact_id = f.id AND c.tenant = f.tenant
       ) authorized ON true
       JOIN account_memory_items account_item ON account_item.fact_id = f.id AND account_item.tenant = f.tenant
       JOIN entries en ON en.id = account_item.entry_id AND en.tenant = account_item.tenant
       WHERE f.status <> 'deleted'
         AND ${authorityScope.clauses.join(" AND ")}`,
      params,
    )
    return new Set(result.rows.map((row) => row.id))
  }
  const scope = compileCandidateFilter(boundary.durableFilter)
  const params = [...scope.params]
  const clauses = boundary.spacePrincipalId === undefined
    ? scope.clauses
    : [
        ...scope.clauses,
        entrySpaceAccessPredicate("en", `$${params.push(boundary.spacePrincipalId)}`, boundary.spaceAccessMode ?? "acl"),
      ]
  clauses.push(agentMemoryVisibilitySql("en", params, boundary.spacePrincipalId, boundary.agentGrantId), contextContentKindsSql("en"))
  const idsParam = `$${params.push(unique)}::text[]`
  const claimsParam = `$${params.push(JSON.stringify(claims.map((projection) => ({ id: projection.claim_id, fact_id: projection.fact_id, statement: projection.statement }))))}::jsonb`
  const result = await engine.db.query<{ readonly id: string }>(
    `WITH authorized_sources AS (
       SELECT f.id, f.sources FROM facts f
         WHERE f.id = ANY(${idsParam}) AND f.tenant = $1 AND f.status <> 'deleted'
       UNION ALL
       SELECT c.id, ${claimSourcesSql("c")} AS sources
         FROM claims c JOIN facts fact ON fact.id = c.source_fact_id AND fact.tenant = c.tenant
         JOIN jsonb_to_recordset(${claimsParam}) requested(id text, fact_id text, statement text)
           ON requested.id = c.id AND requested.fact_id = c.source_fact_id AND requested.statement = c.statement
         WHERE c.tenant = $1 AND fact.status <> 'deleted'
     ) SELECT f.id FROM authorized_sources f
      WHERE ${allSourceEntriesVisibleSql({
          sources: "CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END",
          scopeClauses: clauses,
        })}`,
    params,
  )
  return new Set(result.rows.map((row) => row.id))
}

function quoteKey(chunkId: string, quote: string): string {
  return JSON.stringify([chunkId, quote])
}

/**
 * Returns the quotes that are not verbatim in the chunk text but are in the current document text and start inside the
 * chunk's byte range (a sentence cut at a chunk boundary, rewritten paragraph breaks). Same criterion as chunk
 * selection in the fact and relation branches (`source-quote-support.ts`), evaluated again here against the
 * authoritative row.
 */
async function quotesLocatedInChunks(
  engine: Engine,
  pairs: readonly { readonly chunkId: string; readonly quote: string }[],
): Promise<ReadonlySet<string>> {
  const valid = pairs.filter((pair) => pair.quote.trim().length > 0)
  if (valid.length === 0) return new Set()
  const result = await engine.db.query<{ readonly chunk_id: string; readonly quote: string }>(
    `SELECT pair.chunk_id, pair.quote
       FROM unnest($1::text[], $2::text[]) AS pair(chunk_id, quote)
       JOIN chunks c ON c.id = pair.chunk_id
       JOIN documents d ON d.id = c.document_id AND d.version_id = c.version_id
      WHERE ${quoteStartsInChunkSql("c", "d", "pair.quote")}`,
    [valid.map((pair) => pair.chunkId), valid.map((pair) => pair.quote)],
  )
  return new Set(result.rows.map((row) => quoteKey(row.chunk_id, row.quote)))
}

async function queryDurableChunks(
  engine: Engine,
  durableFilter: CandidateFilter,
  chunkIds: readonly string[],
  spacePrincipalId: string | undefined,
  spaceMode: SpaceAccessMode = "acl",
  authorityScope?: ScopeFilter,
  answerSourceQuality?: true,
  contextSelection?: ContextReadSelection,
  agentGrantId?: string,
  previewLimits?: readonly PreviewLimit[],
): Promise<readonly AuthoritativeChunk[]> {
  if (chunkIds.length === 0) return []
  const durableScope = authorityScope ?? compileCandidateFilter(durableFilter, historicalContext(contextSelection))
  const params = [...durableScope.params, chunkIds]
  const chunkIdsParam = `$${params.length}::text[]`
  const liveSpaceAccess = spacePrincipalId === undefined
    ? ""
    : `AND ${entrySpaceAccessPredicate("en", `$${params.push(spacePrincipalId)}`, spaceMode)}`
  const privateMemory = agentMemoryVisibilitySql("en", params, spacePrincipalId, agentGrantId)
  const contentKinds = contextContentKindsSql("en", contextSelection?.includeKinds)
  const contextPredicate = contextSelection === undefined ? "TRUE" : contextScopeSql(contextSelection, params)
  const noteParent = contextSelection === undefined ? "NULL::text" : contextNoteParentSql(params, {
    durableFilter, ...(spacePrincipalId === undefined ? {} : { spacePrincipalId }), spaceAccessMode: spaceMode,
    ...(agentGrantId === undefined ? {} : { agentGrantId }), context: contextSelection,
  })
  const versionPredicate = contextSelection === undefined ? "c.version_id = en.current_version_id" : contextVersionSql(contextSelection, params)
  const chunkSource = contextSelection === undefined ? "chunks" : contextChunkSource(chunkIds, chunkIdsParam, params, contextSelection.documentRefs)
  const preview = chunkPreviewSql(params, previewLimits)
  // Text and metadata are sent once per document; the window is computed after all access predicates of the same SQL.
  const contextColumns = contextSelection?.includeSource !== true ? "" : `
    note_parent.id AS context_note_of,
    CASE WHEN en.current_version_id = v.id THEN en.summary END AS context_summary,
    ${generatedSourcesSql("v.id", params, {
      ...(contextSelection.folderIds === undefined ? {} : { sourcePredicate: contextScopeSql({ folderIds: contextSelection.folderIds }, params, "source_entry") }),
      ...(spacePrincipalId === undefined ? {} : { principalId: spacePrincipalId }),
      ...(agentGrantId === undefined ? {} : { grantId: agentGrantId }),
      ...(durableFilter.libraries === undefined ? {} : { spaceIds: durableFilter.libraries.ids }), mode: spaceMode,
    })} AS context_sources,
    ${staleGeneratedSourcesSql("v.id")} AS context_stale_sources,
    en.memory_kind AS context_memory_kind, en.memory_scope AS context_memory_scope,
    en.memory_pinned AS context_memory_pinned,
    (en.memory_scope = 'project' AND en.memory_kind = 'decision' AND en.created_at >= now() - interval '7 days') AS context_recent_decision,
    d.id AS context_document_id,
    CASE WHEN row_number() OVER (PARTITION BY d.id ORDER BY c.id) = 1 THEN d.content END AS context_content,
    CASE WHEN row_number() OVER (PARTITION BY d.id ORDER BY c.id) = 1 THEN d.meta END AS context_meta,
    en.current_version_id AS context_current_version_id, en.superseded_by AS context_superseded_by,
    en.canonical_url AS context_canonical_url,
    ARRAY(SELECT ef.folder_id FROM entry_folders ef JOIN folders f ON f.id = ef.folder_id
      WHERE ef.tenant = en.tenant AND ef.entry_id = en.id AND f.tenant = en.tenant
        AND f.collection_id = en.collection_id AND f.deleted = FALSE) AS context_folder_ids,
    CASE WHEN v.actor_kind = 'agent' THEN v.actor_ref END AS context_grant_id,`
  const tagsCurrent = attributionTagsCurrentSql({
    ...attributionTagsCurrentParams(params),
    tags: "et",
    entry: "en",
    version: "v",
    document: "d",
  })
  const answerMarkers = answerSourceQuality === true
    ? `$${params.push(MIRABASE_ANSWER_UI_MARKERS.map((marker) => marker.toLowerCase()))}::text[]`
    : undefined
  const homeMarkers = answerSourceQuality === true
    ? `$${params.push(MIRABASE_HOME_UI_MARKERS.map((marker) => marker.toLowerCase()))}::text[]`
    : undefined
  // Legacy data scans the whole OCR text so that a UI word is not split at a chunk boundary. Native note sections use
  // UTF-16 ranges while PostgreSQL `substring` counts code points, so only this type returns the text, and the range is
  // located in JS below.
  const qualityColumns = answerMarkers === undefined ? "" : `
    d.meta -> 'native_note_sections' AS native_note_sections,
    CASE WHEN jsonb_typeof(d.meta -> 'native_note_sections') = 'array' THEN d.content END AS native_note_content,
    CASE WHEN en.source_type = 'image' OR d.meta ->> 'modality' = 'image'
      OR c.evidence_meta ->> 'unit_kind' = 'image'
      OR c.evidence_meta -> 'locators' @> '[{"type":"image-region"}]'::jsonb
    THEN COALESCE(d.meta -> 'self_reference' = 'true'::jsonb, false)
      OR (SELECT count(*) FILTER (WHERE marker.is_answer) >= 1 AND count(*) >= 2
        FROM (
          SELECT value, true AS is_answer FROM unnest(${answerMarkers}) AS answer_marker(value)
          UNION ALL
          SELECT value, false AS is_answer FROM unnest(${homeMarkers}) AS home_marker(value)
        ) marker
        WHERE strpos(lower(d.content), marker.value) > 0)
    ELSE false END AS self_reference,`
  const current = await engine.db.query<AuthoritativeRow>(
    `SELECT c.id AS chunk_id, c.entry_id, c.version_id, c.seq, c.text,
            ${contextColumns}
            ${qualityColumns}
            d.title, en.source_type, en.source_id, en.collection_id AS space_id, en.tier,
            CASE WHEN tags.current THEN et.content_role END AS content_role,
            CASE WHEN tags.current THEN et.user_relation END AS user_relation,
            CASE WHEN tags.current THEN et.relation_reason END AS relation_reason,
            c.page, c.start_ms, c.end_ms, c.char_start, c.char_end, c.evidence_meta,
            to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS captured_at,
            to_char(en.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS entry_created_at,
            to_char(en.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS event_time,
            -- The modality decides whether the page number becomes a pdf-region (see ChunkLocatorFacts). Reading meta
            -- means de-TOASTing it once per hit, so **do not put large values in documents.meta**:
            -- a structure the size of per-line OCR boxes would be decompressed again for every hit.
            -- Per-line boxes do live there, so the write path caps the number of entries
            -- (MAX_POSITIONAL_META_ENTRIES), which bounds the worst case.
            CASE WHEN c.evidence_meta IS NULL THEN d.meta ->> 'modality' END AS modality,
            CASE WHEN c.evidence_meta IS NULL THEN d.meta -> 'dom_anchor' ->> 'snapshot_hash' END AS dom_snapshot_hash,
            dom.selector AS dom_selector,
            dom.text_bytes AS dom_text_bytes,
            ocr.x AS ocr_x, ocr.y AS ocr_y, ocr.right_edge AS ocr_right, ocr.bottom_edge AS ocr_bottom,
            ocr.rotation_min AS ocr_rotation_min, ocr.rotation_max AS ocr_rotation_max
       FROM ${chunkSource} c
       JOIN entries en ON en.id = c.entry_id
       JOIN versions v ON v.id = c.version_id AND v.entry_id = c.entry_id
       JOIN documents d ON d.id = c.document_id AND d.version_id = c.version_id
       LEFT JOIN LATERAL (SELECT ${noteParent} AS id) note_parent ON true
       LEFT JOIN event_tags et
         ON et.tenant = en.tenant AND et.entry_id = en.id AND et.analysis_version >= 2
       -- Tags are valid only for the text they were judged on: see attributionTagsCurrentSql.
       LEFT JOIN LATERAL (${tagsCurrent}) tags ON true
       -- Web paragraph anchor: the whole paragraph table is in documents.meta (structured side data); only
       -- the paragraph covering the start of this chunk is returned. Both sides are UTF-8 byte offsets into documents.content,
       -- so they compare directly. The whole table is not returned because the same meta would be
       -- copied once per hit.
       LEFT JOIN LATERAL (
         SELECT block ->> 'selector' AS selector,
                (block ->> 'text_bytes')::int AS text_bytes
           FROM jsonb_array_elements(COALESCE(d.meta -> 'dom_anchor' -> 'blocks', '[]'::jsonb)) AS block
          WHERE c.evidence_meta IS NULL AND c.char_start IS NOT NULL
            AND (block ->> 'start')::int <= c.char_start
            AND (block ->> 'end')::int > c.char_start
          ORDER BY (block ->> 'start')::int DESC
          LIMIT 1
       ) dom ON true
       -- OCR region: the boxes of the recognised lines that **overlap the text range of this chunk** are merged into
       -- one bounding rectangle. Like dom_anchor, only the aggregate is returned, not the whole line table per hit.
       -- A chunk that spans pages takes only the lines of its starting page (c.page): merging boxes of two pages gives a rectangle
       -- across both pages that points at nothing.
       LEFT JOIN LATERAL (
         SELECT min((line -> 'box' ->> 'x')::float8) AS x,
                min((line -> 'box' ->> 'y')::float8) AS y,
                max((line -> 'box' ->> 'x')::float8 + (line -> 'box' ->> 'width')::float8) AS right_edge,
                max((line -> 'box' ->> 'y')::float8 + (line -> 'box' ->> 'height')::float8) AS bottom_edge,
                min((line ->> 'rotation_degrees')::int) AS rotation_min,
                max((line ->> 'rotation_degrees')::int) AS rotation_max
           FROM jsonb_array_elements(COALESCE(d.meta -> 'ocr_regions' -> 'lines', '[]'::jsonb)) AS line
          WHERE c.evidence_meta IS NULL AND c.char_start IS NOT NULL AND c.char_end IS NOT NULL
            AND (line ->> 'start')::int < c.char_end
            AND (line ->> 'end')::int > c.char_start
            AND (c.page IS NULL OR (line ->> 'page')::int = c.page)
       ) ocr ON true
      WHERE c.id = ANY(${chunkIdsParam})
        AND ${durableScope.clauses.join(" AND ")}
        ${liveSpaceAccess}
        AND ${privateMemory} AND ${contentKinds}
        AND ${contextPredicate}
        ${contextSelection === undefined ? "" : `AND (NOT COALESCE(${CONTEXT_NOTE_PREDICATE}, FALSE) OR note_parent.id IS NOT NULL)`}
        AND ${versionPredicate}
        ${preview}
        AND v.status = 'published' AND v.index_state = 'indexed'`,
    params,
  )
  const sources = new Map<string, ContextSource>()
  for (const row of current.rows) {
    if (row.context_document_id !== undefined && row.context_content != null) sources.set(row.context_document_id, {
      content: row.context_content, meta: row.context_meta,
      currentVersionId: row.context_current_version_id ?? null, supersededBy: row.context_superseded_by ?? null,
      canonicalUrl: row.context_canonical_url ?? null, folderIds: row.context_folder_ids ?? [], grantId: row.context_grant_id ?? null,
      sources: row.context_sources ?? [], staleSources: row.context_stale_sources ?? false,
      memoryKind: row.context_memory_kind ?? null, memoryScope: row.context_memory_scope ?? null,
      memoryPinned: row.context_memory_pinned ?? false, recentDecision: row.context_recent_decision ?? false,
      ...(row.context_note_of == null ? {} : { noteOf: { entry_id: row.context_note_of } }),
      ...(row.context_summary == null ? {} : { summary: row.context_summary }),
    })
  }
  // The attribution reason comes from the whole text and may quote text outside the preview; it is dropped before
  // rerank and answer, while the enumerated tags are kept.
  return current.rows.map((row) => toAuthoritativeChunk(
    previewLimits === undefined ? row : { ...row, relation_reason: null },
    row.context_document_id === undefined ? undefined : sources.get(row.context_document_id),
  ))
}

/**
 * Fixed prefix of the classification text fingerprint: `classificationFingerprint` in `ingest/stage-classify.ts` is
 * `hashParts(["auto-classify-v1", CLASSIFICATION_KEY_PREFIX, text])`, and `hashParts` frames each part as
 * `byteLength:value;`. The text frame is appended in SQL. If the two algorithms diverge, tags are only judged stale
 * here, which errs toward "not the user's own", never toward "is".
 */
const CLASSIFICATION_FINGERPRINT_FRAME = ["auto-classify-v1", CLASSIFICATION_KEY_PREFIX]
  .map((part) => `${Buffer.byteLength(part, "utf8")}:${part};`)
  .join("")

/**
 * Whether this row's attribution tags were judged on the current text (`tags.current`).
 *
 * `event_tags` has one row per entry and no version. After V1 is judged as the user's own writing and V2 replaces the
 * text with external material, V2 would be handed to the model as the user's own until reclassification runs, which may
 * never happen. Two marks left by the classifier are therefore checked:
 *
 * 1. The classified marker (`meta`, with the prompt version) equals the current version: this version was judged.
 * 2. Otherwise the text fingerprint equals the current text's fingerprint: the version changed but the text did not
 *    (the classifier then records only the fingerprint, the unchanged branch of `runClassify`).
 * 3. With neither mark (tags from imports, Space copies, or before a prompt generation change): the tags count only
 *    when written after the current version was created.
 *
 * Otherwise the tags are treated as absent: the missing field means unknown and must not count as the user's own fact.
 * CASE fixes the evaluation order, so only rows whose marker does not match and that have a fingerprint hash the text.
 */
export function attributionTagsCurrentSql(input: {
  readonly markerPrefixParam: string
  readonly fingerprintFrameParam: string
  /** Aliases of `event_tags` / `entries` / current `versions` / current `documents` in the outer query. */
  readonly tags: string
  readonly entry: string
  readonly version: string
  readonly document: string
}): string {
  const { tags, entry, version, document } = input
  const bodyFingerprint = `encode(sha256(convert_to(
             ${input.fingerprintFrameParam} || octet_length(COALESCE(${document}.content, '')) || ':' || COALESCE(${document}.content, '') || ';',
             'UTF8')), 'hex')`
  return `SELECT CASE
             WHEN ${tags}.entry_id IS NULL THEN FALSE
             WHEN marker.value = ${entry}.current_version_id THEN TRUE
             WHEN marker.key IS NULL AND fingerprint.key IS NULL THEN ${tags}.updated_at >= ${version}.created_at
             WHEN fingerprint.value IS NULL THEN FALSE
             ELSE fingerprint.value = ${bodyFingerprint}
           END AS current
      FROM (SELECT 1) AS one
      LEFT JOIN meta marker ON marker.key = ${input.markerPrefixParam} || ${entry}.id
      LEFT JOIN meta fingerprint ON fingerprint.key = ${input.markerPrefixParam} || 'fp:' || ${entry}.id`
}

/** Pushes the two parameters `attributionTagsCurrentSql` needs onto the caller's parameter list. */
export function attributionTagsCurrentParams(params: unknown[]): {
  readonly markerPrefixParam: string
  readonly fingerprintFrameParam: string
} {
  return {
    markerPrefixParam: `$${params.push(CLASSIFICATION_KEY_PREFIX)}`,
    fingerprintFrameParam: `$${params.push(CLASSIFICATION_FINGERPRINT_FRAME)}`,
  }
}

/**
 * A row as returned by the query: locator columns are flat and are grouped here before they enter `ChunkHit.locator`.
 */
type AuthoritativeRow = Omit<AuthoritativeChunk, "locator" | "evidence" | "event_time" | "captured_at"> & {
  readonly context_note_of?: string | null
  readonly context_summary?: string | null
  readonly context_sources?: GeneratedSource[]
  readonly context_stale_sources?: boolean
  readonly context_memory_kind?: "preference" | "decision" | "progress" | null
  readonly context_memory_scope?: string | null
  readonly context_memory_pinned?: boolean
  readonly context_recent_decision?: boolean
  readonly context_document_id?: string
  readonly context_content?: string | null
  readonly context_meta?: unknown
  readonly context_current_version_id?: string | null
  readonly context_superseded_by?: string | null
  readonly context_canonical_url?: string | null
  readonly context_folder_ids?: string[]
  readonly context_grant_id?: string | null
  readonly native_note_sections?: unknown
  readonly native_note_content?: string | null
  readonly self_reference?: boolean | null
  readonly evidence_meta: unknown | null
  readonly captured_at: string
  readonly entry_created_at: string
  readonly event_time: string | null
  readonly page: number | null
  readonly start_ms: number | null
  readonly end_ms: number | null
  readonly char_start: number | null
  readonly char_end: number | null
  readonly modality: string | null
  readonly dom_snapshot_hash: string | null
  readonly dom_selector: string | null
  readonly dom_text_bytes: number | null
  readonly ocr_x: number | null
  readonly ocr_y: number | null
  readonly ocr_right: number | null
  readonly ocr_bottom: number | null
  readonly ocr_rotation_min: number | null
  readonly ocr_rotation_max: number | null
}

/**
 * Bounding rectangle to region facts.
 *
 * No region is given when the lines covered by the chunk have mixed directions: a rectangle over horizontal and
 * vertical lines is wrong under either direction. No image-region is better than a skewed one.
 */
function regionOf(row: AuthoritativeRow): ChunkLocatorFacts["region"] {
  const { ocr_x: x, ocr_y: y, ocr_right: right, ocr_bottom: bottom } = row
  if (x === null || y === null || right === null || bottom === null) return null
  if (row.ocr_rotation_min === null || row.ocr_rotation_min !== row.ocr_rotation_max) return null
  return { box: { x, y, width: right - x, height: bottom - y }, orientationDegrees: row.ocr_rotation_min }
}

function locatorFactsOf(row: AuthoritativeRow): ChunkLocatorFacts {
  const dom =
    row.dom_snapshot_hash === null || row.dom_selector === null || row.dom_text_bytes === null
      ? null
      : {
          snapshotHash: row.dom_snapshot_hash,
          selector: row.dom_selector,
          textBytes: row.dom_text_bytes,
        }
  return {
    page: row.page,
    startMs: row.start_ms,
    endMs: row.end_ms,
    charStart: row.char_start,
    charEnd: row.char_end,
    modality: row.modality,
    dom,
    region: regionOf(row),
  }
}

function toAuthoritativeChunk(row: AuthoritativeRow, context?: ContextSource): AuthoritativeChunk {
  const evidence = evidenceUnitOf(row)
  const sourceQuality = nativeNoteSourceQuality(row)
  return {
    ...(context === undefined ? {} : { context }),
    chunk_id: row.chunk_id,
    entry_id: row.entry_id,
    version_id: row.version_id,
    seq: row.seq,
    text: row.text,
    title: row.title,
    source_type: row.source_type,
    source_id: row.source_id,
    // The backing Space is an implementation detail, not a public account-memory scope.
    space_id: row.source_type === "account_memory" ? null : row.space_id,
    tier: row.tier,
    content_role: row.content_role,
    user_relation: row.user_relation,
    relation_reason: row.relation_reason,
    captured_at: row.entry_created_at,
    ...(row.event_time === null ? {} : { event_time: new Date(row.event_time).toISOString() }),
    locator: locatorFactsOf(row),
    ...(evidence === undefined ? {} : { evidence }),
    ...(sourceQuality ?? (row.self_reference === true ? { selfReference: true } : {})),
  }
}

/**
 * A native note excludes only the flagged image sections, so one screenshot cannot taint the remarks or other images.
 */
function nativeNoteSourceQuality(row: AuthoritativeRow): Pick<ChunkHit, "imageContent" | "selfReference"> | undefined {
  const content = row.native_note_content
  if (content == null || !Array.isArray(row.native_note_sections) || row.char_start === null || row.char_end === null) return undefined
  for (const raw of row.native_note_sections) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue
    const section = raw as Record<string, unknown>
    const start = section["start"]
    const end = section["end"]
    if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 0 || end <= start || end > content.length) continue
    if (row.char_start < Buffer.byteLength(content.slice(0, start), "utf8")
      || row.char_end > Buffer.byteLength(content.slice(0, end), "utf8")) continue
    const imageContent = typeof section["asset_id"] === "string"
    return { imageContent, selfReference: imageContent && (section["self_reference"] === true
      || isMirabaseAnswerSelfReference(content.slice(start, end))) }
  }
  return undefined
}

function evidenceUnitOf(row: AuthoritativeRow): EvidenceUnit | undefined {
  if (row.evidence_meta === null) return undefined
  const meta = ChunkEvidenceMetadataSchema.parse(row.evidence_meta)
  if (meta.content_hash !== hashBytes(row.text)) throw new Error("evidence content hash mismatch")
  // Identity, Space and text are never taken from the attached JSON; they come only from the authoritative columns of
  // the same authorized SQL.
  return EvidenceUnitSchema.parse({
    id: row.chunk_id,
    space_id: row.space_id,
    entry_id: row.entry_id,
    version_id: row.version_id,
    content_text: row.text,
    captured_at: row.captured_at,
    event_time: row.event_time,
    context_prefix: row.title,
    unit_kind: meta.unit_kind,
    content_hash: meta.content_hash,
    locators: meta.locators,
    speaker_or_author: meta.speaker_or_author,
    parent_id: meta.parent_id,
    prev_id: meta.prev_id,
    next_id: meta.next_id,
  })
}

type FootprintAuthorityRow = {
  readonly entry_id: string
  readonly version_id: string
  readonly source_type: string
  readonly text: string
}

/**
 * Verifies the current state of footprint rows: tenant, client, session and not expired, all four required.
 *
 * Expiry uses the database's `now()`, not the process clock. The rehydrated `chunk_id` is the one this request's branch
 * produced; the `footprint:` prefix is not rebuilt here, because a convention written twice eventually diverges.
 */
async function queryFootprintChunks(
  engine: Engine,
  boundary: RecallAuthorityBoundary,
  entryIds: readonly string[],
): Promise<readonly AuthoritativeChunk[]> {
  const scope = boundary.footprintScope
  if (entryIds.length === 0 || scope === undefined) return []
  const chunkIdByEntryId = new Map(
    [...boundary.footprintCandidates].map(([chunkId, entryId]) => [entryId, chunkId]),
  )
  const current = await engine.db.query<FootprintAuthorityRow>(
    `SELECT entry_id, version_id, source_type, text
       FROM footprints
      WHERE tenant = $1 AND client_id = $2 AND session_id = $3
        AND expires_at > now()
        AND entry_id = ANY($4::text[])`,
    [engine.tenant, scope.clientId, scope.sessionId, entryIds],
  )
  return current.rows.flatMap((row) => {
    const chunkId = chunkIdByEntryId.get(row.entry_id)
    if (chunkId === undefined) return []
    return [{
      chunk_id: chunkId,
      entry_id: row.entry_id,
      version_id: row.version_id,
      seq: 0,
      text: row.text,
      title: null,
      source_type: row.source_type,
      source_id: null,
      // An ephemeral page context has no `entries` row and therefore no Space: report null.
      space_id: null,
      tier: "footprint" as const,
      content_role: null,
      user_relation: null,
      relation_reason: null,
    }]
  })
}
