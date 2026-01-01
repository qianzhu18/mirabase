import type { Db } from "@mirabase/database"

import { recordGovernanceEvent } from "../access/access-events.js"
import { insertApiKey, type IssuedApiKey } from "../cloud-api/api-key-service.js"
import { CAPABILITIES, PrincipalIdSchema, TenantIdSchema, type AuthContext, type Capability } from "../access/auth/index.js"
import { TENANT_ADMIN_ROLE } from "../cloud-api/api-key-service.js"
import { EngineError } from "../engine-error.js"
import { DEVELOPER_AUDIT_ENGINE, openDeveloperTenant } from "./developer-tenant.js"

export type DeveloperBootstrapInput = {
  readonly tenantId: string
  readonly spaceName: string
  readonly keyName: string
}

export type DeveloperBootstrapReceipt = {
  readonly tenant_id: string
  readonly principal_id: string
  readonly space_id: string
  readonly key: IssuedApiKey
}

/**
 * Creates the first `tenant_admin`, default Space and root key for a new tenant. A rerun does not issue another root
 * key: `openDeveloperTenant` only opens new tenants. Issuance rules assume an existing admin; there is none here, so
 * the new admin is its own `created_by`.
 *
 * The caller binds `db` to the tenant scope.
 */
export async function bootstrapDeveloperTenant(db: Db, input: DeveloperBootstrapInput): Promise<DeveloperBootstrapReceipt> {
  const { tenantId } = input
  return db.transaction(async (tx) => {
    const opened = await openDeveloperTenant(tx, { tenantId, spaceName: input.spaceName })
    const key = await insertApiKey(tx, {
      tenantId, createdBy: opened.principalId, principalId: opened.principalId, name: input.keyName, capabilities: CAPABILITIES,
    })
    await recordGovernanceEvent(tx, DEVELOPER_AUDIT_ENGINE, opened.actor, {
      action: "api_key.issue", resourceKind: "api_key", resourceId: key.id,
    })
    return { tenant_id: tenantId, principal_id: opened.principalId, space_id: opened.spaceId, key }
  })
}

export type DeveloperRecoveryInput = {
  readonly tenantId: string
  readonly keyName: string
}

export type DeveloperRecoveryReceipt = {
  readonly tenant_id: string
  readonly principal_id: string
  readonly recovered: true
  readonly key: IssuedApiKey
}

/**
 * Issues a new key for the tenant's first `tenant_admin`, for an operator who lost the root key. It needs the owner
 * database connection, which can already change every row, so it gives nothing that connection could not; through the
 * API there is no way back once every admin key is lost. The new key has the admin's current capabilities, is written
 * with the same `api_key.issue` audit event as any key, and revokes nothing: revoke the lost key with the new one
 * (`DELETE /v2/api-keys/{id}`).
 *
 * The caller binds `db` to the tenant scope.
 */
export async function recoverDeveloperRootKey(db: Db, input: DeveloperRecoveryInput): Promise<DeveloperRecoveryReceipt> {
  const { tenantId } = input
  return db.transaction(async (tx) => {
    const admin = (await tx.query<{ readonly id: string; readonly capabilities: readonly Capability[] }>(
      `SELECT id, capabilities FROM principals
        WHERE tenant = $1 AND $2 = ANY(roles)
        ORDER BY created_at, id LIMIT 1
          FOR UPDATE`,
      [tenantId, TENANT_ADMIN_ROLE],
    )).rows[0]
    if (admin === undefined) {
      throw new EngineError("not_found", 404, `tenant ${tenantId} has no admin to recover; open it with developer-bootstrap`, "tenant")
    }
    const capabilities = CAPABILITIES.filter((capability) => admin.capabilities.includes(capability))
    const key = await insertApiKey(tx, {
      tenantId, createdBy: admin.id, principalId: admin.id, name: input.keyName, capabilities,
    })
    const actor: AuthContext = {
      principal_id: PrincipalIdSchema.parse(admin.id),
      tenant_id: TenantIdSchema.parse(tenantId),
      roles: [TENANT_ADMIN_ROLE],
      entitlements: [],
      capabilities,
    }
    await recordGovernanceEvent(tx, DEVELOPER_AUDIT_ENGINE, actor, {
      action: "api_key.issue", resourceKind: "api_key", resourceId: key.id,
    })
    return { tenant_id: tenantId, principal_id: admin.id, recovered: true, key }
  })
}
