/** The setting that row-level security policies read. The policy text in migration 0031 hard-codes the same name. */
export const TENANT_GUC = "mirabase.tenant"

/**
 * Space teardown marker used only by the tenant deletion transaction. Its value must equal both TENANT_GUC and the
 * tenant of the deleted row for the trigger of migration 0043 to allow physically deleting the default Space; it has no
 * effect outside a transaction or across tenants.
 */
export const TENANT_TEARDOWN_GUC = "mirabase.tenant_teardown"

/**
 * Sentinel for all tenants, used by paths that are cross-tenant by nature: migrations, queue claims (the owner of a job
 * is unknown when it is claimed) and background full-table scans (retention cleanup, deletion reconciliation,
 * provenance backfill).
 *
 * `*` can never be a tenant name (`assertSafeTenant` rejects it).
 */
export const ALL_TENANTS = "*"

export type TenantScope =
  | { readonly kind: "tenant"; readonly tenant: string }
  /** `reason` exists for readability and debugging: crossing tenants is a visible decision, not a default. */
  | { readonly kind: "all"; readonly reason: string }

/**
 * Allowed tenant names. Do not widen: the value is spliced into `SET LOCAL` as a literal (see `db-pg.ts`), and widening
 * would require escaping in the driver, where one mistake is an injection.
 *
 * Tenant ids come only from the JWT `tenant_id` claim and the `MIRABASE_TENANT` environment variable, both identifiers
 * already.
 */
const SAFE_TENANT = /^[A-Za-z0-9._:@-]{1,256}$/

export class UnsafeTenantError extends Error {
  override readonly name = "UnsafeTenantError"
  constructor(readonly tenant: string) {
    super(
      `tenant id ${JSON.stringify(tenant)} is outside the allowed set (A-Z a-z 0-9 . _ - : @, 1 to 256 characters). `
        + "it is written as a literal into SET LOCAL, so this check is the only guard",
    )
  }
}

/** Validates and returns the tenant name. Throws on an invalid value; never truncates or substitutes. */
export function assertSafeTenant(tenant: string): string {
  if (!SAFE_TENANT.test(tenant)) throw new UnsafeTenantError(tenant)
  return tenant
}

export function tenantScopeValue(scope: TenantScope): string {
  return scope.kind === "all" ? ALL_TENANTS : scope.tenant
}

/**
 * Maps a scope to one `SET LOCAL` statement. This is the only place that builds the literal.
 *
 * A literal is safe because `runInTenantScope` already restricts the value; it is validated again here as defense in
 * depth. A bound parameter would cost one more round trip per transaction (`SET` takes no parameters, so it would need
 * a separate `SELECT set_config(…, $1, true)`), while the literal shares one simple query with `BEGIN`.
 */
export function tenantScopeAssignment(scope: TenantScope | undefined): string {
  return `SET LOCAL ${TENANT_GUC} = '${gucLiteral(scope)}'`
}

/**
 * Session-level assignment. Only for dedicated connections (`createClientDb`: the migration command and the
 * one-connection-per-schema test setup), where no transaction-mode pooler sits in between. Never use it on a pooled
 * connection.
 */
export function tenantScopeSessionAssignment(scope: TenantScope | undefined): string {
  return `SET ${TENANT_GUC} = '${gucLiteral(scope)}'`
}

/**
 * Maps a scope to the setting literal. Without a scope it is the empty string rather than no statement: a session-level
 * value persists on a dedicated connection, and code that declared no scope would inherit the previous tenant. The
 * empty string matches no tenant, so access is denied.
 */
function gucLiteral(scope: TenantScope | undefined): string {
  if (scope === undefined) return ""
  const value = tenantScopeValue(scope)
  if (value !== ALL_TENANTS) assertSafeTenant(value)
  return value
}
