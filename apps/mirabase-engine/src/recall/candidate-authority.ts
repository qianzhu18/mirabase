import { entrySpaceAccessPredicate, type SpaceAccessMode } from "../access/space-access.js"
import { agentMemoryVisibilitySql, contextContentKindsSql } from "../entries/agent-memory-policy.js"
import type { ScopeFilter } from "./recall-scope.js"

/**
 * Authorization pushdown for developer API candidate queries.
 *
 * Without it, candidates are selected only by tenant, Space and the request's narrowing, and readability is left to the
 * authoritative recheck (`recall-authority.ts`). The recheck protects content but not slots: chunks outside the read
 * root, other agents' private memories and unrequested content kinds would still occupy candidate slots, push readable
 * chunks past the limit and take part in fusion ranks. This module adds the same predicates the recheck uses to the
 * lexical, fact and relation SQL candidate branches:
 * - `contextContentKindsSql`: the content kinds this request asks for (by default text only, not memories or agent
 *   profiles);
 * - `agentMemoryVisibilitySql`: other agents' private memories are invisible;
 * - `entrySpaceAccessPredicate` (when `readScope` is true): the read root, including the exception that an agent's own
 *   private memories are not bound by it, so keys bound to an agent principal are pushed down too.
 *
 * The caller sets `readScope` to whether it has a read root in the requested Spaces; without one the clause is omitted,
 * which saves two subqueries per hit row. A root set in the middle of a request is still caught by the authoritative
 * recheck, and `selectAuthorizedRecallHits` recomputes scores over readable chunks.
 *
 * This is not a security boundary: the dense branch uses an external index that cannot take these predicates, and
 * authorization still rests only on the authoritative recheck. `/v1` callers do not pass it.
 */
export type CandidateAuthority = {
  readonly principalId: string
  readonly spaceAccessMode: SpaceAccessMode
  readonly agentGrantId?: string
  /**
   * The content kinds this request asks for, the same as `ContextReadSelection.includeKinds` in the authoritative
   * recheck; by default text only.
   */
  readonly includeKinds?: readonly string[]
  /** The caller has a read root in the requested Spaces: the read root clause is added. */
  readonly readScope: boolean
}

/**
 * Appends the authorization predicates to a scope under the `en` alias. Does not mutate the input; returns it unchanged
 * when `authority` is absent.
 */
export function withCandidateAuthority(scope: ScopeFilter, authority: CandidateAuthority | undefined): ScopeFilter {
  if (authority === undefined) return scope
  const params = [...scope.params]
  const clauses = [...scope.clauses, contextContentKindsSql("en", authority.includeKinds)]
  clauses.push(agentMemoryVisibilitySql("en", params, authority.principalId, authority.agentGrantId))
  if (authority.readScope) {
    const principal = `$${String(params.push(authority.principalId))}`
    clauses.push(entrySpaceAccessPredicate("en", principal, authority.spaceAccessMode))
  }
  return { clauses, params }
}
