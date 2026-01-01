import { disconnectAgentFolder } from "../entries/agent-memory-policy.js"
import type { Transaction } from "@mirabase/database"
import { DirectoryPrincipalSchema, type AuthContext } from "../access/auth/model.js"
import { publicSpacePredicate } from "../access/space-access.js"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"

export type DelegationScope = { readonly tenantId: string; readonly principalId: string }
export type DelegationInput = {
  readonly purpose: "rss"
  readonly actions: readonly "entries.create"[]
  readonly space_ids: readonly string[]
  readonly expires_at?: string | undefined
}
export type EntryDelegation = {
  readonly grant_id: string
  readonly purpose: "rss"
  readonly actions: readonly "entries.create"[]
  readonly space_ids: readonly string[]
  readonly expires_at: string | null
  readonly revoked_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

const columns = `grant_id, purpose, actions, space_ids, expires_at::text, revoked_at::text,
  created_at::text, updated_at::text`

export function delegationRefused(code: "delegation_missing" | "delegation_revoked" | "delegation_scope"): never {
  throw new EngineError(code, 403, "Delegation does not authorize this entry creation")
}

/** Pure decision used after acquiring the row lock; expiration is evaluated by PostgreSQL. */
export function assertUsableEntryDelegation(
  grant: EntryDelegation | undefined, expired: boolean,
): asserts grant is EntryDelegation {
  if (grant === undefined) delegationRefused("delegation_missing")
  if (grant.revoked_at !== null) delegationRefused("delegation_revoked")
  if (expired || grant.purpose !== "rss" || !grant.actions.includes("entries.create")) delegationRefused("delegation_scope")
}

/** Share lock is held through version/job/receipt commit: DELETE cannot overtake acceptance. */
export async function lockEntryDelegation(tx: Transaction, scope: DelegationScope, grantId: string): Promise<EntryDelegation> {
  const grant = (await tx.query<EntryDelegation>(`SELECT ${columns} FROM entry_delegations
    WHERE tenant = $1 AND principal_id = $2 AND grant_id = $3 FOR SHARE`,
  [scope.tenantId, scope.principalId, grantId])).rows[0]
  await assertEntryDelegationCurrent(tx, grant)
  return grant!
}

/** Call again after Space/idempotency waits, at the serialized authorization boundary. */
export async function assertEntryDelegationCurrent(tx: Transaction, grant: EntryDelegation | undefined): Promise<void> {
  // A lock wait may have crossed expiry. Read the clock after acquiring the lock.
  const expired = grant?.expires_at === null || grant === undefined ? false :
    (await tx.query<{ expired: boolean }>("SELECT $1::timestamptz <= clock_timestamp() AS expired", [grant.expires_at])).rows[0]?.expired !== false
  assertUsableEntryDelegation(grant, expired)
}

export async function delegationPrincipal(tx: Transaction, scope: DelegationScope): Promise<AuthContext> {
  const row = (await tx.query(`SELECT id AS principal_id, tenant AS tenant_id, roles, entitlements, capabilities
    FROM principals WHERE tenant = $1 AND id = $2 FOR SHARE`, [scope.tenantId, scope.principalId])).rows[0]
  if (row === undefined) delegationRefused("delegation_scope")
  const principal = DirectoryPrincipalSchema.parse(row)
  return { ...principal, capabilities: principal.capabilities ?? [] }
}

async function lockOwnedSpaces(tx: Transaction, scope: DelegationScope, spaceIds: readonly string[]): Promise<void> {
  if (spaceIds.length === 0) return
  await tx.query(`SELECT id FROM collections WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [scope.tenantId, spaceIds])
  const owned = await tx.query(`SELECT space.id FROM collections AS space
    WHERE space.tenant = $1 AND space.id = ANY($2::text[]) AND space.owner_principal_id = $3
      AND space.deleted = FALSE AND space.state = 'active' AND ${publicSpacePredicate("space")}`,
  [scope.tenantId, spaceIds, scope.principalId])
  if (owned.rows.length !== spaceIds.length) delegationRefused("delegation_scope")
}

export async function putEntryDelegation(engine: Engine, scope: DelegationScope, grantId: string, input: DelegationInput): Promise<EntryDelegation> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, scope.tenantId)
    await delegationPrincipal(tx, scope)
    await acquireAdvisoryXactLock(tx, ["entry-delegation", scope.tenantId, scope.principalId, grantId])
    const prior = (await tx.query<EntryDelegation>(`SELECT ${columns} FROM entry_delegations
      WHERE tenant = $1 AND principal_id = $2 AND grant_id = $3 FOR UPDATE`,
    [scope.tenantId, scope.principalId, grantId])).rows[0]
    // Replays of an old PUT must never undo a newer revocation.
    if (prior?.revoked_at != null) delegationRefused("delegation_revoked")
    const spaces = [...new Set(input.space_ids)].sort()
    await lockOwnedSpaces(tx, scope, spaces)
    const result = await tx.query<EntryDelegation>(`INSERT INTO entry_delegations
      (tenant, principal_id, grant_id, purpose, actions, space_ids, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
      ON CONFLICT (tenant, principal_id, grant_id) DO UPDATE
        SET actions = EXCLUDED.actions, space_ids = EXCLUDED.space_ids, expires_at = EXCLUDED.expires_at,
          updated_at = CASE WHEN (entry_delegations.actions, entry_delegations.space_ids, entry_delegations.expires_at)
            IS DISTINCT FROM (EXCLUDED.actions, EXCLUDED.space_ids, EXCLUDED.expires_at)
            THEN now() ELSE entry_delegations.updated_at END
      RETURNING ${columns}`, [scope.tenantId, scope.principalId, grantId, input.purpose,
      [...input.actions], spaces, input.expires_at ?? null])
    return result.rows[0]!
  })
}

export async function revokeEntryDelegation(engine: Engine, scope: DelegationScope, grantId: string): Promise<EntryDelegation> {
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, scope.tenantId)
    await delegationPrincipal(tx, scope)
    await acquireAdvisoryXactLock(tx, ["entry-delegation", scope.tenantId, scope.principalId, grantId])
    const result = await tx.query<EntryDelegation>(`UPDATE entry_delegations
      SET revoked_at = COALESCE(revoked_at, now()), updated_at = CASE WHEN revoked_at IS NULL THEN now() ELSE updated_at END
      WHERE tenant = $1 AND principal_id = $2 AND grant_id = $3 RETURNING ${columns}`,
    [scope.tenantId, scope.principalId, grantId])
    const grant = result.rows[0]
    if (grant === undefined) delegationRefused("delegation_missing")
    for (const spaceId of grant.space_ids) await disconnectAgentFolder(tx, scope.tenantId, spaceId, grantId)
    return grant
  })
}

export async function listEntryDelegations(engine: Engine, scope: DelegationScope): Promise<{ readonly items: readonly EntryDelegation[] }> {
  const rows = await engine.db.query<EntryDelegation>(`SELECT ${columns} FROM entry_delegations
    WHERE tenant = $1 AND principal_id = $2 ORDER BY grant_id`, [scope.tenantId, scope.principalId])
  return { items: rows.rows }
}
