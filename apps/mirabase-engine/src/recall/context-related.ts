import type { Engine } from "../engine.js"
import type { ContextItem, ContextRelated } from "../contracts/context-contract.js"
import type { RecallAuthorityBoundary } from "./recall-authority.js"
import type { CandidateRef } from "./recall-candidates.js"
import { contextDocumentRef } from "./context-scope.js"
import type { ChunkHit } from "./chunk-hit.js"

export type RelatedReference = CandidateRef & {
  readonly forEntryId: string; readonly forVersionId: string; readonly why: ContextRelated["why"]
}
export type RelatedCandidate = Omit<RelatedReference, "chunkId" | "entryId" | "score"> & { readonly hit: ChunkHit }

/** Graph discovery returns identifiers only. Every body, title and parent comes from
 * recall-authority in the final combined SQL, including superseded/old versions. */
export async function relatedReferences(engine: Engine, items: readonly ContextItem[], boundary: RecallAuthorityBoundary): Promise<RelatedReference[]> {
  if (items.length === 0) return []
  const params: unknown[] = [engine.tenant, JSON.stringify(items.map(item => ({ entry_id: item.entry_id, version_id: item.version_id }))), boundary.durableFilter.libraries?.ids ?? []]
  const rows = await engine.db.query<{ entry_id: string; version_id: string; document_id: string; bytes: number;
    for_entry_id: string; for_version_id: string; why: ContextRelated["why"] }>(`
    WITH RECURSIVE seeds AS (
      SELECT e.id, s.version_id FROM jsonb_to_recordset($2::jsonb) s(entry_id text, version_id text)
      JOIN entries e ON e.id = s.entry_id AND e.tenant = $1
    ), documents_in_scope AS (
      SELECT e.id, e.current_version_id AS version_id, e.canonical_url, d.content
      FROM entries e JOIN documents d ON d.version_id = e.current_version_id
      WHERE e.tenant = $1 AND e.deleted = FALSE AND e.collection_id = ANY($3::text[])
      UNION
      SELECT s.id, s.version_id, e.canonical_url, d.content FROM seeds s
      JOIN entries e ON e.id = s.id JOIN documents d ON d.version_id = s.version_id
    ), links AS (
      SELECT DISTINCT d.id, d.version_id, target.id AS target_id
      FROM documents_in_scope d
      CROSS JOIN LATERAL regexp_matches(d.content, $re$(?:mirabase://entry/|https?://)[^[:space:]<>()"'，。！？]+$re$, 'g') link
      JOIN entries target ON target.tenant = $1 AND target.collection_id = ANY($3::text[])
        AND (('mirabase://entry/' || target.id) = rtrim(link[1], '.,;!?')
          OR mirabase_canonical_source(target.canonical_url) = mirabase_canonical_source(rtrim(link[1], '.,;!?')))
    ), folder_tree AS (
      SELECT s.id AS seed_id, s.version_id, f.id AS folder_id, f.collection_id
      FROM seeds s JOIN entry_folders ef ON ef.entry_id = s.id AND ef.tenant = $1
      JOIN folders f ON f.id = ef.folder_id AND f.tenant = $1 AND f.deleted = FALSE
      UNION
      SELECT ft.seed_id, ft.version_id, child.id, ft.collection_id FROM folder_tree ft
      JOIN folders child ON child.parent_id = ft.folder_id AND child.tenant = $1
        AND child.collection_id = ft.collection_id AND child.deleted = FALSE
    ), edges AS (
      SELECT ft.seed_id AS for_entry_id, ft.version_id AS for_version_id,
        ef.entry_id, e.current_version_id AS version_id, 'same_folder'::text AS why
      FROM folder_tree ft JOIN entry_folders ef ON ef.folder_id = ft.folder_id AND ef.tenant = $1
      JOIN entries e ON e.id = ef.entry_id AND e.collection_id = ft.collection_id
      WHERE e.id <> ft.seed_id
      UNION ALL
      SELECT s.id, s.version_id, target.id, target.current_version_id, 'links_to'
      FROM seeds s JOIN links link ON link.id = s.id AND link.version_id = s.version_id
      JOIN entries target ON target.id = link.target_id WHERE target.id <> s.id
      UNION ALL
      SELECT s.id, s.version_id, link.id, link.version_id, 'linked_from'
      FROM seeds s JOIN links link ON link.target_id = s.id AND link.id <> s.id
      UNION ALL
      SELECT s.id, s.version_id, source.entry_id, source.version_id, 'cites'
      FROM seeds s JOIN artifacts generated ON generated.version_id = s.version_id AND generated.tenant = $1
      JOIN artifact_derivations edge ON edge.output_artifact_id = generated.id
      JOIN artifacts source ON source.id = edge.input_artifact_id AND source.tenant = $1
      WHERE source.entry_id <> s.id
      UNION ALL
      SELECT s.id, s.version_id, generated.entry_id, generated.version_id, 'cited_by'
      FROM seeds s JOIN artifacts source ON source.version_id = s.version_id AND source.tenant = $1
      JOIN artifact_derivations edge ON edge.input_artifact_id = source.id
      JOIN artifacts generated ON generated.id = edge.output_artifact_id AND generated.tenant = $1
      JOIN entries target ON target.id = generated.entry_id AND target.current_version_id = generated.version_id
      WHERE generated.entry_id <> s.id
      UNION ALL
      SELECT s.id, s.version_id, target.id, target.current_version_id, 'duplicate_of'
      FROM seeds s JOIN entries seed ON seed.id = s.id
      JOIN versions sv ON sv.id = s.version_id
      JOIN entries target ON target.tenant = $1 AND target.id <> s.id AND target.collection_id = seed.collection_id
      JOIN versions tv ON tv.id = target.current_version_id
      WHERE target.superseded_by = seed.id OR seed.superseded_by = target.id
        OR (sv.original_sha256 IS NOT NULL AND sv.original_sha256 = tv.original_sha256)
      UNION ALL
      SELECT s.id, s.version_id, target.id, target.current_version_id, 'same_source'
      FROM seeds s JOIN entries seed ON seed.id = s.id
      JOIN entries target ON target.tenant = $1 AND target.id <> s.id
      WHERE (seed.canonical_url IS NOT NULL AND mirabase_canonical_source(seed.canonical_url) = mirabase_canonical_source(target.canonical_url))
        OR (seed.source_id IS NOT NULL AND seed.source_id = target.source_id)
        OR (seed.external_id IS NOT NULL AND seed.external_id = target.external_id AND seed.source_type = target.source_type)
      UNION ALL
      SELECT s.id, s.version_id, s.id, other.id, 'version_of'
      FROM seeds s JOIN LATERAL (SELECT v.id FROM versions v WHERE v.entry_id = s.id
        AND v.id <> s.version_id AND v.status = 'published' AND v.index_state = 'indexed'
        ORDER BY v.created_at DESC, v.id DESC LIMIT 1) other ON true
    )
    SELECT DISTINCT edges.*, d.id AS document_id, octet_length(d.content)::int AS bytes,
      CASE why WHEN 'cites' THEN 1 WHEN 'cited_by' THEN 2 WHEN 'links_to' THEN 3 WHEN 'linked_from' THEN 4
        WHEN 'version_of' THEN 5 WHEN 'duplicate_of' THEN 6 WHEN 'same_source' THEN 7 ELSE 8 END AS priority
    FROM edges JOIN entries en ON en.id = edges.entry_id AND en.tenant = $1
    JOIN versions v ON v.id = edges.version_id AND v.entry_id = en.id
    JOIN documents d ON d.version_id = v.id
    WHERE en.deleted = FALSE AND en.collection_id = ANY($3::text[])
      AND v.status = 'published' AND v.index_state = 'indexed' AND octet_length(d.content) > 0
    ORDER BY priority, for_entry_id, entry_id, version_id LIMIT 240`, params)
  return rows.rows.map(row => ({ chunkId: contextDocumentRef(row.document_id, 0, row.bytes), entryId: row.entry_id, score: 1,
    forEntryId: row.for_entry_id, forVersionId: row.for_version_id, why: row.why }))
}
