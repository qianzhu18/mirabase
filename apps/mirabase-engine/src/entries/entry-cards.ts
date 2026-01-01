import type { Queryable } from "@mirabase/database"

import { storedDocumentOutline } from "./document-outline.js"

export type StoredEntryCard = {
  readonly versionId: string
  readonly summary: string
  /** Titles of the two shallowest outline levels, in document order. Empty without a recorded outline. */
  readonly headings: readonly string[]
}

/**
 * The parts of a context-pack card (`detail: "card"`) for these Entries: `entries.summary` and the outline titles of
 * the current version (`documents.meta.outline`). Only Entries with a non-empty summary and a current version are
 * returned; the summary describes that version.
 *
 * The caller must pass only authorized ids, as for `readEntryUrls`: the summary and titles are user content.
 */
export async function readEntryCards(
  db: Queryable,
  tenantId: string,
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, StoredEntryCard>> {
  if (entryIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly version_id: string; readonly summary: string; readonly meta: unknown }>(
    `/* entry-cards */ SELECT e.id, e.current_version_id AS version_id, e.summary, doc.meta
       FROM entries AS e
       LEFT JOIN LATERAL (
         SELECT d.meta FROM documents AS d WHERE d.version_id = e.current_version_id ORDER BY d.created_at DESC LIMIT 1
       ) AS doc ON TRUE
      WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND e.current_version_id IS NOT NULL
        AND e.summary IS NOT NULL AND btrim(e.summary) <> ''`,
    [tenantId, [...entryIds]],
  )
  return new Map(rows.rows.map((row) => {
    const outline = storedDocumentOutline(row.meta) ?? []
    const top = outline.length === 0 ? 0 : Math.min(...outline.map((item) => item.level))
    const headings = outline.filter((item) => item.level <= top + 1).map((item) => item.title)
    return [row.id, { versionId: row.version_id, summary: row.summary, headings }]
  }))
}
