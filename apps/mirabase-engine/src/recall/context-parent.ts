import { agentMemoryVisibilitySql } from "../entries/agent-memory-policy.js"
import { entrySpaceAccessPredicate } from "../access/space-access.js"
import type { RecallAuthorityBoundary } from "./recall-authority.js"
import { contextScopeSql } from "./context-scope.js"

export const CONTEXT_NOTE_PREDICATE = "(en.source_type = 'user_note' AND starts_with(en.external_id, 'note:v1:'))"

/** A note must retain its parent for the gateway's processing exclusion filter.
 * If that parent cannot be disclosed, withhold the note too. Runs in the body SQL. */
export function contextNoteParentSql(params: unknown[], boundary: Pick<RecallAuthorityBoundary,
  "durableFilter" | "spacePrincipalId" | "spaceAccessMode" | "agentGrantId" | "context">): string {
  const { durableFilter: filter, spacePrincipalId: principal, spaceAccessMode: mode, agentGrantId: grant, context } = boundary
  const space = principal === undefined ? "TRUE" : entrySpaceAccessPredicate("note_target", `$${params.push(principal)}`, mode ?? "acl")
  const libraries = filter.libraries === undefined ? "TRUE" : `note_target.collection_id = ANY($${params.push(filter.libraries.ids)}::text[])`
  const folders = context?.folderIds === undefined ? "TRUE" : contextScopeSql({ folderIds: context.folderIds }, params, "note_target")
  return `(SELECT note_target.id FROM entries note_target WHERE ${CONTEXT_NOTE_PREDICATE}
    AND note_target.tenant = en.tenant AND note_target.id = substr(en.external_id, 9) AND note_target.deleted = FALSE
    AND ${space} AND ${libraries} AND ${folders} AND ${agentMemoryVisibilitySql("note_target", params, principal, grant)})`
}
