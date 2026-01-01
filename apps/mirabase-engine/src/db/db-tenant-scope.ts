/** Frozen migrations import from this path. It re-exports the single tenant context and its constants. */
export { ALL_TENANTS, TENANT_GUC, TENANT_TEARDOWN_GUC, UnsafeTenantError, assertSafeTenant,
  bindDbToScope, currentTenantScope, runAcrossAllTenants, runInTenantScope } from "@mirabase/database"
export type { TenantScope } from "@mirabase/database"
