import type { Capability } from "../access/auth/model.js"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Db, Queryable, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { withoutEntryLockWait } from "../organization/organization.js"
import { agentMemoryVisibilitySql } from "../entries/agent-memory-policy.js"
import {
  spaceAccessPredicate,
  spaceAccessRoleExpression,
  type SpaceAccessRole,
  type SpaceAccessMode,
} from "../access/space-access.js"

export type HostPortErrorCode =
  | "invalid_request"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "validation_error"
  | "object_store_unavailable"
  | "object_store_request_failed"
  | "corrupt_capture"
  | "deadline_exceeded"
  | "embedding_dimension_mismatch"
  | "embedding_not_configured"
  | "gone"
  | "rate_limited"
  | "unsupported_capture"
  | "internal_error"

/** Stable, dependency-free error class for embedded hosts. It never carries a provider cause. */
export class HostPortError extends EngineError {
  declare readonly code: HostPortErrorCode

  constructor(code: HostPortErrorCode, status: number, message: string, field?: string, retryable?: boolean) {
    super(code, status, message, field, retryable)
    this.name = "HostPortError"
  }
}

export type HostPrincipalScope = {
  readonly tenantId: string
  readonly principalId: string
  /** Optional narrowing: a personal MCP delegation accepts only the current owner; ordinary hosts keep ACL access. */
  readonly accessMode?: SpaceAccessMode
  /** Authenticated MCP grant; never taken from a request body. */
  readonly grantId?: string
}

export type HostSpaceScope = HostPrincipalScope & {
  /** Stable public Space id, including the default Space. */
  readonly spaceId: string
}

export type HostSpaceSetScope = HostPrincipalScope & {
  /** Explicit stable Space ids. Empty and duplicate-only selections are rejected. */
  readonly spaceIds: readonly string[]
}

export type HostSpaceSelection = HostSpaceScope | HostSpaceSetScope

export type AuthorizedHost = {
  readonly engine: Engine
  readonly tenantId: string
  readonly principalId: string
  readonly capabilities: readonly Capability[]
  readonly grantId?: string
}

export type AuthorizedHostSpace = AuthorizedHost & {
  readonly spaceId: string
  /** Service authority always persists the same stable, non-null Space id. */
  readonly collectionId: string
}

export type AuthorizedHostSpaces = AuthorizedHost & {
  readonly spaces: readonly Pick<AuthorizedHostSpace, "spaceId" | "collectionId">[]
}

function invalid(field: string): never {
  throw new HostPortError("invalid_request", 422, `${field} must contain 1-256 characters`, field)
}

export function hostId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 256) return invalid(field)
  return value.trim()
}

function hostEngineInTransaction(engine: Engine, tx: Transaction): Engine {
  const db: Db = {
    query: tx.query.bind(tx),
    exec: tx.exec.bind(tx),
    transaction: (callback) => callback(tx),
    close: () => Promise.resolve(),
  }
  return { ...engine, db }
}

type PrincipalRow = { readonly capabilities: readonly Capability[] }

export async function authorizeHostPrincipal(
  engine: Engine,
  input: HostPrincipalScope,
  capability: Capability,
): Promise<AuthorizedHost> {
  const tenantId = hostId(input.tenantId, "tenantId")
  const principalId = hostId(input.principalId, "principalId")
  const scopedEngine = withEngineTenant(engine, tenantId)
  const principal = await scopedEngine.db.query<PrincipalRow>(
    `SELECT capabilities FROM principals
      WHERE id = $1 AND tenant = $2`,
    [principalId, tenantId],
  )
  const row = principal.rows[0]
  if (row === undefined) {
    throw new HostPortError("not_found", 404, "host principal not found")
  }
  if (!row.capabilities.includes(capability)) {
    throw new HostPortError("forbidden", 403, "host principal lacks the required capability")
  }
  return {
    engine: scopedEngine,
    tenantId,
    principalId,
    capabilities: row.capabilities,
    ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
  }
}

type SpaceRow = {
  readonly id: string
  readonly access_role: SpaceAccessRole
}

/**
 * Authorize and resolve a stable Space id. Write calls share the organization taxonomy lock, so
 * list writers cannot race a Space taxonomy transition or another public organization writer.
 */
export async function inAuthorizedHostSpaces<Result>(
  engine: Engine,
  input: HostSpaceSelection,
  access: "read" | "write" | "manage",
  operation: (scope: AuthorizedHostSpaces) => Promise<Result>,
): Promise<Result> {
  const authorized = await authorizeHostPrincipal(
    engine,
    input,
    access === "read" ? "knowledge:read" : access === "write" ? "knowledge:write" : "knowledge:manage",
  )
  const rawSpaceIds = "spaceId" in input ? [input.spaceId] : input.spaceIds
  if (!Array.isArray(rawSpaceIds) || rawSpaceIds.length === 0) {
    throw new HostPortError("invalid_request", 422, "at least one Space must be selected", "spaceIds")
  }
  const spaceIds = [...new Set(rawSpaceIds.map((spaceId, index) =>
    hostId(spaceId, "spaceId" in input ? "spaceId" : `spaceIds.${index}`)))].sort()
  return authorized.engine.db.transaction(async (tx) => {
    if (access !== "read") await guardTenantLifecycleWrite(tx, authorized.tenantId)
    // Lock the Space first, then read the ACL in a separate statement. A revocation locks the Space before changing the
    // ACL; a single statement that waits for the lock would still judge by the ACL snapshot from its start. Writers
    // take NO KEY UPDATE for the reason given at `inAuthorizedSpace` in `organization.ts`: link writes update
    // `collections` through a trigger, and two writers holding shared locks would deadlock.
    await tx.query(
      `SELECT space.id FROM collections AS space
        WHERE space.id = ANY($1::text[]) AND space.tenant = $2
        ORDER BY space.id
        ${access === "read" ? "FOR SHARE" : "FOR NO KEY UPDATE"}`,
      [spaceIds, authorized.tenantId],
    )
    const result = await tx.query<SpaceRow>(
      `SELECT space.id,
              ${spaceAccessRoleExpression("space", "$3")} AS access_role
         FROM collections AS space
        WHERE space.id = ANY($1::text[]) AND space.tenant = $2
          AND space.state = 'active' AND space.deleted = FALSE
          AND ${spaceAccessPredicate("space", "$3", input.accessMode)}
        ORDER BY space.id`,
      [spaceIds, authorized.tenantId, authorized.principalId],
    )
    if (result.rows.length !== spaceIds.length
      || result.rows.some((row, index) => row.id !== spaceIds[index])) {
      throw new HostPortError(
        "not_found",
        404,
        "Space not found",
        "spaceId" in input ? "spaceId" : "spaceIds",
      )
    }
    if (access !== "read" && result.rows.some((row) => row.access_role === "viewer")) {
      throw new HostPortError(
        "forbidden",
        403,
        access === "manage"
          ? "only the Space owner can manage content"
          : "Space role does not permit changes",
        "spaceId" in input ? "spaceId" : "spaceIds",
      )
    }
    if (access === "manage" && result.rows.some((row) => row.access_role !== "owner")) {
      throw new HostPortError(
        "forbidden",
        403,
        "only the Space owner can manage content",
        "spaceId" in input ? "spaceId" : "spaceIds",
      )
    }
    if (access !== "read") {
      for (const spaceId of spaceIds) {
        await acquireAdvisoryXactLock(tx, ["organization-taxonomy-space", authorized.tenantId, spaceId])
      }
    }
    return operation({
      ...authorized,
      engine: hostEngineInTransaction(authorized.engine, tx),
      spaces: result.rows.map((row) => ({
        spaceId: row.id,
        collectionId: row.id,
      })),
    })
  })
}

export async function inAuthorizedHostSpace<Result>(
  engine: Engine,
  input: HostSpaceScope,
  access: "read" | "write" | "manage",
  operation: (scope: AuthorizedHostSpace) => Promise<Result>,
): Promise<Result> {
  return inAuthorizedHostSpaces(engine, input, access, async (authorized) => {
    const row = authorized.spaces[0]
    if (row === undefined) throw new HostPortError("not_found", 404, "Space not found", "spaceId")
    return operation({
      ...authorized,
      spaceId: row.spaceId,
      collectionId: row.collectionId,
    })
  })
}

export type HostEntryAccess = "read" | "write" | "manage"

export function authorizedCollectionScope(
  authorized: AuthorizedHostSpaces,
): { readonly collectionIds: readonly string[]; readonly includesDefault: boolean } {
  return {
    collectionIds: authorized.spaces.map((space) => space.collectionId),
    // Service authorization never broadens an explicit Space selection to NULL.
    includesDefault: false,
  }
}

export async function assertAuthorizedHostEntriesInSpaces(
  authorized: AuthorizedHostSpaces,
  entryIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(entryIds.map((entryId, index) => hostId(entryId, `entryIds.${index}`)))].sort()
  if (ids.length === 0) return
  const scope = authorizedCollectionScope(authorized)
  const params: unknown[] = [authorized.tenantId, ids, scope.collectionIds]
  const memoryVisible = agentMemoryVisibilitySql("entries", params, authorized.principalId, authorized.grantId)
  // The caller already holds the Space lock, so the entry lock does not wait (lock order: `withoutEntryLockWait` in
  // `organization/organization.ts`).
  const result = await withoutEntryLockWait(() => authorized.engine.db.query<{ readonly id: string }>(
    `SELECT id FROM entries
      WHERE tenant = $1 AND id = ANY($2::text[]) AND deleted = FALSE
        AND collection_id = ANY($3::text[])
        AND ${memoryVisible}
      ORDER BY id
      FOR SHARE NOWAIT`,
    params,
  ), "entryIds")
  if (result.rows.length !== ids.length || result.rows.some((row, index) => row.id !== ids[index])) {
    throw new HostPortError("not_found", 404, "entry not found")
  }
}

/**
 * Final Entry authorization against its explicit actual Space. Missing, unresolved legacy NULL,
 * cross-tenant, cross-principal, and deleted rows share not-found.
 *
 * `entryLock = "update"` is for purge only and requires `expectedSpace`: it write-locks the Space, then write-locks the
 * entry without waiting. Taking a shared lock and upgrading would deadlock two concurrent purges of the same entry.
 */
export async function assertAuthorizedHostEntry(
  queryable: Queryable,
  authorized: Pick<AuthorizedHost, "tenantId" | "principalId">,
  entryId: string,
  access: HostEntryAccess,
  includeDeleted = false,
  expectedSpace?: Pick<AuthorizedHostSpace, "spaceId" | "collectionId">,
  entryLock: "share" | "update" = "share",
): Promise<void> {
  // Lock the entry and its Space first, then read the ACL in a separate statement (same reason as
  // `inAuthorizedHostSpaces`). The entry lock never waits: the caller holds the Space lock or it is taken just below,
  // and workers lock the entry before the Space (`withoutEntryLockWait` in `organization/organization.ts`), so waiting for an
  // entry while holding the Space would deadlock.
  if (entryLock === "update") {
    if (expectedSpace === undefined) {
      throw new EngineError("internal_error", 500, "Entry write lock requires the expected Space")
    }
    await queryable.query(
      "SELECT space.id FROM collections AS space WHERE space.id = $1 AND space.tenant = $2 FOR NO KEY UPDATE",
      [expectedSpace.spaceId, authorized.tenantId],
    )
    await withoutEntryLockWait(() => queryable.query(
      `SELECT entry.id FROM entries AS entry
        WHERE entry.id = $1 AND entry.tenant = $2 AND entry.collection_id = $3::text
        FOR UPDATE NOWAIT`,
      [entryId, authorized.tenantId, expectedSpace.collectionId],
    ), "entryId")
  } else {
    await withoutEntryLockWait(() => queryable.query(
      `SELECT entry.id
         FROM entries AS entry
         JOIN collections AS space
           ON space.tenant = entry.tenant AND space.id = entry.collection_id
        WHERE entry.id = $1 AND entry.tenant = $2
          ${expectedSpace === undefined
            ? ""
            : `AND space.id = $3
               AND entry.collection_id = $4::text`}
        FOR SHARE OF entry, space NOWAIT`,
      expectedSpace === undefined
        ? [entryId, authorized.tenantId]
        : [entryId, authorized.tenantId, expectedSpace.spaceId, expectedSpace.collectionId],
    ), "entryId")
  }
  const result = await queryable.query<{ readonly access_role: SpaceAccessRole }>(
    `SELECT ${spaceAccessRoleExpression("space", "$3")} AS access_role
       FROM entries AS entry
       JOIN collections AS space
         ON space.tenant = entry.tenant
        AND space.deleted = FALSE
        AND space.state = 'active'
        AND space.id = entry.collection_id
      WHERE entry.id = $1 AND entry.tenant = $2
        ${expectedSpace === undefined
          ? ""
          : `AND space.id = $4
             AND entry.collection_id = $5::text`}
        ${includeDeleted ? "" : "AND entry.deleted = FALSE"}
        AND ${spaceAccessPredicate("space", "$3")}`,
    expectedSpace === undefined
      ? [entryId, authorized.tenantId, authorized.principalId]
      : [
          entryId,
          authorized.tenantId,
          authorized.principalId,
          expectedSpace.spaceId,
          expectedSpace.collectionId,
        ],
  )
  const role = result.rows[0]?.access_role
  if (role === undefined) throw new HostPortError("not_found", 404, "entry not found", "entryId")
  if (access === "write" && role === "viewer") {
    throw new HostPortError("forbidden", 403, "Space role does not permit content writes", "entryId")
  }
  if (access === "manage" && role !== "owner") {
    throw new HostPortError("forbidden", 403, "only the Space owner can manage the entry", "entryId")
  }
}

export async function inAuthorizedHostEntry<Result>(
  engine: Engine,
  input: HostSpaceScope & { readonly entryId: string },
  access: HostEntryAccess,
  includeDeleted: boolean,
  operation: (authorized: AuthorizedHostSpace & { readonly entryId: string }) => Promise<Result>,
): Promise<Result> {
  const entryId = hostId(input.entryId, "entryId")
  return inAuthorizedHostSpace(engine, input, access, async (authorized) => {
    await assertAuthorizedHostEntry(
      authorized.engine.db,
      authorized,
      entryId,
      access,
      includeDeleted,
      authorized,
    )
    return operation({ ...authorized, entryId })
  })
}

export function rethrowHostPortError(error: unknown): never {
  if (error instanceof HostPortError) throw error
  if (error instanceof EngineError) {
    const supportedCodes = new Set<HostPortErrorCode>([
      "invalid_request",
      "not_found",
      "forbidden",
      "conflict",
      "validation_error",
      "object_store_unavailable",
      "object_store_request_failed",
      "corrupt_capture",
      "deadline_exceeded",
      "embedding_dimension_mismatch",
      "embedding_not_configured",
      "gone",
      "rate_limited",
      "unsupported_capture",
      "internal_error",
    ])
    const code = supportedCodes.has(error.code as HostPortErrorCode)
      ? error.code as HostPortErrorCode
      : "internal_error"
    throw new HostPortError(code, error.status, error.message, error.field, error.retryable)
  }
  throw error
}
