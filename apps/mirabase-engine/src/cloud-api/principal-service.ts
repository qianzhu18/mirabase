import { z } from "zod"

import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { auditGovernanceAttempt, recordGovernanceEvent } from "../access/access-events.js"
import { assertPrincipalAuthority, assertTenantAdminReader, lockTenantAdmin, type ApiKeyPageQuery } from "./api-key-service.js"
import {
  AGENT_ROLE,
  CapabilitySchema,
  DEFAULT_AGENT_CAPABILITIES,
  type AuthContext,
  type Capability,
} from "../access/auth/index.js"
import { assertNotSpaceBoundKey } from "./delegation-bounds.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { assertTenantResourceRoom } from "./usage-counters.js"

/**
 * `/v2/principals`. Only `human` and `agent` principals are created here. The `tenant_admin` tag is written only by
 * `developer-bootstrap`; otherwise one admin could create another admin not bound by its own capabilities.
 */
export const PrincipalViewSchema = z.object({
  id: z.string(),
  kind: z.enum(["human", "agent"]),
  roles: z.array(z.string()),
  capabilities: z.array(CapabilitySchema),
  created_at: z.string(),
}).strict()

export type PrincipalView = Readonly<z.infer<typeof PrincipalViewSchema>>

type PrincipalRow = {
  readonly id: string
  readonly roles: readonly string[]
  readonly capabilities: readonly Capability[]
  readonly created_text: string
}

const PRINCIPAL_COLUMNS = `id, roles, capabilities, ${utcTimestampText("created_at")} AS created_text`

function principalView(row: PrincipalRow): PrincipalView {
  return {
    id: row.id,
    kind: row.roles.includes(AGENT_ROLE) ? "agent" : "human",
    roles: [...row.roles],
    capabilities: [...row.capabilities],
    created_at: row.created_text,
  }
}

function assertGrantable(capabilities: readonly string[], grantable: readonly string[]): void {
  if (capabilities.some((capability) => !grantable.includes(capability))) {
    throw new EngineError("forbidden", 403, "A principal's capabilities cannot exceed the caller's")
  }
}

export type CreatePrincipalInput = {
  readonly kind: "human" | "agent"
  readonly capabilities?: readonly Capability[]
}

export async function createPrincipal(
  engine: Engine,
  auth: AuthContext,
  input: CreatePrincipalInput,
  idempotencyKey: string | undefined,
  limits: DeveloperApiLimits,
): Promise<PrincipalView> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "principal.create", resourceKind: "principal" } as const
  return auditGovernanceAttempt(scoped, auth, attempt, async () => {
    assertNotSpaceBoundKey(auth, "create a principal")
    return scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const { grantable } = await lockTenantAdmin(tx, auth, "create principals")
      const capabilities = [...new Set(input.capabilities ?? (input.kind === "agent" ? DEFAULT_AGENT_CAPABILITIES : []))]
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: idempotencyKey,
        operation: "v2:principal:create",
        input: { kind: input.kind, capabilities: capabilities.toSorted() },
        responseSchema: PrincipalViewSchema,
      })
      if (decision?.kind === "replay") return decision.body
      assertGrantable(capabilities, grantable)
      await assertTenantResourceRoom(tx, limits, auth.tenant_id, "principals")
      const row = (await tx.query<PrincipalRow>(
        `INSERT INTO principals (id, tenant, roles, capabilities, created_by) VALUES ($1, $2, $3::text[], $4::text[], $5)
         RETURNING ${PRINCIPAL_COLUMNS}`,
        // Record the creator: a team Admin may manage only the agents and end users it created
        // (`assertPrincipalAuthority`).
        [newId("prn"), auth.tenant_id, input.kind === "agent" ? [AGENT_ROLE] : ["member"], capabilities, auth.principal_id],
      )).rows[0]
      if (row === undefined) throw new EngineError("internal_error", 500, "principal insert returned no row")
      const view = principalView(row)
      await recordGovernanceEvent(tx, scoped, auth, { ...attempt, resourceId: view.id })
      await completeOptionalIdempotentCommand({ tx, decision, status: 201, body: view })
      return view
    })
  })
}

/**
 * Changes the capability ceiling of a principal. Keys of the principal use the new intersection from the next request,
 * without touching key rows. The caller must cover both the current capabilities of the principal and the new set, as
 * for key revocation and rotation.
 */
export async function updatePrincipal(
  engine: Engine,
  auth: AuthContext,
  principalId: string,
  input: { readonly capabilities: readonly Capability[] },
  idempotencyKey: string | undefined,
): Promise<PrincipalView> {
  const scoped = scopeEngine(engine, auth)
  const attempt = { action: "principal.update", resourceKind: "principal", resourceId: principalId } as const
  return auditGovernanceAttempt(scoped, auth, attempt, async () => {
    assertNotSpaceBoundKey(auth, "update a principal")
    return scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const { grantable, target } = await lockTenantAdmin(tx, auth, "update principals", principalId, "FOR NO KEY UPDATE")
      const capabilities = [...new Set(input.capabilities)]
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: idempotencyKey,
        operation: "v2:principal:update",
        input: { principal_id: principalId, capabilities: capabilities.toSorted() },
        responseSchema: PrincipalViewSchema,
      })
      if (decision?.kind === "replay") return decision.body
      if (target === undefined) throw new EngineError("not_found", 404, "Principal not found", "principal_id")
      // A team Admin cannot change the capabilities of the Owner, other Admins or agents created by others; otherwise
      // it could clear the capabilities of the Owner.
      await assertPrincipalAuthority(tx, auth, target, "govern")
      assertGrantable(capabilities, grantable)
      // Reducing capabilities is also a governance write: a read-only key must not clear the capabilities of a
      // principal (including root), since nobody could add them back.
      assertGrantable(target.capabilities, grantable)
      const row = (await tx.query<PrincipalRow>(
        `UPDATE principals SET capabilities = $3::text[], updated_at = now()
          WHERE tenant = $1 AND id = $2 RETURNING ${PRINCIPAL_COLUMNS}`,
        [auth.tenant_id, principalId, capabilities],
      )).rows[0]
      if (row === undefined) throw new EngineError("internal_error", 500, "principal update returned no row")
      const view = principalView(row)
      await recordGovernanceEvent(tx, scoped, auth, attempt)
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: view })
      return view
    })
  })
}

async function selectPrincipal(engine: Engine, auth: AuthContext, principalId: string): Promise<PrincipalView | undefined> {
  const row = (await scopeEngine(engine, auth).db.query<PrincipalRow>(
    `SELECT ${PRINCIPAL_COLUMNS} FROM principals WHERE tenant = $1 AND id = $2`,
    [auth.tenant_id, principalId],
  )).rows[0]
  return row === undefined ? undefined : principalView(row)
}

export async function readPrincipal(engine: Engine, auth: AuthContext, principalId: string): Promise<PrincipalView> {
  assertTenantAdminReader(auth, "read principals")
  const view = await selectPrincipal(engine, auth, principalId)
  if (view === undefined) throw new EngineError("not_found", 404, "Principal not found", "principal_id")
  return view
}

/** For `whoami`: callers read themselves and need no capability. */
export function readOwnPrincipal(engine: Engine, auth: AuthContext): Promise<PrincipalView | undefined> {
  return selectPrincipal(engine, auth, auth.principal_id)
}

export async function listPrincipals(engine: Engine, auth: AuthContext, query: ApiKeyPageQuery) {
  assertTenantAdminReader(auth, "read principals")
  const params: unknown[] = [auth.tenant_id]
  const cursor = query.cursor === undefined ? "" : ` AND id > $${params.push(query.cursor)}`
  const rows = (await scopeEngine(engine, auth).db.query<PrincipalRow>(
    `SELECT ${PRINCIPAL_COLUMNS} FROM principals
      WHERE tenant = $1${cursor} ORDER BY id LIMIT $${params.push(query.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(principalView),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: last.id } : {}),
  }
}
