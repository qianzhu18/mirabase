import type { AuthContext } from "../access/auth/index.js"
import { authContentNarrowed } from "../access/space-access.js"
import { liveMemorySourcesPredicate } from "../memory-store/store.js"
import type { CandidateFilter, ScopeFilter } from "./recall-scope.js"
import type { AccountMemoryKind } from "../memory-store/contract.js"

export type AccountMemoryContext = "prepare" | "review"
export type AccountMemoryProfileKinds = readonly AccountMemoryKind[] | "all"

/** Explicit owner introspection only; ordinary searches retain lexical routing. */
export function accountMemoryProfileKinds(query: string): AccountMemoryProfileKinds | undefined {
  const text = query.trim().replace(/(?<![?？!！.。])[?？!！.。]+$/u, "").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US")
  if (/^(?:我是谁|我的身份(?:是什么)?|我的角色(?:是什么)?|who am i|what is my (?:role|identity))$/u.test(text)) return ["role"]
  if (/^(?:我的偏好(?:是什么|有哪些)?|my preferences|what are my preferences)$/u.test(text)) return ["preference"]
  if (/^(?:我在做什么项目|我的项目(?:是什么|有哪些)?|my projects|what are my projects|what projects am i working on)$/u.test(text)) return ["project"]
  if (/^(?:你记得关于我的什么|关于我你记得什么|what do you remember about me)$/u.test(text)) return "all"
  return undefined
}

/** The account key comes only from verified Cloud identity, never retrieval input. */
export function mayRecallAccountMemory(auth: AuthContext, profile: string | undefined): boolean {
  return profile === "memory" && !authContentNarrowed(auth) && !auth.roles.includes("agent")
    && auth.capabilities.includes("knowledge:read")
}

/**
 * Dedicated authority scope for private account evidence. Generic retrieval always
 * excludes this source type; this scope is never sent to an external index.
 * Source entries remain subject to live ownership even across requested Spaces.
 */
export function accountMemoryScope(
  tenant: string,
  principalId: string,
  context?: AccountMemoryContext,
  factIdExpression?: "f.id",
  filters?: Pick<CandidateFilter, "sourceTypes" | "languages" | "entryIds" | "libraries">,
): ScopeFilter {
  const scope: ScopeFilter = {
    params: [tenant, principalId],
    clauses: [
      "en.tenant = $1",
      "en.deleted = FALSE",
      "en.superseded_by IS NULL",
      "en.source_type = 'account_memory'",
      "en.tier = 'memory' AND en.memory_confirmed = TRUE",
      `EXISTS (SELECT 1 FROM principals owner WHERE owner.id = $2 AND owner.tenant = en.tenant
        AND NOT ('agent' = ANY(owner.roles)) AND 'knowledge:read' = ANY(owner.capabilities))`,
      `EXISTS (
        SELECT 1 FROM account_memory_items am
        JOIN claims memory_claim ON memory_claim.id = am.claim_id AND memory_claim.tenant = am.tenant
        WHERE am.tenant = en.tenant AND am.principal_id = $2 AND am.entry_id = en.id
          ${factIdExpression === undefined ? "" : `AND am.fact_id = ${factIdExpression}`}
          AND am.status = 'active'
          AND am.superseded_by IS NULL
          AND am.kind NOT IN ('first_screen_pin', 'ask_less'${context === undefined ? ", 'commitment'" : ""})
          AND memory_claim.recorded_to IS NULL
          AND (memory_claim.valid_from IS NULL OR memory_claim.valid_from <= now())
          AND (memory_claim.valid_to IS NULL OR memory_claim.valid_to > now())
          AND ${liveMemorySourcesPredicate("am", "$2")}
      )`,
    ],
  }
  // Account memory spans Spaces by default, but an explicit entry selection is a hard boundary that private memory must
  // not widen.
  if (filters?.entryIds !== undefined) {
    scope.clauses.push(`en.id = ANY($${scope.params.push([...filters.entryIds])}::text[])`)
    if (filters.libraries !== undefined) {
      scope.clauses.push(`en.collection_id = ANY($${scope.params.push([...filters.libraries.ids])}::text[])`)
    }
  }
  if (filters?.sourceTypes !== undefined && filters.sourceTypes.length > 0) {
    scope.clauses.push(`en.source_type = ANY($${scope.params.push(filters.sourceTypes)}::text[])`)
  }
  if (filters?.languages !== undefined && filters.languages.length > 0) {
    scope.clauses.push(`EXISTS (SELECT 1 FROM documents lang WHERE lang.version_id = en.current_version_id
      AND lang.meta->>'language' = ANY($${scope.params.push(filters.languages)}::text[]))`)
  }
  return scope
}
