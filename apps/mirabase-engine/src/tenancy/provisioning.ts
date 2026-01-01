import { createHash } from "node:crypto"

import { z } from "zod"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { CAPABILITIES, type Capability } from "../access/auth/model.js"
import { parseIdempotencyKey } from "../requests/idempotency-key.js"
import type { Db, Transaction } from "@mirabase/database"
import { bindDbToScope, runAcrossAllTenants } from "@mirabase/database"
import { EngineError } from "../engine-error.js"
import type { Engine } from "../engine.js"
import { newId } from "../ids.js"
import { OWNER_ONLY_SPACES_ENTITLEMENT } from "../authority/principal-space-policy.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"

/**
 * Principal provisioning port. A host application calls it from its sign-up or subscription flow to register a verified
 * external identity in the identity directory.
 *
 * Callers go through this port instead of writing the tables: the shape of `principals` and `principal_identities` (two
 * tables, the `(issuer, subject)` primary key, capability values fixed by a CHECK) is designed for changing identity
 * providers (see migration 0029) and must not be duplicated elsewhere.
 *
 * Invariants:
 *
 * 1. Every operation is idempotent. Provisioning is retried, and a second call must return the same `principal_id`, not
 *    a 23505.
 * 2. Cross-tenant scope. The tables have RLS, and these operations are what determines the tenant, so they cannot run
 *    under the request's current scope.
 * 3. An external identity is never re-pointed to another principal. That would be identity hijacking: whoever holds
 *    `(issuer, subject)` could take over someone else's ACLs. Revoke first to change it.
 */
export type ProvisionPrincipalInput = {
  readonly issuer: string
  readonly subject: string
  readonly tenantId: string
  readonly roles?: readonly string[]
  readonly entitlements?: readonly string[]
  readonly capabilities?: readonly Capability[]
}

export type ProvisionedPrincipal = {
  readonly principalId: string
  readonly tenantId: string
  readonly capabilities: readonly Capability[]
  /**
   * `created` means newly created; `existing` means an idempotent hit. Callers use it to decide on side effects such as
   * a welcome email.
   */
  readonly outcome: "created" | "existing"
}

export type ProvisionedLibrary = {
  readonly libraryId: string
  readonly outcome: "created" | "existing"
}

export type ProvisionAccountInput = {
  readonly issuer: string
  readonly subject: string
  readonly tenantId: string
  readonly defaultSpaceName: string
  readonly idempotencyKey: string | undefined
}

export type ProvisionedDefaultSpace = {
  readonly space_id: string
  readonly name: string
  readonly description?: string | undefined
  readonly is_default: true
  readonly access_role: "owner"
  readonly state: "active"
  readonly revision: number
  readonly created_at: string
  readonly updated_at: string
}

export type ProvisionedAccount = {
  readonly operation: "account.ensure"
  readonly outcome: "created" | "existing"
  readonly principal: {
    readonly principal_id: string
    readonly tenant_id: string
  }
  readonly default_space: ProvisionedDefaultSpace
}

export type MirabaseProvisioningPort = {
  /** Atomic remote account-opening command. The HTTP boundary is its only cross-repository caller. */
  ensureAccount(input: ProvisionAccountInput): Promise<ProvisionedAccount>
  /** Existing trusted account binding only; never creates an identity or restores capabilities. */
  restrictAccountSpaces(input: RestrictAccountSpacesInput): Promise<RestrictedAccountSpaces>
  ensurePrincipal(input: ProvisionPrincipalInput): Promise<ProvisionedPrincipal>
  ensureDefaultLibrary(input: {
    readonly tenantId: string
    readonly principalId: string
    readonly name: string
  }): Promise<ProvisionedLibrary>
  setCapabilities(input: {
    readonly principalId: string
    readonly capabilities: readonly Capability[]
  }): Promise<readonly Capability[]>
  /**
   * Revokes an external identity. The principal is kept: ACLs, libraries and entries reference `principal_id`.
   * Revocation means this identity can no longer sign in as the principal.
   */
  revokeIdentity(input: { readonly issuer: string; readonly subject: string }): Promise<boolean>
}

export type RestrictAccountSpacesInput = {
  readonly issuer: string
  readonly subject: string
  readonly tenantId: string
  readonly expectedPrincipalId: string
}

export type RestrictedAccountSpaces = {
  readonly principalId: string
  readonly outcome: "applied" | "already_restricted"
}

const CAPABILITY_SET = new Set<string>(CAPABILITIES)
const OWNER_CAPABILITIES = [...CAPABILITIES] as readonly Capability[]

const ProvisionedAccountSchema = z.object({
  operation: z.literal("account.ensure"),
  outcome: z.enum(["created", "existing"]),
  principal: z.object({
    principal_id: z.string().min(1),
    tenant_id: z.string().min(1),
  }).strict(),
  default_space: z.object({
    space_id: z.string().min(1),
    name: z.string(),
    description: z.string().optional(),
    is_default: z.literal(true),
    access_role: z.literal("owner"),
    state: z.literal("active"),
    revision: z.number().int().positive(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  }).strict(),
}).strict()

const StoredProvisionedAccountSchema = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  account: ProvisionedAccountSchema,
}).strict()

function assertCapabilities(capabilities: readonly string[]): readonly Capability[] {
  const unknown = capabilities.filter((capability) => !CAPABILITY_SET.has(capability))
  if (unknown.length > 0) {
    // Rejected here instead of by the database CHECK, whose error is 23514 with a constraint name; the caller needs to
    // know which word is wrong.
    throw new EngineError(
      "invalid_request",
      422,
      `unknown capability ${unknown.join(", ")}; valid values are ${CAPABILITIES.join(" / ")}`,
      "capabilities",
    )
  }
  return [...new Set(capabilities)] as Capability[]
}

/**
 * These writes use a cross-tenant handle, as the queries in `pg-directory.ts` do: the directory maps identities to
 * tenants and cannot know the tenant beforehand.
 */
function directoryDb(engine: Engine): Db {
  // This wrapper must establish the cross-tenant scope *outside* the Engine's
  // tenant-bound Db. A second bindDbToScope would be nested inside that binding,
  // see an existing scope, and correctly yield to it -- which would leave a
  // remote tenant provisioning request trapped in the process tenant.
  const across = <T>(work: () => Promise<T>): Promise<T> =>
    runAcrossAllTenants("principal-provisioning", work)
  return {
    query: (sql, params) => across(() => engine.db.query(sql, params)),
    exec: (sql) => across(() => engine.db.exec(sql)),
    transaction: (callback) => across(() => engine.db.transaction(callback)),
    close: () => engine.db.close(),
  }
}

type DefaultSpaceRow = {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly is_default: true
  readonly state: "active"
  readonly revision: number
  readonly created_at: string | Date
  readonly updated_at: string | Date
}

type EnsuredDefaultSpace = {
  readonly space: ProvisionedDefaultSpace
  readonly outcome: "created" | "existing"
}

function defaultSpaceView(row: DefaultSpaceRow): ProvisionedDefaultSpace {
  return {
    space_id: row.id,
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    is_default: true,
    access_role: "owner",
    state: "active",
    revision: row.revision,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  }
}

export async function ensureDefaultSpaceRecord(
  tx: Transaction,
  input: { readonly tenantId: string; readonly principalId: string; readonly name: string },
): Promise<EnsuredDefaultSpace> {
  const libraryId = newId("col")
  const inserted = await tx.query<DefaultSpaceRow>(
    `INSERT INTO collections (
       id, tenant, name, owner_principal_id, is_default, state, revision, metadata
     )
     VALUES ($1, $2, $3, $4, TRUE, 'active', 1, '{}'::jsonb)
     ON CONFLICT (tenant, owner_principal_id)
       WHERE owner_principal_id IS NOT NULL AND is_default AND state = 'active'
     DO NOTHING
     RETURNING id, name, description, is_default, state, revision, created_at, updated_at`,
    [libraryId, input.tenantId, input.name, input.principalId],
  )
  const created = inserted.rows[0]
  if (created !== undefined) return { space: defaultSpaceView(created), outcome: "created" }

  const existing = await tx.query<DefaultSpaceRow>(
    `SELECT id, name, description, is_default, state, revision, created_at, updated_at
       FROM collections
      WHERE tenant = $1
        AND owner_principal_id = $2
        AND is_default
        AND state = 'active'
        AND deleted = FALSE`,
    [input.tenantId, input.principalId],
  )
  const found = existing.rows[0]
  if (found === undefined) {
    throw new EngineError("internal_error", 500, "the winning default Space row cannot be read back after a conflict")
  }
  return { space: defaultSpaceView(found), outcome: "existing" }
}

async function ensureDefaultSpace(
  tx: Transaction,
  input: { readonly tenantId: string; readonly principalId: string; readonly name: string },
): Promise<ProvisionedLibrary> {
  const result = await ensureDefaultSpaceRecord(tx, input)
  return { libraryId: result.space.space_id, outcome: result.outcome }
}

function identityConflict(field: string): EngineError {
  return new EngineError(
    "account_identity_conflict",
    409,
    "external identity is already bound to a principal in another tenant",
    field,
  )
}

async function ensurePrincipalInTransaction(
  tx: Transaction,
  input: ProvisionPrincipalInput,
  capabilities: readonly Capability[],
  tenantField = "tenantId",
): Promise<ProvisionedPrincipal> {
  const existing = await tx.query<{ readonly principal_id: string; readonly tenant: string }>(
    `SELECT pi.principal_id, p.tenant
       FROM principal_identities AS pi
       JOIN principals AS p ON p.id = pi.principal_id
      WHERE pi.issuer = $1 AND pi.subject = $2`,
    [input.issuer, input.subject],
  )
  const found = existing.rows[0]
  if (found !== undefined) {
    if (found.tenant !== input.tenantId) throw identityConflict(tenantField)
    const current = await tx.query<{ readonly capabilities: readonly string[] }>(
      "SELECT capabilities FROM principals WHERE id = $1",
      [found.principal_id],
    )
    return {
      principalId: found.principal_id,
      tenantId: found.tenant,
      capabilities: (current.rows[0]?.capabilities ?? []) as Capability[],
      outcome: "existing",
    }
  }

  const principalId = newId("prn")
  await tx.query(
    `INSERT INTO principals (id, tenant, roles, entitlements, capabilities)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      principalId,
      input.tenantId,
      [...(input.roles ?? ["member"])],
      [...(input.entitlements ?? [])],
      [...capabilities],
    ],
  )
  const inserted = await tx.query<{ readonly principal_id: string }>(
    `INSERT INTO principal_identities (issuer, subject, principal_id)
     VALUES ($1, $2, $3)
     ON CONFLICT ON CONSTRAINT principal_identities_pkey DO NOTHING
     RETURNING principal_id`,
    [input.issuer, input.subject, principalId],
  )
  if (inserted.rows[0] !== undefined) {
    return {
      principalId,
      tenantId: input.tenantId,
      capabilities,
      outcome: "created",
    }
  }

  await tx.query("DELETE FROM principals WHERE id = $1", [principalId])
  const winner = await tx.query<{
    readonly principal_id: string
    readonly tenant: string
    readonly capabilities: readonly string[]
  }>(
    `SELECT pi.principal_id, p.tenant, p.capabilities
       FROM principal_identities AS pi
       JOIN principals AS p ON p.id = pi.principal_id
      WHERE pi.issuer = $1 AND pi.subject = $2`,
    [input.issuer, input.subject],
  )
  const row = winner.rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "identity winner could not be re-read")
  if (row.tenant !== input.tenantId) throw identityConflict(tenantField)
  return {
    principalId: row.principal_id,
    tenantId: row.tenant,
    capabilities: row.capabilities as Capability[],
    outcome: "existing",
  }
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex")
}

function accountBindingConflict(): EngineError {
  return new EngineError(
    "account_identity_conflict", 409,
    "account identity no longer matches the expected principal and tenant", "subject",
  )
}

/** Caller already holds lifecycle and identity-command fences. Lock binding before principal. */
async function restrictBoundAccount(
  tx: Transaction,
  input: RestrictAccountSpacesInput,
): Promise<RestrictedAccountSpaces> {
  const identity = (await tx.query<{ readonly principal_id: string }>(
    "SELECT principal_id FROM principal_identities WHERE issuer = $1 AND subject = $2 FOR UPDATE",
    [input.issuer, input.subject],
  )).rows[0]
  if (identity?.principal_id !== input.expectedPrincipalId) throw accountBindingConflict()
  const principal = (await tx.query<{ readonly tenant: string; readonly entitlements: readonly string[] }>(
    "SELECT tenant, entitlements FROM principals WHERE id = $1 FOR UPDATE",
    [input.expectedPrincipalId],
  )).rows[0]
  if (principal?.tenant !== input.tenantId) throw accountBindingConflict()
  if (principal.entitlements.includes(OWNER_ONLY_SPACES_ENTITLEMENT)) {
    return { principalId: input.expectedPrincipalId, outcome: "already_restricted" }
  }
  await tx.query(
    "UPDATE principals SET entitlements = array_append(entitlements, $2), updated_at = now() WHERE id = $1",
    [input.expectedPrincipalId, OWNER_ONLY_SPACES_ENTITLEMENT],
  )
  return { principalId: input.expectedPrincipalId, outcome: "applied" }
}

export function createMirabaseProvisioningPort(engine: Engine): MirabaseProvisioningPort {
  const db = directoryDb(engine)

  return Object.freeze({
    async ensureAccount(input: ProvisionAccountInput): Promise<ProvisionedAccount> {
      const idempotencyKey = parseIdempotencyKey(input.idempotencyKey)
      const storageKey = `internal:account-ensure:${sha256(idempotencyKey)}`
      const fingerprint = sha256({
        operation: "account.ensure",
        issuer: input.issuer,
        subject: input.subject,
        tenant_id: input.tenantId,
        default_space_name: input.defaultSpaceName,
      })

      return db.transaction(async (tx): Promise<ProvisionedAccount> => {
        await guardTenantLifecycleWrite(tx, input.tenantId)
        await acquireAdvisoryXactLock(tx, ["internal-account-idempotency", storageKey])
        const recorded = await tx.query<{ readonly value: string }>(
          "SELECT value FROM meta WHERE key = $1",
          [storageKey],
        )
        const existingCommand = recorded.rows[0]
        if (existingCommand !== undefined) {
          const stored = StoredProvisionedAccountSchema.parse(JSON.parse(existingCommand.value))
          if (stored.fingerprint !== fingerprint) {
            throw new EngineError(
              "idempotency_conflict",
              409,
              "Idempotency-Key was already used with different account input",
              "Idempotency-Key",
            )
          }
          if (stored.account.principal.tenant_id !== input.tenantId) throw accountBindingConflict()
          await acquireAdvisoryXactLock(tx, ["internal-account-identity", input.issuer, input.subject])
          await restrictBoundAccount(tx, {
            ...input, expectedPrincipalId: stored.account.principal.principal_id,
          })
          return stored.account
        }

        // Different idempotency keys for the same external identity must still serialize. This
        // makes a concurrent cross-tenant attempt observe the winner and return a typed conflict.
        await acquireAdvisoryXactLock(tx, ["internal-account-identity", input.issuer, input.subject])
        const principal = await ensurePrincipalInTransaction(tx, {
          issuer: input.issuer,
          subject: input.subject,
          tenantId: input.tenantId,
          roles: ["member"],
          entitlements: [OWNER_ONLY_SPACES_ENTITLEMENT],
          capabilities: OWNER_CAPABILITIES,
        }, OWNER_CAPABILITIES, "tenant_id")
        await restrictBoundAccount(tx, { ...input, expectedPrincipalId: principal.principalId })
        if (principal.outcome === "existing") {
          await tx.query(
            "UPDATE principals SET capabilities = $2, updated_at = now() WHERE id = $1",
            [principal.principalId, [...OWNER_CAPABILITIES]],
          )
          // The concurrent-winner re-read and tenant check from the staging branch now live
          // inside ensurePrincipalInTransaction. Keeping that check centralized ensures both
          // ensureAccount and ensurePrincipal return the same typed account_identity_conflict.
        }
        const defaultSpace = await ensureDefaultSpaceRecord(tx, {
          tenantId: input.tenantId,
          principalId: principal.principalId,
          name: input.defaultSpaceName,
        })
        const account: ProvisionedAccount = {
          operation: "account.ensure",
          outcome: principal.outcome === "created" || defaultSpace.outcome === "created"
            ? "created"
            : "existing",
          principal: {
            principal_id: principal.principalId,
            tenant_id: principal.tenantId,
          },
          default_space: defaultSpace.space,
        }
        await tx.query("INSERT INTO meta (key, value) VALUES ($1, $2)", [
          storageKey,
          JSON.stringify({ fingerprint, account }),
        ])
        return account
      })
    },

    async restrictAccountSpaces(input: RestrictAccountSpacesInput): Promise<RestrictedAccountSpaces> {
      return db.transaction(async (tx) => {
        await guardTenantLifecycleWrite(tx, input.tenantId)
        await acquireAdvisoryXactLock(tx, ["internal-account-identity", input.issuer, input.subject])
        return restrictBoundAccount(tx, input)
      })
    },

    async ensurePrincipal(input: ProvisionPrincipalInput): Promise<ProvisionedPrincipal> {
      const capabilities = assertCapabilities(input.capabilities ?? [])
      return db.transaction((tx) => ensurePrincipalInTransaction(tx, input, capabilities))
    },

    async ensureDefaultLibrary(input): Promise<ProvisionedLibrary> {
      const scoped = bindDbToScope(engine.db, { kind: "tenant", tenant: input.tenantId })
      // The staging branch serialized this path with an advisory lock. The current schema
      // makes the invariant stronger: a partial unique constraint on the active default
      // Space lets INSERT ... ON CONFLICT arbitrate safely across processes without using
      // the mutable display name as part of the idempotency key.
      return scoped.transaction((tx) => ensureDefaultSpace(tx, input))
    },

    async setCapabilities(input): Promise<readonly Capability[]> {
      const capabilities = assertCapabilities(input.capabilities)
      const result = await db.query<{ readonly capabilities: readonly string[] }>(
        "UPDATE principals SET capabilities = $2, updated_at = now() WHERE id = $1 RETURNING capabilities",
        [input.principalId, [...capabilities]],
      )
      if (result.rows[0] === undefined) {
        throw new EngineError("not_found", 404, "principal not found", "principalId")
      }
      return result.rows[0].capabilities as Capability[]
    },

    async revokeIdentity(input): Promise<boolean> {
      const result = await db.query<{ readonly subject: string }>(
        "DELETE FROM principal_identities WHERE issuer = $1 AND subject = $2 RETURNING subject",
        [input.issuer, input.subject],
      )
      // Returns a boolean instead of throwing: revocation is retried, and "already absent" and "removed now" are the
      // same result for the caller.
      return result.rows[0] !== undefined
    },
  })
}
