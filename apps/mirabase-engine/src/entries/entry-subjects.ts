import type { Queryable } from "@mirabase/database"


/**
 * Metadata key (`metadata.subject_key`) by which a caller states that several entries describe the same subject at
 * different times.
 */
export const SUBJECT_KEY_METADATA = "subject_key"

/** The declared identity of an entry: its normalized source URL and its `subject_key` values. */
export type EntrySubject = { readonly source?: string; readonly subjectKeys?: readonly string[] }

/**
 * Reads the declared identities used to rank newer entries before older ones (`sameSubject` in `recall/recency.ts`).
 * One statement per batch. The caller must pass only authorized ids: URLs and metadata are user content. Entries with
 * neither value are absent from the result.
 */
export async function readEntrySubjects(
  db: Queryable,
  tenantId: string,
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, EntrySubject>> {
  if (entryIds.length === 0) return new Map()
  const prefix = `${SUBJECT_KEY_METADATA}=`
  const rows = await db.query<{ readonly id: string; readonly source: string | null; readonly subject_keys: readonly string[] | null }>(
    `SELECT id,
            CASE WHEN canonical_url ~* '^https?://' THEN mirabase_canonical_source(canonical_url) END AS source,
            ARRAY(SELECT substr(label, $3::int + 1) FROM unnest(labels) AS label
                   WHERE left(label, $3::int) = $4 ORDER BY label) AS subject_keys
       FROM entries
      WHERE tenant = $1 AND id = ANY($2::text[])`,
    [tenantId, [...entryIds], prefix.length, prefix],
  )
  const subjects = new Map<string, EntrySubject>()
  for (const row of rows.rows) {
    const keys = row.subject_keys ?? []
    if (row.source === null && keys.length === 0) continue
    subjects.set(row.id, { ...(row.source === null ? {} : { source: row.source }), ...(keys.length === 0 ? {} : { subjectKeys: keys }) })
  }
  return subjects
}
