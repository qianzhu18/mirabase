import { ACCOUNT_MEMORY_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE, OWNER_NOTE_SOURCE_TYPE } from "./source-types.js"

/** SQL aliases are fixed by callers, never taken from a request. Shared by preflight and original authorization. */
export function shareEligibleEntryPredicate(alias: string): string {
  return `${alias}.tier = 'knowledge'
    AND ${alias}.source_type NOT IN ('${ACCOUNT_MEMORY_SOURCE_TYPE}', 'agent_profile', '${OWNER_NOTE_SOURCE_TYPE}', '${DOCUMENT_ATTACHMENT_SOURCE_TYPE}')
    AND ${alias}.memory_kind IS NULL AND ${alias}.memory_scope IS NULL`
}
