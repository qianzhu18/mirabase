/**
 * The statements that put a table with a `tenant` column under row-level security, as every such table in the schema
 * has them: the policy name, its predicate, and ENABLE plus FORCE. A migration that adds a tenant table builds its SQL
 * with these.
 */
import { ALL_TENANTS, TENANT_GUC } from "../db/db-tenant-scope.js"

export const TENANT_POLICY_NAME = "tenant_isolation"

/**
 * Builds the policy predicate. The `'*'` branch comes first on purpose: `current_setting` is STABLE, so in a
 * cross-tenant scan the OR folds to constant true and disappears from the plan.
 */
export function tenantPredicate(): string {
  return `current_setting('${TENANT_GUC}', true) = '${ALL_TENANTS}'`
    + ` OR tenant = current_setting('${TENANT_GUC}', true)`
}

export function policyStatements(table: string, predicate: string): string {
  return [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`,
    // The runtime role owns the tables, and an owner is exempt from policies unless FORCE is set.
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`,
    `CREATE POLICY ${TENANT_POLICY_NAME} ON ${table}`,
    `  USING (${predicate})`,
    `  WITH CHECK (${predicate});`,
  ].join("\n")
}
