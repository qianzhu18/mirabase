import type { Queryable } from "@mirabase/database"

import { trashedAtSql } from "../paths/as-of.js"

/**
 * The version an entry had at a moment: the newest one written at or before it that is part of the entry's history. A
 * held proposal never is; a version whose processing was discarded or cancelled (the entry fell back to its
 * predecessor) is not either, unless the entry still points at it. Read from `versions`, which is complete and never
 * swept, and not from the change feed: the answer for an entry and a moment must not change with the feed's retention.
 *
 * `entry` is the alias of the `entries` row and `asOf` a positional parameter.
 */
export function versionAtSql(entry: string, asOf: string): string {
  return `(SELECT at_version.id FROM versions AS at_version
            WHERE at_version.entry_id = ${entry}.id AND at_version.created_at <= ${asOf}::timestamptz
              AND at_version.index_state <> 'held'
              AND (at_version.status IN ('accepted', 'processing', 'indexed', 'published', 'no_recallable_content')
                   OR at_version.id IN (${entry}.latest_version_id, ${entry}.current_version_id))
            ORDER BY at_version.created_at DESC, at_version.id DESC LIMIT 1)`
}

/**
 * For retrieval at a moment: of these entries, those that may contribute, each with the one version that may. An entry
 * contributes when it is live now, existed then, was not in the trash then (change feed) and had not been superseded
 * by then; the version is its version of the moment. Authorization is not judged here: callers pass entries that have
 * already passed the read check, and this only narrows.
 */
export async function readAdmissibleVersionsAt(
  db: Queryable,
  tenant: string,
  entryIds: readonly string[],
  asOf: string,
): Promise<ReadonlyMap<string, string>> {
  if (entryIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly version_id: string | null }>(
    `WITH trashed AS MATERIALIZED (${trashedAtSql("$1", "$3", { entryIds: "$2" })})
     SELECT e.id, ${versionAtSql("e", "$3")} AS version_id
       FROM entries AS e
      WHERE e.tenant = $1 AND e.id = ANY($2::text[]) AND e.deleted = FALSE
        AND NOT EXISTS (SELECT 1 FROM trashed WHERE trashed.entry_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM entries AS newer
                         WHERE newer.tenant = e.tenant AND newer.id = e.superseded_by AND newer.created_at <= $3::timestamptz)`,
    [tenant, [...new Set(entryIds)], asOf],
  )
  return new Map(rows.rows.flatMap((row) => row.version_id === null ? [] : [[row.id, row.version_id] as const]))
}
