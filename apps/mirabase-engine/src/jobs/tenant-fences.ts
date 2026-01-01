import type { Transaction } from "@mirabase/database"

/**
 * Queue-wide mutations discover their tenants before taking any job tuple lock. Reserve the
 * active lifecycle rows first; an in-progress tenant deletion is skipped, never waited on while
 * holding another mutable tenant row. Legacy jobs may predate the lifecycle-state migration.
 */
export async function lockActiveJobTenants(
  tx: Transaction,
  tenantIds: readonly string[],
): Promise<readonly string[]> {
  const tenants = [...new Set(tenantIds)].sort()
  if (tenants.length === 0) return []
  await tx.query(
    `INSERT INTO tenant_lifecycle_state (tenant, state)
     SELECT tenant, 'active' FROM unnest($1::text[]) AS candidate(tenant)
      WHERE NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state existing WHERE existing.tenant = candidate.tenant)
      ORDER BY tenant
     ON CONFLICT (tenant) DO NOTHING`,
    [tenants],
  )
  const active = await tx.query<{ readonly tenant: string }>(
    `SELECT tenant FROM tenant_lifecycle_state
      WHERE tenant = ANY($1::text[]) AND state = 'active'
      ORDER BY tenant FOR KEY SHARE SKIP LOCKED`,
    [tenants],
  )
  return active.rows.map((row) => row.tenant)
}
