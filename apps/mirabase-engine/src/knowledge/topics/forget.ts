import type { Queryable } from "@mirabase/database"

import { storedDocumentOutline } from "../../entries/document-outline.js"
import { coveredByRequests } from "../../memory/directive-keywords.js"

/**
 * Forget requests and topic names. A generated name and description are made from document text
 * (since 0146 fact statements and the names of their files: `load.ts` `readNamingMaterial`; before it titles,
 * summaries and headings of documents), so a forget request reaches them like any other text made from that material:
 * - on the way out, a covered name or description is never returned (`read.ts`, `forgotten`);
 * - when a request takes effect or is undone, the topics of its Space whose name, description or naming material
 *   contains the request's identifying keyword are marked for renaming here: `label_key` is cleared, so the next run
 *   does not keep the name (`naming.ts` `keepsLabel`) and asks for a new one from material masked by the requests then
 *   in effect (`runner.ts` `withoutForgotten`), and `updated_at` is set, which makes the Space due for a run
 *   (`scheduler.ts`). After an undo the material is no longer masked, so the name the request had cost comes back.
 *
 * The stored label stays until the new one lands; the read path hides it meanwhile. An owner's rename is the owner's
 * own words and is never marked. Every topic of the Space is considered whatever the request's reach (memory scope,
 * label lane): a rename too many costs one naming call, a name kept too long would show forgotten text.
 */

/** Live topics read per marking, largest Space first; beyond this a later request or run catches up. */
const MARK_SCAN_TOPICS = 2000

type Row = {
  readonly id: string
  readonly label: string | null
  readonly description: string | null
  readonly material: readonly { readonly name: string | null; readonly title: string | null; readonly summary: string | null; readonly meta: unknown }[] | null
  /** Fact topics (0146): the statements the name was made from (or the closest members), and their files' names. */
  readonly statements: readonly { readonly statement: string | null; readonly name: string | null }[] | null
}

export async function markTopicsForRenaming(
  db: Queryable,
  input: {
    readonly tenant: string
    readonly spaceId: string
    readonly requests: readonly { readonly keywords: readonly string[] }[]
    /**
     * Also topics without a name whose material the requests cover: an undo passes it, since a run under the request
     * may have dropped the name (`runner.ts`), and without a mark the Space is not due until its next change.
     */
    readonly unnamed?: boolean
  },
): Promise<number> {
  const requests = input.requests.filter((request) => request.keywords.length > 0)
  if (requests.length === 0) return 0
  const rows = (await db.query<Row>(
    `/* knowledge-topics-forget */ SELECT t.id, t.label, t.description,
            (SELECT json_agg(json_build_object(
                      'name', (SELECT node.name FROM path_nodes AS node WHERE node.tenant = e.tenant AND node.entry_id = e.id AND node.kind = 'file' LIMIT 1),
                      'title', doc.title, 'summary', e.summary, 'meta', doc.meta))
               FROM unnest(CASE WHEN cardinality(t.derived_from_entry_ids) > 0 THEN t.derived_from_entry_ids
                                ELSE ARRAY(SELECT m.entry_id FROM knowledge_topic_members AS m WHERE m.tenant = t.tenant AND m.topic_id = t.id
                                            ORDER BY m.score DESC, m.entry_id LIMIT 5) END) AS input(entry_id)
               JOIN entries AS e ON e.tenant = t.tenant AND e.id = input.entry_id
               LEFT JOIN LATERAL (SELECT d.title, d.meta FROM documents AS d WHERE d.version_id = e.current_version_id
                                   ORDER BY d.created_at LIMIT 1) AS doc ON TRUE) AS material,
            (SELECT json_agg(json_build_object(
                      'statement', f.statement,
                      'name', (SELECT node.name FROM path_nodes AS node WHERE node.tenant = f.tenant AND node.entry_id = split_part(f.id, ':', 2) AND node.kind = 'file' LIMIT 1)))
               FROM unnest(CASE WHEN cardinality(t.derived_from_fact_ids) > 0 THEN t.derived_from_fact_ids
                                ELSE ARRAY(SELECT m.fact_id FROM knowledge_topic_fact_members AS m WHERE m.tenant = t.tenant AND m.topic_id = t.id
                                            ORDER BY m.score DESC, m.fact_id LIMIT 8) END) AS input(fact_id)
               JOIN facts AS f ON f.tenant = t.tenant AND f.id = input.fact_id) AS statements
       FROM knowledge_topics AS t
      WHERE t.tenant = $1 AND t.space_id = $2 AND t.retired_at IS NULL
        AND ((t.label_source = 'model' AND t.label_key IS NOT NULL) OR ($3::boolean AND t.label IS NULL))
      ORDER BY t.id
      LIMIT ${String(MARK_SCAN_TOPICS)}`,
    [input.tenant, input.spaceId, input.unnamed === true],
  )).rows
  const covered = (text: string | null | undefined): boolean => text != null && coveredByRequests(text, requests)
  // An unnamed topic has no inputs of its name: its closest members stand for its material.
  const marked = rows.filter((row) => covered(row.label) || covered(row.description) || (row.material ?? []).some((document) =>
    covered(document.name) || covered(document.title) || covered(document.summary)
    || (storedDocumentOutline(document.meta) ?? []).some((heading) => covered(heading.title)))
    || (row.statements ?? []).some((fact) => covered(fact.statement) || covered(fact.name)))
  if (marked.length === 0) return 0
  await db.query(
    `UPDATE knowledge_topics SET label_key = NULL, updated_at = now()
      WHERE tenant = $1 AND id = ANY($2::text[]) AND (label_source = 'model' OR label IS NULL)`,
    [input.tenant, marked.map((row) => row.id)],
  )
  return marked.length
}
