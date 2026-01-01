import { EngineError } from "../engine-error.js"
import { AGENT_ROLE, type AuthContext } from "./auth/index.js"

/** Public access roles of a cloud Space. Owner comes implicitly from collections; the other two come from the ACL. */
export type SpaceAccessRole = "owner" | "editor" | "viewer"

/**
 * `owner_principal_id` is authoritative; metadata is read as a fallback only for legacy rows that the migration could
 * not expand deterministically. Callers pass `alias` as an SQL constant, never request input.
 */
export function spaceOwnerExpression(alias: string): string {
  return `COALESCE(${alias}.owner_principal_id, ${alias}.metadata #>> '{cloud,principal_id}')`
}

/**
 * Access for a narrowed API key: the base rule is unchanged (viewer and editor still apply; no owner mode) and is
 * intersected with the Space set of the key. It is part of the access mode, not added at each call site:
 * `spaceAccessPredicate` is the single exit for all Space checks, a missed site would fail open, and new call sites are
 * constrained automatically by using `spaceAccessMode(auth)`.
 *
 * Developer API identities (`path_scoped`) also use the object form, with `readRoots`: the three per-entry checks
 * (`entrySpaceAccessPredicate`, `entryVisibility`, `readEntryAccessRole`) append the read root clause, while
 * `spaceAccessPredicate` does not (a read root does not hide the Space). With the marker but no narrowing, the Space
 * check is exactly that of `base`.
 */
export type BoundSpaceAccess = {
  readonly base: "acl" | "owner"
  readonly allowedSpaceIds?: readonly string[]
  readonly readRoots?: ReadRootAccess
}

/**
 * Identity facts needed by the read root check. `ownAgentMemory`: the caller is a key bound to an agent principal,
 * whose own private memory (`agent:<principal>`) is not constrained by the read root.
 *
 * `labelScopeKeyId`: the calling key has a metadata scope (migration 0115, `key-metadata-scope.ts`). Every per-entry
 * check then also requires the labels of the entry to fall within the scope of the key, without exception: an entry
 * without labels, including the private memory of the caller, is invisible to this key.
 */
export type ReadRootAccess = { readonly ownAgentMemory: boolean; readonly labelScopeKeyId?: string }

export type SpaceAccessMode = "acl" | "owner" | BoundSpaceAccess

/** Core's private evidence plane is accessed only through the account-memory authority port. */
export function publicSpacePredicate(alias: string): string {
  return `COALESCE(${alias}.metadata ->> 'account_memory', 'false') <> 'true'`
}

/**
 * The Space bound carried by the credential: delegation first, then key. `undefined` means the credential is not
 * narrowed by Space.
 */
export function authSpaceBound(auth: AuthContext): readonly string[] | undefined {
  return auth.delegation?.space_ids ?? auth.api_key?.allowed_space_ids
}

/**
 * Whether the credential is narrowed to part of the content: fixed Spaces (delegation or `allowed_space_ids` of the
 * key) or the metadata scope of the key (`metadata_scope`). Account-level surfaces (account memory, tenant totals) have
 * no Space or label to narrow by, so such credentials get none of them. Checking only `authSpaceBound` would let a key
 * with a metadata scope through as an unnarrowed owner.
 */
export function authContentNarrowed(auth: AuthContext): boolean {
  return authSpaceBound(auth) !== undefined || auth.api_key?.metadata_scope !== undefined
}

function withKeyBound(auth: AuthContext, base: "acl" | "owner"): SpaceAccessMode {
  const allowedSpaceIds = auth.api_key?.allowed_space_ids
  return allowedSpaceIds === undefined ? base : { base, allowedSpaceIds }
}

/** The signed v1 delegation contract belongs to personal MCP; session ACL remains independent. */
export function spaceAccessMode(auth: AuthContext): SpaceAccessMode {
  const mode = auth.delegation === undefined ? withKeyBound(auth, "acl") : "owner"
  // The metadata scope does not depend on `path_scoped`: keys exist only on the developer API, but the check must not
  // rely on a route happening to pass through that middleware.
  const labelScopeKeyId = auth.api_key?.metadata_scope === undefined ? undefined : auth.api_key.key_id
  if (auth.path_scoped !== true && labelScopeKeyId === undefined) return mode
  // The key branch of the rule in `agentMemoryRef`: private memory under delegation is recorded per grant, and
  // delegation uses owner mode only, where the owner has no read root.
  const readRoots: ReadRootAccess = {
    ownAgentMemory: auth.delegation === undefined && auth.api_key !== undefined && auth.roles.includes(AGENT_ROLE),
    ...(labelScopeKeyId === undefined ? {} : { labelScopeKeyId }),
  }
  return typeof mode === "object" ? { ...mode, readRoots } : { base: mode, readRoots }
}

/** Returns the read root facts when the access mode requires the read root clause. */
export function readRootAccess(mode: SpaceAccessMode): ReadRootAccess | undefined {
  return typeof mode === "object" ? mode.readRoots : undefined
}

/** Owner-only paths (folder organization, migration suggestions) use the same key narrowing. */
export function ownerSpaceAccessMode(auth: AuthContext): SpaceAccessMode {
  return withKeyBound(auth, "owner")
}

// Predicate functions only build SQL and have no parameter list, so these ids enter the statement as literals. Space
// ids are issued by the server and are checked against an allowlist, not escaped: an unexpected character means
// corrupted data, and a 500 is better than interpolating it.
const BOUND_SPACE_ID = /^[A-Za-z0-9_.:-]{1,256}$/

function boundSpaceIdsSql(ids: readonly string[]): string {
  if (!ids.every((id) => BOUND_SPACE_ID.test(id))) {
    throw new EngineError("internal_error", 500, "API key Space bound holds an unsupported identifier")
  }
  return `ARRAY[${ids.map((id) => `'${id}'`).join(", ")}]::text[]`
}

/**
 * Owner or same-tenant ACL. A personal MCP delegation accepts only the current owner, checked in the same SQL that
 * reads the text.
 */
export function spaceAccessPredicate(
  alias: string,
  principalPlaceholder: string,
  mode: SpaceAccessMode = "acl",
): string {
  if (typeof mode === "object") {
    const base = spaceAccessPredicate(alias, principalPlaceholder, mode.base)
    return mode.allowedSpaceIds === undefined ? base : `(${base} AND ${alias}.id = ANY(${boundSpaceIdsSql(mode.allowedSpaceIds)}))`
  }
  if (mode === "owner") return `(${publicSpacePredicate(alias)} AND ${spaceOwnerExpression(alias)} = ${principalPlaceholder})`
  return `(${publicSpacePredicate(alias)} AND (
    ${spaceOwnerExpression(alias)} = ${principalPlaceholder}
    OR EXISTS (
      SELECT 1 FROM space_acl AS visible_acl
       WHERE visible_acl.tenant = ${alias}.tenant
         AND visible_acl.space_id = ${alias}.id
         AND visible_acl.principal_id = ${principalPlaceholder}
    )
  ))`
}

/**
 * The read root, defined in one place: when the caller has a read root in the Space of the entry, the entry must have a
 * path node under the root. Owners have no read root. Entries without a path (ingested URLs and text, conversations,
 * project memories, agent profiles) are outside the read root for such callers, except the private agent memory of the
 * caller. Checked against `ancestor_ids` of the node, so it follows renames and moves.
 *
 * Evaluated in the same statement as the text read: an ACL change takes effect at the next statement, without locks.
 */
export function entryReadScopeSql(entryAlias: string, principalPlaceholder: string, access: ReadRootAccess): string {
  const roots = entryReadRootSql(entryAlias, principalPlaceholder, access)
  return access.labelScopeKeyId === undefined ? roots : `(${roots} AND ${entryLabelScopeSql(entryAlias, access.labelScopeKeyId)})`
}

// Key ids are issued by the server (`key_` plus hex). Like Space ids they enter the statement as literals after an
// allowlist check; an unexpected character is a 500.
const SCOPE_KEY_ID = /^key_[A-Za-z0-9]{1,64}$/

/**
 * The metadata scope, defined in one place: an entry is visible only if it carries at least one label from every group
 * of the scope. The scope is read from the `api_keys` row in the same statement as the text; no caller-supplied label
 * text is interpolated into SQL.
 *
 * Written as `EXISTS` (the row exists, has a scope and every group matches), not as "no unmatched group": when the key
 * row is unreadable or the scope is NULL the former sees nothing and the latter sees everything. The clause is added
 * only when the identity says the key has a scope, so an unreadable scope must yield nothing.
 */
export function entryLabelScopeSql(entryAlias: string, keyId: string): string {
  if (!SCOPE_KEY_ID.test(keyId)) throw new EngineError("internal_error", 500, "API key id is not in the expected form")
  return `EXISTS (
    SELECT 1 FROM api_keys AS label_scope
     WHERE label_scope.tenant = ${entryAlias}.tenant AND label_scope.id = '${keyId}'
       AND label_scope.metadata_scope IS NOT NULL
       AND jsonb_typeof(label_scope.metadata_scope) = 'array' AND jsonb_array_length(label_scope.metadata_scope) >= 1
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(label_scope.metadata_scope) AS scope_group(labels)
          WHERE (${entryAlias}.labels && ARRAY(SELECT jsonb_array_elements_text(scope_group.labels))) IS NOT TRUE)
  )`
}

function entryReadRootSql(entryAlias: string, principalPlaceholder: string, access: ReadRootAccess): string {
  const privateMemory = access.ownAgentMemory
    ? `\n       AND ${entryAlias}.memory_scope IS DISTINCT FROM ('agent:' || ${principalPlaceholder})`
    : ""
  return `NOT EXISTS (
    SELECT 1 FROM space_acl AS read_scope
     WHERE read_scope.tenant = ${entryAlias}.tenant AND read_scope.space_id = ${entryAlias}.collection_id
       AND read_scope.principal_id = ${principalPlaceholder} AND read_scope.read_root_node_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM collections AS scope_owner
                        WHERE scope_owner.tenant = ${entryAlias}.tenant AND scope_owner.id = ${entryAlias}.collection_id
                          AND ${spaceOwnerExpression("scope_owner")} = ${principalPlaceholder})
       AND NOT EXISTS (SELECT 1 FROM path_nodes AS scoped_node
                        WHERE scoped_node.tenant = ${entryAlias}.tenant AND scoped_node.entry_id = ${entryAlias}.id
                          AND read_scope.read_root_node_id = ANY (scoped_node.ancestor_ids))${privateMemory}
  )`
}

/**
 * Checks the live ACL of the current Space of the entry in the same statement that reads the text, leaving no window
 * between check and read.
 */
export function entrySpaceAccessPredicate(
  entryAlias: string,
  principalPlaceholder: string,
  mode: SpaceAccessMode = "acl",
): string {
  const readRoots = readRootAccess(mode)
  const space = entrySpacePredicate(entryAlias, principalPlaceholder, mode)
  return readRoots === undefined ? space : `(${space} AND ${entryReadScopeSql(entryAlias, principalPlaceholder, readRoots)})`
}

function entrySpacePredicate(entryAlias: string, principalPlaceholder: string, mode: SpaceAccessMode): string {
  return `EXISTS (
    SELECT 1 FROM collections AS evidence_space
     WHERE evidence_space.id = ${entryAlias}.collection_id
       AND evidence_space.tenant = ${entryAlias}.tenant
       AND evidence_space.deleted = FALSE
       AND evidence_space.state = 'active'
       AND ${spaceAccessPredicate("evidence_space", principalPlaceholder, mode)}
  )`
}

/** Callers have already excluded NULL with `spaceAccessPredicate`, so the result narrows to `SpaceAccessRole`. */
export function spaceAccessRoleExpression(alias: string, principalPlaceholder: string): string {
  return `CASE
    WHEN NOT (${publicSpacePredicate(alias)}) THEN NULL
    WHEN ${spaceOwnerExpression(alias)} = ${principalPlaceholder} THEN 'owner'
    ELSE (
      SELECT role FROM space_acl AS role_acl
       WHERE role_acl.tenant = ${alias}.tenant
         AND role_acl.space_id = ${alias}.id
         AND role_acl.principal_id = ${principalPlaceholder}
    )
  END`
}
