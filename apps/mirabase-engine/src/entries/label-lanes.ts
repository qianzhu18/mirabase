import type { Transaction } from "@mirabase/database"

import type { Db } from "../db/db.js"

/**
 * Label lanes: the two background steps in which one entry acts on another (supersession and memory revision edges) do
 * not cross metadata scopes.
 *
 * A key with a metadata scope (`api_keys.metadata_scope`, see `cloud-api/key-metadata-scope.ts`) cannot read entries
 * outside it, but background processing finds peers by Space. Without lanes, a document written in scope A could
 * supersede a near-duplicate in scope B, or a newer value stated in A could mark B's memory as outdated, with nothing
 * visible to B.
 *
 * The metadata keys by which any key of the tenant is scoped are the scope dimensions. An entry's sorted labels on
 * those dimensions form its lane, and two entries supersede or revise each other only within the same lane. The lane
 * follows the entry's own labels, not the key that wrote it. Entries without these labels form their own lane.
 *
 * With no scoped key the dimensions are empty and call sites add no condition, leaving their statements unchanged.
 * Revoked keys count too: dimensions only grow. Revision edges that crossed lanes before the first scoped key was
 * issued remain until the next distillation or an operator `attribute-relink`.
 */
export async function labelScopeDimensions(db: Db | Transaction, tenant: string): Promise<readonly string[]> {
  const result = await db.query<{ readonly key: string }>(
    `SELECT DISTINCT split_part(label, '=', 1) AS key
       FROM api_keys AS scoped_key,
            jsonb_array_elements(scoped_key.metadata_scope) AS scope_group(labels),
            jsonb_array_elements_text(scope_group.labels) AS label
      WHERE scoped_key.tenant = $1 AND scoped_key.metadata_scope IS NOT NULL
      ORDER BY 1`,
    [tenant],
  )
  return result.rows.map((row) => row.key)
}

/**
 * SQL for an entry's lane (a sorted `text[]`): its labels on the scope dimensions. `dimensions` is the placeholder of a
 * `text[]` parameter.
 */
export function labelLaneSql(entryAlias: string, dimensions: string): string {
  return `(SELECT COALESCE(array_agg(lane_label ORDER BY lane_label), '{}'::text[])
             FROM unnest(${entryAlias}.labels) AS lane_label
            WHERE split_part(lane_label, '=', 1) = ANY(${dimensions}::text[]))`
}
