import type { Transaction } from "@mirabase/database"

import { publicSpacePredicate, spaceAccessRoleExpression, type SpaceAccessRole } from "../access/space-access.js"
import { AGENT_ROLE, type AuthContext } from "../access/auth/model.js"
import { lockLiveApiKey } from "../access/auth/api-key.js"
import { attributeChanges } from "../change-feed/feed.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { OWNER_ONLY_SPACES_ENTITLEMENT } from "./principal-space-policy.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { assertEntryDelegationCurrent, delegationRefused, lockEntryDelegation, type EntryDelegation } from "./delegation-grants.js"

const actorBrand: unique symbol = Symbol("verified-write-actor")

type WriteIdentity = {
  readonly tenantId: string
  readonly principalId: string
  /** Internal workload create/upsert only; never copied from public request data. */
  readonly entryDelegation?: { readonly grantId: string; readonly spaceId: string }
  readonly delegation?: {
    readonly grantId: string
    readonly grantVersion: number
    readonly actions: readonly string[]
    readonly spaceIds: readonly string[]
  }
  /**
   * Credential facts. `spaceIds` is a snapshot from this request; the write boundary always follows the row read back
   * with FOR SHARE.
   */
  readonly apiKey?: { readonly keyId: string; readonly spaceIds?: readonly string[] }
  /** Agent principal bound to the key. A team agent has no delegation token, so ownership can only come from here. */
  readonly agentPrincipalId?: string
}

/** Internal request authority. Only the authenticated host adapter constructs this value. */
export type WriteActor = WriteIdentity & {
  readonly [actorBrand]: true
}

export function sealWriteActor(identity: WriteIdentity): WriteActor {
  const delegation = identity.delegation
  const apiKey = identity.apiKey
  return Object.freeze({
    [actorBrand]: true as const,
    tenantId: identity.tenantId,
    principalId: identity.principalId,
    ...(identity.entryDelegation === undefined ? {} : { entryDelegation: Object.freeze({ ...identity.entryDelegation }) }),
    ...(delegation === undefined ? {} : {
      delegation: Object.freeze({
        ...delegation,
        actions: Object.freeze([...delegation.actions]),
        spaceIds: Object.freeze([...delegation.spaceIds]),
      }),
    }),
    ...(apiKey === undefined ? {} : { apiKey: Object.freeze({
      keyId: apiKey.keyId,
      ...(apiKey.spaceIds === undefined ? {} : { spaceIds: Object.freeze([...apiKey.spaceIds]) }),
    }) }),
    ...(identity.agentPrincipalId === undefined ? {} : { agentPrincipalId: identity.agentPrincipalId }),
  })
}

/**
 * Maps a verified identity to a write identity. Delegated actions, the delegated Space and the key's narrowing carry
 * over unchanged.
 */
export function authWriteIdentity(auth: AuthContext): WriteIdentity {
  const grant = auth.delegation
  const key = auth.api_key
  return {
    tenantId: auth.tenant_id,
    principalId: auth.principal_id,
    ...(grant === undefined ? {} : { delegation: {
      grantId: grant.grant_id, grantVersion: grant.grant_version,
      actions: grant.actions, spaceIds: grant.space_ids,
    } }),
    ...(key === undefined ? {} : {
      apiKey: { keyId: key.key_id, ...(key.allowed_space_ids === undefined ? {} : { spaceIds: key.allowed_space_ids }) },
      ...(auth.roles.includes(AGENT_ROLE) ? { agentPrincipalId: auth.principal_id } : {}),
    }),
  }
}

/** Capability, signed action and Space role are separate authorities. */
const operations = {
  "entry:create": { resource: "Entry", capability: "knowledge:write", action: "write", role: "editor" },
  "entry:update": { resource: "Entry", capability: "knowledge:write", action: "write", role: "editor" },
  "entry:delete": { resource: "Entry", capability: "knowledge:manage", action: "manage", role: "owner" },
  // Only for `/v2` file deletion: trash is recoverable, so it requires one level less than `entry:delete`.
  "file:trash": { resource: "Entry", capability: "knowledge:write", action: "write", role: "editor" },
  "source:create": { resource: "Source", capability: "knowledge:manage", action: "manage", role: "editor" },
  "source:update": { resource: "Source", capability: "knowledge:manage", action: "manage", role: "editor" },
  "source:delete": { resource: "Source", capability: "knowledge:manage", action: "manage", role: "owner" },
  "candidate:propose": { resource: "Candidate", capability: "memory:candidate", action: "memory.candidate", role: "editor" },
  "candidate:confirm": { resource: "Candidate", capability: "memory:confirm", action: "memory.confirm", role: "editor" },
  "candidate:reject": { resource: "Candidate", capability: "memory:confirm", action: "memory.confirm", role: "editor" },
} as const

const resources = {
  Entry: { table: "entries", field: "entry_id" },
  Source: { table: "sources", field: "source_id" },
  Candidate: { table: "memory_candidates", field: "candidate_id" },
} as const
type WriteResource = keyof typeof resources

export type WriteOperation = keyof typeof operations
export type WritePolicy = {
  readonly tx: Transaction
  readonly actor: WriteActor
  readonly operation: WriteOperation
  readonly ownerOnly: boolean
  /**
   * Whether an idempotent replay must pass target authorization again. Delegations, restricted principals and narrowed
   * keys are never admitted on an old receipt alone.
   */
  readonly reauthorizeReplay: boolean
  /**
   * The key's narrowing as read back with FOR SHARE in this transaction. Separate from `ownerOnly`: a key never enters
   * owner mode.
   */
  readonly keySpaceIds?: readonly string[]
  readonly entryDelegation?: EntryDelegation
}

export function writeTargetNotFound(operation: WriteOperation): never {
  throw new EngineError("not_found", 404, `${operations[operation].resource} or Space not found`)
}

/** The directory row is authoritative even if authentication predates a policy change. */
export async function beginWriteAuthority(
  tx: Transaction,
  engine: Engine,
  actor: WriteActor,
  operation: WriteOperation,
): Promise<WritePolicy> {
  if (actor.tenantId !== engine.tenant) return writeTargetNotFound(operation)
  await guardTenantLifecycleWrite(tx, actor.tenantId)
  attributeChanges(tx, actor.principalId)
  const principals = await tx.query<{
    readonly capabilities: readonly string[]
    readonly entitlements: readonly string[]
  }>(
    `SELECT capabilities, entitlements FROM principals
      WHERE tenant = $1 AND id = $2 FOR SHARE`,
    [actor.tenantId, actor.principalId],
  )
  const principal = principals.rows[0]
  if (principal === undefined) {
    if (actor.entryDelegation !== undefined) delegationRefused("delegation_scope")
    return writeTargetNotFound(operation)
  }
  const apiKey = actor.apiKey === undefined ? undefined
    : await lockLiveApiKey(tx, actor.tenantId, actor.principalId, actor.apiKey.keyId)
  const delegation = actor.entryDelegation === undefined ? undefined
    : await lockEntryDelegation(tx, actor, actor.entryDelegation.grantId)
  if (delegation !== undefined) {
    if ((operation !== "entry:create" && operation !== "entry:update")
      || !delegation.space_ids.includes(actor.entryDelegation!.spaceId)) delegationRefused("delegation_scope")
    // Early refusal precedes idempotency/identity lookup. The locked Space check below
    // repeats ownership at the actual write boundary, including receipt replays.
    const owned = await tx.query(`SELECT space.id FROM collections AS space
      WHERE space.tenant = $1 AND space.id = $2 AND space.owner_principal_id = $3
        AND space.deleted = FALSE AND space.state = 'active' AND ${publicSpacePredicate("space")}`,
    [actor.tenantId, actor.entryDelegation!.spaceId, actor.principalId])
    if (owned.rows.length !== 1) delegationRefused("delegation_scope")
  }
  const required = operations[operation]
  if (!principal.capabilities.includes(required.capability)) {
    throw new EngineError("forbidden", 403, "Principal lacks the current write capability")
  }
  if (apiKey !== undefined && !apiKey.capabilities.includes(required.capability)) {
    throw new EngineError("forbidden", 403, "API key does not grant the write capability")
  }
  if (actor.delegation !== undefined && !actor.delegation.actions.includes(required.action)) {
    throw new EngineError("forbidden", 403, "Delegation does not authorize this write action")
  }
  const ownerOnly = actor.delegation !== undefined || delegation !== undefined || principal.entitlements.includes(OWNER_ONLY_SPACES_ENTITLEMENT)
  const keySpaceIds = apiKey?.allowed_space_ids ?? undefined
  return {
    tx, actor, operation, ownerOnly,
    reauthorizeReplay: ownerOnly || keySpaceIds !== undefined,
    ...(keySpaceIds === undefined ? {} : { keySpaceIds }),
    ...(delegation === undefined ? {} : { entryDelegation: delegation }),
  }
}

/** Call once with the complete discovered old/destination Space set, before any resource lock. */
export async function lockWriteSpaces(policy: WritePolicy, targets: readonly string[]): Promise<void> {
  const { tx, actor, operation } = policy
  const spaceIds = [...new Set(targets)].sort()
  if (spaceIds.length === 0) return writeTargetNotFound(operation)
  const bound = actor.delegation?.spaceIds ?? policy.keySpaceIds
  const refuseTarget = (): never => policy.entryDelegation === undefined
    ? writeTargetNotFound(operation) : delegationRefused("delegation_scope")
  if (policy.entryDelegation !== undefined && spaceIds.some((id) =>
    id !== actor.entryDelegation?.spaceId || !policy.entryDelegation!.space_ids.includes(id))) return refuseTarget()
  if (bound !== undefined && spaceIds.some((id) => !bound.includes(id))) return writeTargetNotFound(operation)
  const locked = await tx.query<{ readonly id: string }>(
    `SELECT id FROM collections WHERE tenant = $1 AND id = ANY($2::text[])
      ORDER BY id FOR UPDATE`,
    [actor.tenantId, spaceIds],
  )
  if (locked.rows.length !== spaceIds.length) return refuseTarget()
  if (policy.entryDelegation !== undefined) await assertEntryDelegationCurrent(tx, policy.entryDelegation)
  // Read after the locking statement: a writer that we waited for may have changed ACL/owner.
  const spaces = await tx.query<{
    readonly id: string
    readonly access_role: SpaceAccessRole | null
  }>(
    `SELECT space.id, ${spaceAccessRoleExpression("space", "$3")} AS access_role
       FROM collections AS space
      WHERE space.tenant = $1 AND space.id = ANY($2::text[])
        AND space.deleted = FALSE AND space.state = 'active' AND ${publicSpacePredicate("space")}`,
    [actor.tenantId, spaceIds, actor.principalId],
  )
  if (spaces.rows.length !== spaceIds.length) return refuseTarget()
  for (const space of spaces.rows) {
    if (policy.ownerOnly && space.access_role !== "owner") return refuseTarget()
    if (space.access_role === null) return writeTargetNotFound(operation)
    if (space.access_role !== "owner" && (operations[operation].role === "owner" || space.access_role !== "editor")) {
      throw new EngineError("forbidden", 403, "Space role does not authorize this write")
    }
  }
}

/** Legacy writers can own the row before their trigger locks Space. Never wait in that order. */
export async function lockWriteResourceRow<Row>(
  policy: WritePolicy,
  id: string,
  resource: WriteResource = operations[policy.operation].resource,
): Promise<Row | undefined> {
  // Dependency rows keep the operation's memory capability; selecting an Entry lock
  // must not silently substitute Entry write authority or dispatch Candidate as Source.
  const { table, field } = resources[resource]
  try {
    return (await policy.tx.query<Row>(
      `SELECT * FROM ${table} WHERE tenant = $1 AND id = $2 FOR UPDATE NOWAIT`,
      [policy.actor.tenantId, id],
    )).rows[0]
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      throw new EngineError("conflict", 409, `${resource} is busy; retry after the current write completes`, field)
    }
    throw error
  }
}
