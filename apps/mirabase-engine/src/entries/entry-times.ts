import type { Queryable } from "@mirabase/database"

/**
 * When a passage dates from: the source's own time (`occurred_at` given at write time, or the message time in a
 * conversation) and the time this version was written. Search hits, context pack entries and answer citations carry it
 * so old and new records can be told apart.
 *
 * Read per version, since a hit may not be the latest version. The caller must pass only authorized ids; no permission
 * check happens here.
 */
export type PassageTimes = { readonly occurred_at?: string; readonly modified_at: string }

export async function readPassageTimes(
  db: Queryable,
  tenantId: string,
  versionIds: readonly string[],
): Promise<ReadonlyMap<string, PassageTimes>> {
  if (versionIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly occurred_at: Date | null; readonly created_at: Date }>(
    `SELECT v.id, e.occurred_at, v.created_at
       FROM versions AS v JOIN entries AS e ON e.id = v.entry_id
      WHERE e.tenant = $1 AND v.id = ANY($2::text[])`,
    [tenantId, [...new Set(versionIds)]],
  )
  return new Map(rows.rows.map((row) => [row.id, {
    ...(row.occurred_at === null ? {} : { occurred_at: row.occurred_at.toISOString() }),
    modified_at: row.created_at.toISOString(),
  }]))
}

export function passageTimeFields(times: PassageTimes | undefined): { readonly occurred_at?: string; readonly modified_at?: string } {
  return times === undefined ? {} : times
}

/**
 * Characters read from the head of a document: enough for front matter and the first heading (`recall/passage-dates.ts`
 * looks at the first two thousand).
 */
const DOCUMENT_HEAD_CHARS = 2_000

/**
 * Reads the head of each version's document so a search hit can tell the document's date without loading the full text.
 * The first document is used when a version has several. The caller must pass only authorized ids; no permission check
 * happens here.
 */
export async function readDocumentHeads(
  db: Queryable,
  tenantId: string,
  versionIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (versionIds.length === 0) return new Map()
  const rows = await db.query<{ readonly version_id: string; readonly head: string }>(
    `SELECT DISTINCT ON (d.version_id) d.version_id, left(d.content, $3::int) AS head
       FROM documents AS d JOIN versions AS v ON v.id = d.version_id JOIN entries AS e ON e.id = v.entry_id
      WHERE e.tenant = $1 AND d.version_id = ANY($2::text[])
      ORDER BY d.version_id, d.id`,
    [tenantId, [...new Set(versionIds)], DOCUMENT_HEAD_CHARS],
  )
  return new Map(rows.rows.map((row) => [row.version_id, row.head]))
}
