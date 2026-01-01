import { agentMemoryRef, agentMemoryVisibilitySql } from "../entries/agent-memory-policy.js"
import type { Db, Queryable, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { lockLiveApiKey, type AuthContext } from "./auth/index.js"
import {
  entryReadScopeSql,
  readRootAccess,
  spaceAccessMode,
  spaceAccessPredicate,
  spaceAccessRoleExpression,
  type SpaceAccessRole,
} from "./space-access.js"

/**
 * Returns a view of the engine that differs only in tenant, set from the tenant resolved from the JWT.
 *
 * `Engine.tenant` is still a process property while a cloud process serves many tenants. The domain write paths
 * (createEntry, updateEntry, deleteEntry) read this field, so a per-request view is the narrowest way to make them
 * tenant-correct: db, l0, footprints and the adapters are the same references and no state is copied.
 *
 * Covers only the request path. Workers always read the tenant from the job row (`jobs.tenant`, migration 0022; see
 * `ingest/job-row.ts`): when a worker claims a job the request has long returned and there is no context to read.
 */
export function scopeEngine(engine: Engine, auth: AuthContext): Engine {
  // Use `withEngineTenant`, not `{ ...engine, tenant }`: the latter changes only the application field and leaves `db`
  // bound to the original tenant, so RLS would not switch tenant.
  return withEngineTenant(engine, auth.tenant_id)
}

/**
 * Moves an engine view into the given transaction: `db` becomes the transaction handle and `transaction()` passes its
 * callback straight to it, flattening nesting.
 *
 * Routes that hold a lock or the idempotency ledger and then call a domain write path need both in one transaction. The
 * domain write path opens its own transaction; without flattening it would take another pooled connection, the outer
 * lock would not apply to it, and with a single-connection pool it would deadlock on itself.
 */
export function engineInTransaction(engine: Engine, tx: Transaction): Engine {
  const db: Db = {
    query: tx.query.bind(tx),
    exec: tx.exec.bind(tx),
    transaction: (callback) => callback(tx),
    close: () => Promise.resolve(),
  }
  return { ...engine, db }
}

/**
 * The server-derived set of visible Spaces: this tenant, not deleted, and belonging to this principal.
 *
 * When `requested` is given the result is intersected with it: client-supplied ids can only narrow, never widen. This
 * is the only function that writes this predicate, and `assertSpaceVisible` uses it too: visibility is the
 * authorization boundary, and a second copy of the WHERE clause would eventually diverge into a hole.
 */
export async function selectVisibleSpaceIds(
  queryable: Queryable,
  auth: AuthContext,
  requested?: readonly string[],
): Promise<readonly string[]> {
  const params: unknown[] = [auth.tenant_id, auth.principal_id]
  const requestedClause =
    requested === undefined ? "" : ` AND l.id = ANY($${params.push(requested)}::text[])`
  const result = await queryable.query<{ readonly id: string }>(
    `SELECT l.id
       FROM collections AS l
      WHERE l.tenant = $1
        AND l.deleted = FALSE
        AND l.state = 'active'
        AND ${spaceAccessPredicate("l", "$2", spaceAccessMode(auth))}${requestedClause}`,
    params,
  )
  return result.rows.map((row) => row.id)
}

/**
 * Spaces visible to another principal (not the caller) by ownership and membership. Used only to validate narrowing
 * when issuing a key: the key is issued for that principal, so it can be narrowed only to Spaces that principal can
 * see. Key narrowing and read roots do not apply here, so only membership is checked.
 */
export async function selectSpaceIdsVisibleToPrincipal(
  queryable: Queryable,
  tenantId: string,
  principalId: string,
  requested: readonly string[],
): Promise<readonly string[]> {
  const result = await queryable.query<{ readonly id: string }>(
    `SELECT l.id
       FROM collections AS l
      WHERE l.tenant = $1
        AND l.deleted = FALSE
        AND l.state = 'active'
        AND ${spaceAccessPredicate("l", "$2", "acl")}
        AND l.id = ANY($3::text[])`,
    [tenantId, principalId, requested],
  )
  return result.rows.map((row) => row.id)
}

/**
 * The Space must be in this tenant, not deleted, and belong to this principal; otherwise 404.
 */
export async function assertSpaceVisible(
  queryable: Queryable,
  auth: AuthContext,
  spaceId: string,
  field: string,
): Promise<void> {
  const visible = await selectVisibleSpaceIds(queryable, auth, [spaceId])
  if (visible.length === 0) throw new EngineError("not_found", 404, "Space not found", field)
}

type WritableSpaceRole = Extract<SpaceAccessRole, "owner" | "editor">

/**
 * Governance paths that skip write authority (Space, Source, Job, version history) also recheck the key at the
 * authorization point. With a transaction handle the shared lock is held until commit, making revocation and this write
 * mutually exclusive; otherwise it is at least an uncached read.
 */
export async function recheckApiKey(queryable: Queryable, auth: AuthContext): Promise<void> {
  if (auth.api_key === undefined) return
  await lockLiveApiKey(queryable, auth.tenant_id, auth.principal_id, auth.api_key.key_id)
}

async function readSpaceAccessRole(
  queryable: Queryable,
  auth: AuthContext,
  spaceId: string,
): Promise<SpaceAccessRole | undefined> {
  const result = await queryable.query<{ readonly access_role: SpaceAccessRole }>(
    `SELECT ${spaceAccessRoleExpression("l", "$3")} AS access_role
       FROM collections AS l
      WHERE l.id = $1
        AND l.tenant = $2
        AND l.deleted = FALSE
        AND l.state = 'active'
        AND ${spaceAccessPredicate("l", "$3", spaceAccessMode(auth))}`,
    [spaceId, auth.tenant_id, auth.principal_id],
  )
  return result.rows[0]?.access_role
}

/**
 * Content write permission is separate from read visibility: a viewer can read, and only owner and editor can write
 * content to a Space. Invisible is still 404; visible but read-only is an explicit 403 so clients stop retrying the
 * write.
 */
export async function assertSpaceWritable(
  queryable: Queryable,
  auth: AuthContext,
  spaceId: string,
  field: string,
): Promise<WritableSpaceRole> {
  await recheckApiKey(queryable, auth)
  const role = await readSpaceAccessRole(queryable, auth, spaceId)
  if (role === undefined) throw new EngineError("not_found", 404, "Space not found", field)
  if (role === "viewer") {
    throw new EngineError("forbidden", 403, "Space role does not permit content writes", field)
  }
  return role
}

/**
 * Space governance and destructive actions belong to the owner only; a capability cannot promote an editor to owner.
 */
export async function assertSpaceManageable(
  queryable: Queryable,
  auth: AuthContext,
  spaceId: string,
  field: string,
): Promise<"owner"> {
  await recheckApiKey(queryable, auth)
  const role = await readSpaceAccessRole(queryable, auth, spaceId)
  if (role === undefined) throw new EngineError("not_found", 404, "Space not found", field)
  if (role !== "owner") {
    throw new EngineError("forbidden", 403, "Only the Space owner can manage it", field)
  }
  return role
}

/** @deprecated Private runtime compatibility adapter; public seams use Space names. */
export const selectVisibleLibraryIds = selectVisibleSpaceIds
/** @deprecated Private runtime compatibility adapter; public seams use Space names. */
export const assertLibraryVisible = assertSpaceVisible
/** @deprecated Private runtime compatibility adapter; public seams use Space names. */
export const assertLibraryWritable = assertSpaceWritable
/** @deprecated Private runtime compatibility adapter; public seams use Space names. */
export const assertLibraryManageable = assertSpaceManageable

async function readEntryAccessRole(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  includeDeleted: boolean,
): Promise<SpaceAccessRole | undefined> {
  const liveEntryClause = includeDeleted ? "" : " AND e.deleted = FALSE"
  const params: unknown[] = [entryId, auth.tenant_id, auth.principal_id]
  const privateMemory = agentMemoryVisibilitySql("e", params, auth.principal_id, agentMemoryRef(auth))
  const mode = spaceAccessMode(auth)
  // What cannot be read cannot be written: a write by id outside the read root is 404, ahead of the 403 for the write
  // root. The App statement is unchanged.
  const readRoots = readRootAccess(mode)
  const readScope = readRoots === undefined ? "" : `\n        AND ${entryReadScopeSql("e", "$3", readRoots)}`
  const result = await queryable.query<{ readonly access_role: SpaceAccessRole }>(
    `SELECT ${spaceAccessRoleExpression("l", "$3")} AS access_role
       FROM entries AS e
       JOIN collections AS l
         ON l.id = e.collection_id
        AND l.tenant = e.tenant
        AND l.deleted = FALSE
        AND l.state = 'active'
      WHERE e.id = $1
        AND e.tenant = $2
        AND e.tier = 'knowledge'${liveEntryClause} AND ${privateMemory}
        AND ${spaceAccessPredicate("l", "$3", mode)}${readScope}`,
    params,
  )
  return result.rows[0]?.access_role
}

/**
 * Write authorization for an entry is decided by the Space it actually belongs to; a visible entry is not necessarily
 * writable. `includeDeleted` is only for delete replay and restore; ordinary updates must not touch a tombstone.
 */
export async function assertEntryWritable(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  options: { readonly includeDeleted?: boolean; readonly field?: string } = {},
): Promise<WritableSpaceRole> {
  await recheckApiKey(queryable, auth)
  const role = await readEntryAccessRole(queryable, auth, entryId, options.includeDeleted === true)
  const field = options.field ?? "entry_id"
  if (role === undefined) throw new EngineError("not_found", 404, "Entry not found", field)
  if (role === "viewer") {
    throw new EngineError("forbidden", 403, "Space role does not permit content writes", field)
  }
  return role
}

/** Entry delete and restore are Space governance actions, allowed only for the owner. */
export async function assertEntryManageable(
  queryable: Queryable,
  auth: AuthContext,
  entryId: string,
  options: { readonly includeDeleted?: boolean; readonly field?: string } = {},
): Promise<"owner"> {
  await recheckApiKey(queryable, auth)
  const role = await readEntryAccessRole(queryable, auth, entryId, options.includeDeleted === true)
  const field = options.field ?? "entry_id"
  if (role === undefined) throw new EngineError("not_found", 404, "Entry not found", field)
  if (role !== "owner") {
    throw new EngineError("forbidden", 403, "Only the Space owner can manage its Entries", field)
  }
  return role
}

/**
 * Prefixes a cloud idempotency key with the principal before it goes into `entries.idempotency_key`.
 *
 * `entries_idem_uq` covers only `(tenant, idempotency_key)`, without the principal. If two principals in a tenant both
 * used `"daily-note"`, the second would hit the entry of the first and receive an entry_id that belongs to someone
 * else, or an unexplained 409. With the prefix the key space is separated per principal and the index is unchanged.
 */
export function scopedIdempotencyKey(auth: AuthContext, key: string): string {
  if (auth.api_key !== undefined) return `cloud:${auth.principal_id}:key:${auth.api_key.key_id}:${key}`
  return auth.delegation === undefined ? `cloud:${auth.principal_id}:${key}`
    : `cloud:${auth.principal_id}:grant:${auth.delegation.grant_id}:${key}`
}
