import type { Transaction } from "@mirabase/database"
import { recordChange } from "../change-feed/feed.js"
import { insertJob } from "../ingest/enqueue.js"

/**
 * After the latest version is cancelled or discarded, restores the nearest usable version on the parent chain; creation
 * time does not express inheritance.
 *
 * The entry lock covers the selection, the pointer change and the publish enqueue. A late job of an old version only
 * handles its own version and does not touch the new latest.
 *
 * The current version is the stopping point. If the walk starts at current there is no fallback, even when current is a
 * no_recallable_content version left by an edit that cleared the text: going past it would bring back text the user
 * deleted.
 */
export async function fallBackFromUnusableLatest(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<void> {
  const entry = await tx.query<{ readonly latest_version_id: string | null; readonly current_version_id: string | null }>(
    "SELECT latest_version_id, current_version_id FROM entries WHERE id = $1 AND tenant = $2 FOR NO KEY UPDATE",
    [input.entryId, input.tenant],
  )
  const row = entry.rows[0]
  if (row === undefined || row.latest_version_id !== input.versionId) return
  if (row.current_version_id === input.versionId) return
  const previous = await tx.query<{ readonly id: string; readonly status: string }>(
    `WITH RECURSIVE ancestors AS (
       SELECT id, status, parent_version_ids, ARRAY[id] AS path, ARRAY[]::bigint[] AS parent_order
         FROM versions WHERE entry_id = $1 AND id = $2
       UNION ALL
       SELECT v.id, v.status, v.parent_version_ids, a.path || v.id, a.parent_order || p.ordinality
         FROM ancestors a
         CROSS JOIN LATERAL unnest(a.parent_version_ids) WITH ORDINALITY AS p(id, ordinality)
         JOIN versions v ON v.id = p.id AND v.entry_id = $1
        WHERE NOT v.id = ANY(a.path)
          AND (a.id = $2 OR (a.status NOT IN ('accepted', 'processing', 'indexed', 'published')
                            AND a.id IS DISTINCT FROM $3))
     )
     SELECT id, status FROM ancestors
      WHERE id <> $2 AND (status IN ('accepted', 'processing', 'indexed', 'published') OR id = $3)
      ORDER BY cardinality(path), parent_order
      LIMIT 1`,
    [input.entryId, input.versionId, row.current_version_id],
  )
  const fallback = previous.rows[0] ?? (row.current_version_id === null
    ? undefined : { id: row.current_version_id, status: "published" })
  // A first version has no ancestor and no current version; the pointer is kept so the terminal state can be read.
  if (fallback === undefined) return
  await tx.query("UPDATE entries SET latest_version_id = $1, updated_at = now() WHERE id = $2", [fallback.id, input.entryId])
  // A sync client may already hold the discarded version and must learn that the entry fell back.
  recordChange(tx, { entryId: input.entryId, op: "update", versionId: fallback.id })
  // This version may have been published while a later edit was processing, without becoming current because it was not
  // latest. The normal publish path finishes the projection and side stages; ancestors still in flight are advanced by
  // their own jobs.
  if (fallback.status === "published" && fallback.id !== row.current_version_id) {
    await insertJob(tx, { tenant: input.tenant, entryId: input.entryId, versionId: fallback.id, stage: "publish" })
  }
}
