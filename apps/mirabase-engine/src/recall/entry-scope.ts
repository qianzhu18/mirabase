import type { Queryable } from "@mirabase/database"
import { EngineError } from "../engine-error.js"

/**
 * Validates the whole selection before retrieval or before the SSE stream opens. Missing, deleted, other-tenant and
 * other-Space entries are indistinguishable. This checks only that the request owns the entries; it does not replace
 * the live ACL and version checks applied to candidates and before the response leaves.
 */
export async function assertEntriesWithinSpaces(
  db: Queryable,
  tenant: string,
  spaceIds: readonly string[],
  entryIds: readonly string[] | undefined,
): Promise<void> {
  if (entryIds === undefined) return
  const result = await db.query<{ readonly id: string }>(
    `SELECT en.id FROM entries en
      WHERE en.tenant = $1 AND en.collection_id = ANY($2::text[])
        AND en.id = ANY($3::text[]) AND en.deleted = FALSE`,
    [tenant, [...spaceIds], [...entryIds]],
  )
  const found = new Set(result.rows.map(row => row.id))
  if (entryIds.some(id => !found.has(id))) {
    throw new EngineError("invalid_scope", 400, "Every entry must belong to the requested Spaces", "scope.entry_ids")
  }
}
