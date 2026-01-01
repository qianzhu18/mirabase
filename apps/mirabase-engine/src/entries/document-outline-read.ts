import type { Queryable } from "@mirabase/database"

import type { AuthContext } from "../access/auth/index.js"
import type { OutlineItem } from "../contracts/read-window.js"
import { storedDocumentOutline } from "./document-outline.js"
import { entryVisibility, liveEntryClauses, visibleVersionSql } from "./entry-store.js"

/**
 * The stored outline of a version, under the same visibility as the text view of that version. `undefined` when the
 * version has no parsed document (still processing, or failed); `items` is `undefined` when the document was parsed
 * before outlines were recorded (`document-outline.ts`).
 */
export async function readVisibleDocumentOutline(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  versionId: string,
): Promise<{ readonly items: readonly OutlineItem[] | undefined } | undefined> {
  const params: unknown[] = []
  const scope = entryVisibility(params, auth)
  const versionParam = params.push(versionId)
  const clauses = [...scope.where, ...liveEntryClauses(undefined), `e.id = $${params.push(entryId)}`, visibleVersionSql(params, auth)]
  const result = await queryable.query<{ readonly meta: unknown }>(
    `SELECT d.meta ${scope.from}
     JOIN versions AS ver ON ver.id = $${versionParam} AND ver.entry_id = e.id
     JOIN documents AS d ON d.version_id = ver.id
    WHERE ${clauses.join(" AND ")}
    ORDER BY d.created_at DESC LIMIT 1`,
    params,
  )
  const row = result.rows[0]
  return row === undefined ? undefined : { items: storedDocumentOutline(row.meta) }
}
