import { z } from "zod"

import type { Transaction } from "@mirabase/database"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { developerAccountRolesSql, mcpConnectionRevokeSql } from "../developer-api/account-state.js"
import { requireHostedPorts } from "../hosted-seam/ports.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import {
  AGENT_ROLE,
  API_KEY_ISSUER,
  API_KEY_TOKEN_PREFIX,
  CapabilitySchema,
  generateApiKeyToken,
  hashApiKeyToken,
  lockLiveApiKey,
  type AuthContext,
  type Capability,
  type LiveApiKey,
} from "../access/auth/index.js"
import { unauthorized } from "../access/auth/errors.js"
import { auditGovernanceAttempt, recordGovernanceEvent } from "../access/access-events.js"
import { assertNotSpaceBoundKey } from "./delegation-bounds.js"
import { metadataScopeView, StoredMetadataScopeSchema, type MetadataScopeGroups } from "../entries/entry-metadata.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { scopeEngine, selectVisibleSpaceIds, selectSpaceIdsVisibleToPrincipal } from "../access/tenant-scope.js"
import { assertTenantResourceRoom } from "./usage-counters.js"

export const TENANT_ADMIN_ROLE = "tenant_admin"

/**
 * Length of the key fragment shown in listings: `mb_live_` plus 8 base64url characters. 48 bits avoid collisions within
 * a tenant and identify a leaked key; the rest of the 256-bit token stays unguessable.
 */
const API_KEY_PREFIX_LENGTH = API_KEY_TOKEN_PREFIX.length + 8

export type IssueApiKeyInput = {
  readonly principalId: string
  readonly name: string
  readonly capabilities: readonly Capability[]
  readonly allowedSpaceIds?: readonly string[]
  /**
   * Metadata scope in stored form (`metadataScopeGroups` in `entry-metadata.ts`). Absent means the key is not narrowed
   * by metadata.
   */
  readonly metadataScope?: MetadataScopeGroups
  /** Passed to PostgreSQL as is; never parsed as a JS Date. */
  readonly expiresAt?: string
}

/** Contains no secret, so it is safe in responses and in the idempotency ledger. */
export const ApiKeyViewSchema = z.object({
  id: z.string(),
  principal_id: z.string(),
  name: z.string(),
  prefix: z.string(),
  capabilities: z.array(CapabilitySchema),
  allowed_space_ids: z.array(z.string()).optional(),
  /** Metadata scope in the shape given at issue time (migration 0115). Absent when the key has none. */
  metadata_scope: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  expires_at: z.string().optional(),
  revoked_at: z.string().optional(),
  /** Time of the last API call made with the key, to the minute. Absent until first use. */
  last_used_at: z.string().optional(),
  created_by: z.string(),
  /** The key that issued or rotated this key. Absent for keys issued by an OIDC session or the bootstrap command. */
  issued_by_key_id: z.string().optional(),
  created_at: z.string(),
}).strict()

export type ApiKeyView = Readonly<z.infer<typeof ApiKeyViewSchema>>

/** The plaintext token appears only here; the database stores a hash. Callers must not log it. */
export type IssuedApiKey = ApiKeyView & { readonly token: string }

/**
 * An idempotent replay has no `token`: the plaintext is not stored, in the ledger either, so a lost token can only be
 * rotated.
 */
export type ApiKeyReceipt = ApiKeyView & { readonly token?: string }

type ApiKeyRow = {
  readonly id: string
  readonly principal_id: string
  readonly name: string
  readonly prefix: string
  readonly capabilities: readonly Capability[]
  readonly allowed_space_ids: readonly string[] | null
  readonly metadata_scope: unknown
  readonly expires_text: string | null
  readonly revoked_text: string | null
  readonly last_used_text: string | null
  readonly created_by: string
  readonly issued_by_key_id: string | null
  readonly created_text: string
}

const API_KEY_VIEW_COLUMNS = `id, principal_id, name, prefix, capabilities, allowed_space_ids, metadata_scope,
  ${utcTimestampText("expires_at")} AS expires_text, ${utcTimestampText("revoked_at")} AS revoked_text,
  ${utcTimestampText("last_used_at")} AS last_used_text,
  created_by, issued_by_key_id, ${utcTimestampText("created_at")} AS created_text`

function apiKeyView(row: ApiKeyRow): ApiKeyView {
  return {
    id: row.id,
    principal_id: row.principal_id,
    name: row.name,
    prefix: row.prefix,
    capabilities: [...row.capabilities],
    ...(row.allowed_space_ids === null ? {} : { allowed_space_ids: [...row.allowed_space_ids] }),
    ...(row.metadata_scope === null ? {} : { metadata_scope: metadataScopeView(StoredMetadataScopeSchema.parse(row.metadata_scope)) }),
    ...(row.expires_text === null ? {} : { expires_at: row.expires_text }),
    ...(row.revoked_text === null ? {} : { revoked_at: row.revoked_text }),
    ...(row.last_used_text === null ? {} : { last_used_at: row.last_used_text }),
    created_by: row.created_by,
    ...(row.issued_by_key_id === null ? {} : { issued_by_key_id: row.issued_by_key_id }),
    created_at: row.created_text,
  }
}

function forbiddenIssue(message: string): EngineError {
  return new EngineError("forbidden", 403, message)
}

export type DirectoryFacts = {
  readonly id: string
  readonly roles: readonly string[]
  readonly capabilities: readonly string[]
  /**
   * The principal that created it (migration 0117); NULL is the tenant root. Ignored for people (principals with an
   * account row).
   */
  readonly created_by: string | null
}

export type TenantAdminFacts = {
  /** Capabilities the issuer may grant: its directory row intersected with the key it is using. */
  readonly grantable: readonly string[]
  readonly issuingKey: LiveApiKey | undefined
  /**
   * Whether the key is narrower than its principal (Spaces or capabilities). A narrowed credential cannot act as
   * another principal; see `assertActsForItself`.
   */
  readonly keyNarrowed: boolean
  readonly target: DirectoryFacts | undefined
}

type LockedAdmin = { readonly issuing: DirectoryFacts; readonly target: DirectoryFacts | undefined }

/**
 * Locks the issuer of a governance action, which must currently be a `tenant_admin` in the directory and not an agent.
 *
 * The check reads the directory rows under FOR SHARE in the transaction; `auth` only identifies the caller and is not
 * trusted for permissions. Both principals are locked in one statement in id order, so two opposite governance actions
 * cannot deadlock.
 */
async function lockAdminPrincipals(
  tx: Transaction,
  issuer: AuthContext,
  action: string,
  targetPrincipalId: string | undefined,
  lock: "FOR SHARE" | "FOR NO KEY UPDATE",
): Promise<LockedAdmin> {
  const ids = targetPrincipalId === undefined ? [issuer.principal_id] : [issuer.principal_id, targetPrincipalId]
  const principals = await tx.query<DirectoryFacts>(
    `SELECT id, roles, capabilities, created_by FROM principals
      WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id ${lock}`,
    [issuer.tenant_id, [...new Set(ids)].sort()],
  )
  const issuing = principals.rows.find((row) => row.id === issuer.principal_id)
  if (issuing === undefined || !issuing.roles.includes(TENANT_ADMIN_ROLE) || issuing.roles.includes(AGENT_ROLE)) {
    throw forbiddenIssue(`Only a tenant admin can ${action}`)
  }
  return { issuing, target: principals.rows.find((row) => row.id === targetPrincipalId) }
}

function adminFacts({ issuing, target }: LockedAdmin, issuingKey: LiveApiKey | undefined): TenantAdminFacts {
  const grantable = issuing.capabilities.filter((capability) =>
    issuingKey === undefined || issuingKey.capabilities.includes(capability))
  return {
    grantable,
    issuingKey,
    keyNarrowed: issuingKey !== undefined
      && (issuingKey.allowed_space_ids !== null || issuingKey.metadata_scope !== null || grantable.length < issuing.capabilities.length),
    target,
  }
}

export async function lockTenantAdmin(
  tx: Transaction,
  issuer: AuthContext,
  action: string,
  targetPrincipalId?: string,
  lock: "FOR SHARE" | "FOR NO KEY UPDATE" = "FOR SHARE",
): Promise<TenantAdminFacts> {
  const locked = await lockAdminPrincipals(tx, issuer, action, targetPrincipalId, lock)
  const issuingKey = issuer.api_key === undefined ? undefined
    : await lockLiveApiKey(tx, issuer.tenant_id, issuer.principal_id, issuer.api_key.key_id)
  return adminFacts(locked, issuingKey)
}

type GovernedKey = ApiKeyRow & { readonly live: boolean }

/**
 * Entry point for revoke and rotate: locks the issuing key and the target key FOR UPDATE in one statement, in id order.
 *
 * Do not use `lockTenantAdmin` here: it takes FOR SHARE on the issuing key first, and a key acting on itself, or two
 * keys acting on each other, would deadlock on the upgrade. Requests from one key are serialized as a result. This lock
 * is taken before the idempotency advisory lock; the reverse order would create a lock cycle.
 *
 * After waiting, READ COMMITTED re-evaluates the row, so `live` reflects a committed revoke. An issuing key that is no
 * longer live is a 401; a target key that is no longer live is left to the caller.
 */
async function lockKeyGovernance(
  tx: Transaction,
  issuer: AuthContext,
  action: string,
  keyId: string,
): Promise<TenantAdminFacts & { readonly current: GovernedKey | undefined }> {
  // Reads the principal id without a lock so that both principals can be locked together in id order. The key row is
  // read again under the lock.
  const owner = (await tx.query<{ readonly principal_id: string }>(
    "SELECT principal_id FROM api_keys WHERE tenant = $1 AND id = $2", [issuer.tenant_id, keyId],
  )).rows[0]
  const locked = await lockAdminPrincipals(tx, issuer, action, owner?.principal_id, "FOR SHARE")
  const issuingKeyId = issuer.api_key?.key_id
  const rows = (await tx.query<GovernedKey>(
    `SELECT ${API_KEY_VIEW_COLUMNS},
            revoked_at IS NULL AND (expires_at IS NULL OR expires_at > clock_timestamp()) AS live
       FROM api_keys WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [issuer.tenant_id, issuingKeyId === undefined ? [keyId] : [issuingKeyId, keyId]],
  )).rows
  const issuing = rows.find((row) => row.id === issuingKeyId)
  if (issuingKeyId !== undefined
    && (issuing === undefined || !issuing.live || issuing.principal_id !== issuer.principal_id)) throw unauthorized()
  const issuingKey = issuing === undefined ? undefined : {
    capabilities: issuing.capabilities,
    allowed_space_ids: issuing.allowed_space_ids,
    metadata_scope: issuing.metadata_scope,
    expires_text: issuing.expires_text,
  }
  return { ...adminFacts(locked, issuingKey), current: rows.find((row) => row.id === keyId) }
}

/** Capabilities the key can actually use: those its principal still has. */
function effectiveCapabilities(key: GovernedKey, owner: DirectoryFacts): readonly Capability[] {
  return key.capabilities.filter((capability) => owner.capabilities.includes(capability))
}

/** An issuer that cannot grant every capability of the key can neither obtain its plaintext nor revoke it. */
function assertKeyWithinReach(capabilities: readonly string[], grantable: readonly string[]): void {
  if (capabilities.some((capability) => !grantable.includes(capability))) {
    throw forbiddenIssue("An API key cannot exceed the issuer's capabilities")
  }
}

/**
 * Issuing or transferring a key for another principal means acting as that principal. Only tenant-root authority allows
 * it. A narrowed credential cannot: switching principals would bypass the Space role check and expose an agent's
 * private memories.
 */
function assertActsForItself(keyNarrowed: boolean, issuer: AuthContext, principalId: string): void {
  if (keyNarrowed && principalId !== issuer.principal_id) {
    throw forbiddenIssue("A restricted API key can only act for its own principal")
  }
}

/**
 * What the caller wants to do to the target principal: `act_as` obtains a credential that acts as it (issue or rotate a
 * key), `govern` changes its capabilities, `revoke` revokes its keys.
 */
export type PrincipalAction = "act_as" | "govern" | "revoke"

/**
 * The single authority check for governance actions aimed at a principal or its keys (issue, rotate, revoke, change
 * capabilities). Authority follows ownership of the principal. New actions of this kind must call it instead of
 * checking in the route.
 *
 * Ownership: a person (has a `developer_accounts` row) owns themselves. Any other principal (agent, end user without an
 * account) belongs to the principal that created it (`principals.created_by`, migration 0117); NULL is the tenant root.
 *
 * Rules:
 * - A caller may do anything to its own principal (narrowed keys are further limited by `assertActsForItself`).
 * - The tenant root may do anything: the team Owner, or a `tenant_admin` without an account row.
 * - A removed member may do nothing, even if the principal still has `tenant_admin`.
 * - Nobody may issue a key for, rotate into or change the capabilities of a removed member; revoking stays allowed.
 * - An Admin is refused for any target with `tenant_admin` (Owner, other Admins, the root principal), including
 *   revoking their keys.
 * - An Admin cannot act as another person (issue or rotate a key), but may change a Member's capabilities and revoke a
 *   Member's keys.
 * - An Admin may act on an agent or end user only if the Admin created it. Otherwise an Admin could issue a key for the
 *   Owner's agent and read the Owner's private Spaces.
 *
 * Account rows are not locked: the principal row is already locked in this transaction, and a role change must update
 * its `roles`, so it waits on that lock.
 */
export async function assertPrincipalAuthority(
  tx: Transaction,
  issuer: AuthContext,
  target: DirectoryFacts,
  action: PrincipalAction,
): Promise<void> {
  if (target.id === issuer.principal_id) return
  const accounts = (await tx.query<{ readonly principal_id: string; readonly role: string; readonly status: string }>(
    developerAccountRolesSql(),
    [issuer.tenant_id, [issuer.principal_id, target.id]],
  )).rows
  const own = accounts.find((row) => row.principal_id === issuer.principal_id)
  // A removed member's principal stays in the directory (what they wrote keeps its author), but nobody may hand it a
  // credential or capabilities again: removal revoked them in one transaction, and a key
  // issued afterwards would undo that. Revoking a key it still has stays allowed.
  if (action !== "revoke" && accounts.some((row) => row.principal_id === target.id && row.status === "removed")) {
    throw forbiddenIssue("A removed team member cannot be given API keys or capabilities")
  }
  if (own === undefined) return
  if (own.status === "removed") throw forbiddenIssue("A removed team member cannot manage principals or API keys")
  if (own.role === "owner") return
  if (target.roles.includes(TENANT_ADMIN_ROLE)) {
    throw forbiddenIssue("A team admin cannot act for or change a principal with equal or greater authority")
  }
  if (accounts.some((row) => row.principal_id === target.id)) {
    if (action === "act_as") throw forbiddenIssue("A team admin cannot issue API keys for another team member")
    return
  }
  if (target.created_by !== issuer.principal_id) {
    throw forbiddenIssue("A team admin can only manage the agents and end users they created")
  }
}

/**
 * Inserts a key row and its identity row. Performs no permission check; that is the caller's job. `developer-bootstrap`
 * uses it too.
 */
export async function insertApiKey(
  tx: Transaction,
  input: IssueApiKeyInput & {
    readonly tenantId: string
    readonly createdBy: string
    readonly issuedByKeyId?: string | undefined
  },
): Promise<IssuedApiKey> {
  const id = newId("key")
  const token = generateApiKeyToken()
  const prefix = token.slice(0, API_KEY_PREFIX_LENGTH)
  const row = (await tx.query<ApiKeyRow>(
    `INSERT INTO api_keys (tenant, id, principal_id, name, prefix, secret_hash, capabilities,
                           allowed_space_ids, expires_at, created_by, issued_by_key_id, metadata_scope)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::text[], $9::timestamptz, $10, $11, $12::jsonb)
     RETURNING ${API_KEY_VIEW_COLUMNS}`,
    [input.tenantId, id, input.principalId, input.name, prefix, hashApiKeyToken(token),
      input.capabilities, input.allowedSpaceIds ?? null, input.expiresAt ?? null, input.createdBy,
      input.issuedByKeyId ?? null,
      input.metadataScope === undefined ? null : JSON.stringify(input.metadataScope)],
  )).rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "API key insert returned no row")
  await tx.query(
    "INSERT INTO principal_identities (issuer, subject, principal_id) VALUES ($1, $2, $3)",
    [API_KEY_ISSUER, id, input.principalId],
  )
  return { ...apiKeyView(row), token }
}

/** SQLSTATE codes for timestamps that pass zod but PostgreSQL rejects, such as an out-of-range offset or year. */
const INVALID_TIMESTAMP_CODES: ReadonlySet<unknown> = new Set(["22007", "22008", "22009"])

async function assertFutureExpiry(tx: Transaction, expiresAt: string | undefined): Promise<void> {
  if (expiresAt === undefined) return
  const invalid = () => new EngineError("validation_error", 422, "expires_at must be in the future", "expires_at")
  try {
    const row = (await tx.query<{ readonly future: boolean }>(
      "SELECT $1::timestamptz > clock_timestamp() AS future", [expiresAt],
    )).rows[0]
    if (row?.future !== true) throw invalid()
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && INVALID_TIMESTAMP_CODES.has(error.code)) {
      throw invalid()
    }
    throw error
  }
}

/** A key that expires cannot issue a key that outlives it. Compared in SQL; never parsed as a JS Date. */
async function assertExpiresWithinIssuer(
  tx: Transaction,
  issuingKey: LiveApiKey | undefined,
  expiresAt: string | undefined,
): Promise<void> {
  const limit = issuingKey?.expires_text ?? undefined
  if (limit === undefined) return
  const exceeds = () => forbiddenIssue("An API key cannot outlive the key that issues it")
  if (expiresAt === undefined) throw exceeds()
  const row = (await tx.query<{ readonly within: boolean }>(
    "SELECT $1::timestamptz <= $2::timestamptz AS within", [expiresAt, limit],
  )).rows[0]
  if (row?.within !== true) throw exceeds()
}

async function issueInTransaction(
  tx: Transaction,
  scoped: Engine,
  issuer: AuthContext,
  input: IssueApiKeyInput,
  idempotencyKey: string | undefined,
  limits: DeveloperApiLimits | undefined,
): Promise<ApiKeyReceipt> {
  assertNotManagedIssuer(issuer)
  await guardTenantLifecycleWrite(tx, issuer.tenant_id)
  const { grantable, issuingKey, keyNarrowed, target } = await lockTenantAdmin(tx, issuer, "issue API keys", input.principalId)
  const capabilities = [...new Set(input.capabilities)]
  const allowedSpaceIds = input.allowedSpaceIds === undefined ? undefined : [...new Set(input.allowedSpaceIds)]
  const decision = await beginOptionalIdempotentCommand(tx, {
    auth: issuer,
    key: idempotencyKey,
    operation: "v2:api-key:create",
    input: { principal_id: input.principalId, name: input.name, capabilities: capabilities.toSorted(),
      allowed_space_ids: allowedSpaceIds?.toSorted() ?? null, expires_at: input.expiresAt ?? null,
      // Omitted when there is no scope: existing idempotency records were hashed without it.
      ...(input.metadataScope === undefined ? {} : { metadata_scope: input.metadataScope }) },
    responseSchema: ApiKeyViewSchema,
  })
  if (decision?.kind === "replay") return decision.body
  // Prepaid tokens: a key with a token limit cannot issue keys, or it could issue itself one without a limit.
  if (limits?.prepaidBilling === true && issuer.api_key !== undefined) await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.assertKeyMayIssueKeys(tx, issuer.tenant_id, issuer.api_key.key_id)
  // A key with a metadata scope cannot issue keys: there is no simple containment test to prove the new scope is not
  // wider.
  // The route allowlist already blocks this; this is the second check.
  if (issuingKey !== undefined && issuingKey.metadata_scope !== null) {
    throw forbiddenIssue("An API key with a metadata scope cannot issue API keys")
  }
  // Checked before the 404 so a narrowed key cannot probe whether a principal exists.
  assertActsForItself(keyNarrowed, issuer, input.principalId)
  if (target === undefined) throw new EngineError("not_found", 404, "Principal not found", "principal_id")
  await assertPrincipalAuthority(tx, issuer, target, "act_as")

  assertKeyWithinReach(capabilities, grantable)
  if (capabilities.some((capability) => !target.capabilities.includes(capability))) {
    throw forbiddenIssue("An API key cannot exceed its principal's capabilities")
  }
  if (allowedSpaceIds?.length === 0) {
    throw new EngineError("validation_error", 422, "allowed_space_ids must not be empty", "allowed_space_ids")
  }
  const issuerBound = issuingKey?.allowed_space_ids ?? undefined
  if (issuerBound !== undefined
    && (allowedSpaceIds === undefined || allowedSpaceIds.some((id) => !issuerBound.includes(id)))) {
    throw forbiddenIssue("An API key cannot exceed the issuer's Spaces")
  }
  if (allowedSpaceIds !== undefined) {
    // Spaces visible to the issuer or to the key's principal. With the issuer alone, an admin could not narrow an end
    // user's key to that user's own Spaces, because the admin is not a member of them. This reveals nothing new: the
    // admin can already issue an unnarrowed key for the principal. If the issuer's own key is narrowed, the scope is
    // already limited to its Spaces above.
    const visible = [
      ...await selectVisibleSpaceIds(tx, issuer, allowedSpaceIds),
      ...(input.principalId === issuer.principal_id ? []
        : await selectSpaceIdsVisibleToPrincipal(tx, issuer.tenant_id, input.principalId, allowedSpaceIds)),
    ]
    // The index refers to the caller's array; deduplication does not shift it. Individual GETs give the same answer, so
    // nothing extra is revealed.
    const missing = (input.allowedSpaceIds ?? []).findIndex((id) => !visible.includes(id))
    if (missing !== -1) throw new EngineError("not_found", 404, "Space not found", `allowed_space_ids[${String(missing)}]`)
  }
  await assertFutureExpiry(tx, input.expiresAt)
  await assertExpiresWithinIssuer(tx, issuingKey, input.expiresAt)

  // Rotation (one for one) and `developer-bootstrap` (a new tenant) skip this check.
  if (limits !== undefined) await assertTenantResourceRoom(tx, limits, issuer.tenant_id, limits.mcpOAuth === true ? "static_api_keys" : "api_keys")
  const issued = await insertApiKey(tx, {
    ...input, tenantId: issuer.tenant_id, createdBy: issuer.principal_id, capabilities,
    issuedByKeyId: issuer.api_key?.key_id,
    ...(allowedSpaceIds === undefined ? {} : { allowedSpaceIds }),
  })
  await recordGovernanceEvent(tx, scoped, issuer, { action: "api_key.issue", resourceKind: "api_key", resourceId: issued.id })
  const { token, ...view } = issued
  await completeOptionalIdempotentCommand({ tx, decision, status: 201, body: view })
  return { ...view, token }
}

/**
 * Issues an API key. Only a `tenant_admin` can issue, an agent cannot issue for itself, and a key is never wider than
 * its issuer.
 *
 * All checks read current rows in one transaction: the issuer's roles and capabilities come from the directory row
 * under FOR SHARE, intersected with the issuing key when there is one. `auth` only identifies the caller and is not
 * trusted for permissions.
 */
export async function issueApiKey(engine: Engine, issuer: AuthContext, input: IssueApiKeyInput): Promise<IssuedApiKey> {
  const receipt = await issueApiKeyCommand(engine, issuer, input, undefined)
  if (receipt.token === undefined) throw new EngineError("internal_error", 500, "API key issue returned no token")
  return { ...receipt, token: receipt.token }
}

/**
 * Issues a key under an idempotency key. A replay returns the same key's metadata without `token`; see `ApiKeyReceipt`.
 */
export async function issueApiKeyCommand(
  engine: Engine,
  issuer: AuthContext,
  input: IssueApiKeyInput,
  idempotencyKey: string | undefined,
  limits?: DeveloperApiLimits,
): Promise<ApiKeyReceipt> {
  const scoped = scopeEngine(engine, issuer)
  return auditGovernanceAttempt(scoped, issuer, { action: "api_key.issue", resourceKind: "api_key" }, () =>
    scoped.db.transaction((tx) => issueInTransaction(tx, scoped, issuer, input, idempotencyKey, limits)))
}

/**
 * Revokes a key. The row lock conflicts with the `FOR SHARE` taken by write transactions: once this transaction
 * commits, a write made with the key has either committed or can never commit (see `lockLiveApiKey`). Revoking a
 * revoked key is idempotent and returns false.
 *
 * Narrowed keys cannot revoke: they are narrowed to some Spaces, while this can touch any key in the tenant. An issuer
 * that cannot grant the target key's capabilities cannot revoke it either, or a read-only key could revoke the root
 * key.
 *
 * An admin's key may revoke itself regardless of both rules: it affects no other key and is the last step of replacing
 * a key, since a key cannot rotate itself (see `rotateInTransaction`). Keys of non-admin principals are still revoked
 * by an admin.
 */
export async function revokeApiKey(engine: Engine, issuer: AuthContext, keyId: string): Promise<boolean> {
  const scoped = scopeEngine(engine, issuer)
  const attempt = { action: "api_key.revoke", resourceKind: "api_key", resourceId: keyId } as const
  return auditGovernanceAttempt(scoped, issuer, attempt, async () => {
    if (keyId !== issuer.api_key?.key_id) assertNotSpaceBoundKey(issuer, "revoke an API key")
    return scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, issuer.tenant_id)
      const { current, grantable, target } = await lockKeyGovernance(tx, issuer, "revoke API keys", keyId)
      if (current === undefined || target === undefined) throw new EngineError("not_found", 404, "API key not found", "key_id")
      if (current.revoked_text !== null) return false
      if (keyId !== issuer.api_key?.key_id) {
        assertKeyWithinReach(effectiveCapabilities(current, target), grantable)
        // Revoking another principal's key follows ownership too: an Admin cannot revoke keys of the Owner, of other
        // Admins, or of agents created by others.
        await assertPrincipalAuthority(tx, issuer, target, "revoke")
      }
      await tx.query("UPDATE api_keys SET revoked_at = clock_timestamp() WHERE tenant = $1 AND id = $2", [issuer.tenant_id, keyId])
      // Revoking the key of an MCP connection disconnects it: the grant and its issued tokens are revoked in the same
      // transaction, or the grant would stay live and the same client would get a 409 on reconnect. Static keys skip
      // this.
      if (isManagedKey(current)) {
        await tx.query(
          mcpConnectionRevokeSql(),
          [issuer.tenant_id, keyId],
        )
      }
      await recordGovernanceEvent(tx, scoped, issuer, attempt)
      return true
    })
  })
}

/**
 * Keys of MCP connections (`kind = 'oauth'`) cannot issue keys or be rotated: they have no usable plaintext, and
 * rotation would mint a static `mb_live_` secret for the connection. They can be listed, limited and revoked. Their
 * `prefix` is `mcp_oauth` (written by `mcp-oauth/store.ts`) while static keys always start with `mb_live_`, so the
 * prefix identifies them.
 */
function isManagedKey(row: { readonly prefix: string }): boolean {
  return !row.prefix.startsWith(API_KEY_TOKEN_PREFIX)
}

function assertNotManagedIssuer(issuer: AuthContext): void {
  if (issuer.api_key?.oauth !== undefined) throw forbiddenIssue("An MCP connection cannot issue or rotate API keys")
}

async function rotateInTransaction(
  tx: Transaction,
  scoped: Engine,
  issuer: AuthContext,
  keyId: string,
  idempotencyKey: string | undefined,
  limits: DeveloperApiLimits | undefined,
): Promise<ApiKeyReceipt> {
  assertNotManagedIssuer(issuer)
  await guardTenantLifecycleWrite(tx, issuer.tenant_id)
  // Conflicts with the FOR SHARE of write transactions, as revoke does. A second rotation waits on this lock and then
  // sees the key revoked.
  const { current, grantable, issuingKey, keyNarrowed, target } =
    await lockKeyGovernance(tx, issuer, "rotate API keys", keyId)
  const decision = await beginOptionalIdempotentCommand(tx, {
    auth: issuer,
    key: idempotencyKey,
    operation: "v2:api-key:rotate",
    input: { key_id: keyId },
    responseSchema: ApiKeyViewSchema,
  })
  if (decision?.kind === "replay") return decision.body
  if (current === undefined || target === undefined) throw new EngineError("not_found", 404, "API key not found", "key_id")
  // Rotation has no overlap period and returns the plaintext once. If a key rotated itself and the response were lost,
  // the old key would be revoked and the new one unknown; for a tenant's only root key that locks the tenant out for
  // good. Issuing first and revoking afterwards has no such window.
  if (keyId === issuer.api_key?.key_id) {
    throw new EngineError("self_rotation_not_allowed", 409, "An API key cannot rotate itself: issue a new key, switch to it, then revoke this one", "key_id")
  }
  if (!current.live) {
    throw new EngineError("api_key_not_live", 409, "A revoked or expired API key cannot be rotated", "key_id")
  }
  if (isManagedKey(current)) {
    throw new EngineError("managed_key", 409, "This key belongs to an MCP connection: it cannot be rotated. Revoke it, or manage the connection in the console", "key_id")
  }
  // Rotation returns the new key's plaintext, so a key with a token limit cannot rotate either.
  const prepaid = limits?.prepaidBilling === true
  if (prepaid && issuer.api_key !== undefined) await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.assertKeyMayIssueKeys(tx, issuer.tenant_id, issuer.api_key.key_id)
  assertActsForItself(keyNarrowed, issuer, current.principal_id)
  // Rotation yields a credential that acts as the principal, as issuing does.
  await assertPrincipalAuthority(tx, issuer, target, "act_as")
  // The principal's capabilities may have been narrowed since; the new key does not carry the excess. Spaces are not
  // rechecked: rotation is no wider than issuing an unnarrowed key, and the list may contain deleted Spaces. Expiry is
  // checked: the new key keeps the old expiry, or a short-lived key could be rotated into a long-lived one.
  const capabilities = effectiveCapabilities(current, target)
  assertKeyWithinReach(capabilities, grantable)
  await assertExpiresWithinIssuer(tx, issuingKey, current.expires_text ?? undefined)
  await tx.query("UPDATE api_keys SET revoked_at = clock_timestamp() WHERE tenant = $1 AND id = $2", [issuer.tenant_id, keyId])
  const issued = await insertApiKey(tx, {
    tenantId: issuer.tenant_id,
    createdBy: issuer.principal_id,
    issuedByKeyId: issuer.api_key?.key_id,
    principalId: current.principal_id,
    name: current.name,
    capabilities,
    ...(current.allowed_space_ids === null ? {} : { allowedSpaceIds: current.allowed_space_ids }),
    // Do not remove: without it rotation would turn a key with a metadata scope into an unscoped one.
    ...(current.metadata_scope === null ? {} : { metadataScope: StoredMetadataScopeSchema.parse(current.metadata_scope) }),
    ...(current.expires_text === null ? {} : { expiresAt: current.expires_text }),
  })
  // Prepaid tokens: the new key inherits the old key's limit and usage, so rotation does not reset them.
  if (prepaid) await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.carryKeyLimitOnRotation(tx, issuer.tenant_id, { fromKeyId: keyId, toKeyId: issued.id, actor: `principal:${issuer.principal_id}` })
  await recordGovernanceEvent(tx, scoped, issuer, { action: "api_key.revoke", resourceKind: "api_key", resourceId: keyId })
  await recordGovernanceEvent(tx, scoped, issuer, { action: "api_key.issue", resourceKind: "api_key", resourceId: issued.id })
  const { token, ...view } = issued
  await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: view })
  return { ...view, token }
}

/**
 * Replaces a key with a new one of the same scope and revokes the old one in the same transaction. There is no overlap
 * period, so revocation is as strict as a plain revoke.
 */
export async function rotateApiKey(
  engine: Engine,
  issuer: AuthContext,
  keyId: string,
  idempotencyKey: string | undefined,
  limits?: DeveloperApiLimits,
): Promise<ApiKeyReceipt> {
  const scoped = scopeEngine(engine, issuer)
  const attempt = { action: "api_key.rotate", resourceKind: "api_key", resourceId: keyId } as const
  return auditGovernanceAttempt(scoped, issuer, attempt, async () => {
    assertNotSpaceBoundKey(issuer, "rotate an API key")
    return scoped.db.transaction((tx) => rotateInTransaction(tx, scoped, issuer, keyId, idempotencyKey, limits))
  })
}

/**
 * Who may change a key's token limit: exactly who may revoke it, and only while the key is live. An Admin cannot cap (or lift the cap of) the
 * Owner's keys, another Admin's or an Agent someone else created; nobody can reach a key wider than what they may grant.
 * Locks the key row like revoke (the caller then takes the billing lock: key row first, as every write does). Runs in the
 * caller's transaction.
 */
export async function assertKeyLimitAuthority(tx: Transaction, issuer: AuthContext, keyId: string): Promise<void> {
  assertNotSpaceBoundKey(issuer, "change a token limit")
  await guardTenantLifecycleWrite(tx, issuer.tenant_id)
  const { current, grantable, target } = await lockKeyGovernance(tx, issuer, "change token limits", keyId)
  if (current === undefined || target === undefined) throw new EngineError("not_found", 404, "API key not found", "key_id")
  assertKeyWithinReach(effectiveCapabilities(current, target), grantable)
  await assertPrincipalAuthority(tx, issuer, target, "revoke")
  // nobody can change it. A rotated key's limit lives on the key that replaced it.
  if (!current.live) {
    throw new EngineError(
      "token_limit_frozen", 409,
      "A revoked, expired or rotated-away API key keeps its token limit; change the limit on the live key that replaced it",
      "key_id",
    )
  }
}

/** Tenant-level access check, the same as for `GET /v2/audit/events`. */
export function assertTenantAdminReader(auth: AuthContext, action: string): void {
  assertNotSpaceBoundKey(auth, action)
  if (!auth.roles.includes(TENANT_ADMIN_ROLE)) throw forbiddenIssue(`Only a tenant admin can ${action}`)
}

async function selectApiKey(engine: Engine, auth: AuthContext, keyId: string): Promise<ApiKeyView | undefined> {
  const row = (await scopeEngine(engine, auth).db.query<ApiKeyRow>(
    `SELECT ${API_KEY_VIEW_COLUMNS} FROM api_keys WHERE tenant = $1 AND id = $2`,
    [auth.tenant_id, keyId],
  )).rows[0]
  return row === undefined ? undefined : apiKeyView(row)
}

export async function readApiKey(engine: Engine, auth: AuthContext, keyId: string): Promise<ApiKeyView> {
  assertTenantAdminReader(auth, "read API keys")
  const view = await selectApiKey(engine, auth, keyId)
  if (view === undefined) throw new EngineError("not_found", 404, "API key not found", "key_id")
  return view
}

export type ApiKeyPageQuery = { readonly limit: number; readonly cursor?: string }

export async function listApiKeys(engine: Engine, auth: AuthContext, query: ApiKeyPageQuery) {
  assertTenantAdminReader(auth, "read API keys")
  const params: unknown[] = [auth.tenant_id]
  const cursor = query.cursor === undefined ? "" : ` AND id > $${params.push(query.cursor)}`
  const rows = (await scopeEngine(engine, auth).db.query<ApiKeyRow>(
    `SELECT ${API_KEY_VIEW_COLUMNS} FROM api_keys
      WHERE tenant = $1${cursor} ORDER BY id LIMIT $${params.push(query.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(apiKeyView),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: last.id } : {}),
  }
}

/** For `whoami`: reads the key the caller is using. Requires no capability. */
export function readOwnApiKey(engine: Engine, auth: AuthContext, keyId: string): Promise<ApiKeyView | undefined> {
  return selectApiKey(engine, auth, keyId)
}
