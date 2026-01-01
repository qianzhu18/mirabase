import type { Queryable } from "@mirabase/database"

/**
 * Maps entries to the URL they came from: entries written from a URL (`kind: "url"`) store it in `canonical_url`. Files
 * use `path` instead; the two never coexist.
 *
 * The caller must pass only authorized ids: the URL is user content. Other sources may store internal identifiers in
 * the column, so only http(s) values are returned.
 */
export async function readEntryUrls(
  db: Queryable,
  tenantId: string,
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (entryIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly canonical_url: string }>(
    "SELECT id, canonical_url FROM entries WHERE tenant = $1 AND id = ANY($2::text[]) AND canonical_url ~* '^https?://'",
    [tenantId, [...entryIds]],
  )
  return new Map(rows.rows.map((row) => [row.id, row.canonical_url]))
}
