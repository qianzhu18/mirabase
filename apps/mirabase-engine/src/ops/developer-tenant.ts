import type { Transaction } from "@mirabase/database"

import { recordGovernanceEvent } from "../access/access-events.js"
import { TENANT_ADMIN_ROLE } from "../cloud-api/api-key-service.js"
import { CAPABILITIES, PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { DEVELOPER_API_ENV } from "../developer-api/config.js"
import { PROCESS_FALLBACK_TENANT } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { ensureDefaultSpaceRecord } from "../tenancy/provisioning.js"

export type OpenedDeveloperTenant = {
  readonly principalId: string
  readonly spaceId: string
  readonly actor: AuthContext
}

// These two paths exist only for the developer API; audit events are written regardless of the current process's
// switch.
export const DEVELOPER_AUDIT_ENGINE = { env: { [DEVELOPER_API_ENV]: "on" } }

/**
 * Creates the `tenant_admin` and default Space of a new tenant. Shared by `developer-bootstrap` and the console's first
 * sign-in, and the only source of the `tenant_admin` label: `POST /v2/principals` cannot create an admin.
 *
 * Only new tenants: a tenant that already has a principal is rejected, so a rerun adds no admin and a wrong database
 * does not gain one. The caller then writes the root key or account row in the same transaction.
 */
export async function openDeveloperTenant(
  tx: Transaction,
  input: { readonly tenantId: string; readonly spaceName: string },
): Promise<OpenedDeveloperTenant> {
  const { tenantId } = input
  // The process fallback tenant is reserved: statements without a declared scope run as it (see the constant).
  if (tenantId === PROCESS_FALLBACK_TENANT) {
    throw new EngineError("validation_error", 422, `tenant id ${PROCESS_FALLBACK_TENANT} is reserved; choose another id`, "tenant")
  }
  await guardTenantLifecycleWrite(tx, tenantId)
  await acquireAdvisoryXactLock(tx, ["developer-bootstrap", tenantId])
  const occupied = await tx.query("SELECT 1 FROM principals WHERE tenant = $1 LIMIT 1", [tenantId])
  if (occupied.rows.length > 0) {
    throw new EngineError("tenant_not_empty", 409, "tenant already has principals; bootstrap only opens new tenants")
  }
  const principalId = newId("prn")
  await tx.query(
    "INSERT INTO principals (id, tenant, roles, capabilities) VALUES ($1, $2, $3::text[], $4::text[])",
    [principalId, tenantId, [TENANT_ADMIN_ROLE], [...CAPABILITIES]],
  )
  const { space } = await ensureDefaultSpaceRecord(tx, { tenantId, principalId, name: input.spaceName })
  const actor: AuthContext = {
    principal_id: PrincipalIdSchema.parse(principalId),
    tenant_id: TenantIdSchema.parse(tenantId),
    roles: [TENANT_ADMIN_ROLE],
    entitlements: [],
    capabilities: CAPABILITIES,
  }
  await recordGovernanceEvent(tx, DEVELOPER_AUDIT_ENGINE, actor, {
    action: "principal.create", resourceKind: "principal", resourceId: principalId,
  })
  return { principalId, spaceId: space.space_id, actor }
}
