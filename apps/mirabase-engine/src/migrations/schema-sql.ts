/**
 * SQL about the tables that only the hosted service's migrations create: developer accounts (console sign-in,
 * approval, plan, team roles, account closure, MCP connections) and plans (free tier, purchased tokens, plan pauses).
 * Each build's `SchemaBuild` carries the fragments that fit its schema, so the build is chosen in one place,
 * `registry.ts`, together with the migration sequence that created those tables. Open code reads the fragments through
 * `developer-api/account-state.ts` and `jobs/plan-sql.ts`, under the same names as before, and does not know which
 * build it is.
 *
 * This file is the contract and the open answers (`OPEN_SCHEMA_BUILD`); the hosted build brings its own answers with
 * its migrations.
 *
 * The open answers are what the account and plan tables would answer when empty, written without naming them, so the
 * statements built from them run on a schema that does not have those tables. A fragment still mentions the argument
 * it is given: call sites pass a placeholder (`$1`) and bind a value for it; a statement that no longer mentions the
 * placeholder is refused at bind time, and a placeholder without a type cannot be planned.
 * `developer-api/open-edition-sql.test.ts` runs every open fragment both ways, with a placeholder and with a column.
 */

/** The role of the account row that carries a team's approval, suspension and plan (migration 0116). */
export const DEVELOPER_TEAM_OWNER_ROLE = "owner"

/** SQL about developer accounts. The names are the names `developer-api/account-state.ts` exports. */
export type AccountSql = {
  /** Condition: the tenant's account is suspended or rejected. */
  readonly developerAccountBlockedSql: (tenant: string) => string
  /** Condition: the tenant's account is suspended (its Owner row is not `active`). */
  readonly developerAccountSuspendedSql: (tenant: string) => string
  /** Expression: the approval status of the tenant's account, `NULL` without one. */
  readonly developerAccountApprovalStatusSql: (tenant: string) => string
  /** Expression: the tenant's plan, `standard` without an account. */
  readonly developerAccountPlanSql: (tenant: string) => string
  /** Statement: the account rows of principals of one tenant. `$1` tenant, `$2` principal ids; `principal_id`, `role`, `status`. */
  readonly DEVELOPER_ACCOUNT_ROLES_SQL: string
  /** Statement: revoke the MCP connection a key belongs to. `$1` tenant, `$2` key id. */
  readonly MCP_CONNECTION_REVOKE_SQL: string
  /** Condition suffix for the cost inputs: leave out tenants whose usage was folded at account closure. */
  readonly CLOSED_ACCOUNT_NOT_FOLDED_SQL: string
  /** `UNION ALL` arm: folded model-call rows. */
  readonly closedAccountProviderUsageUnionSql: (closedFilter: string) => string
  /** `UNION ALL` arm: folded request rows. */
  readonly closedAccountRequestUsageUnionSql: (closedFilter: string) => string
  /** `UNION ALL` arm: folded request rows per day and route, for cost allocation. */
  readonly CLOSED_ACCOUNT_REQUEST_ALLOCATION_UNION_SQL: string
  /** Statement: one row per tenant with an account, `tenant`, `label`, `plan`. */
  readonly DEVELOPER_ACCOUNT_LABELS_SQL: string
}

/**
 * `prepaidBilling`: prepaid tokens are on (`MIRABASE_DEVELOPER_BILLING`). Only then can an account hold purchased
 * tokens, so only then does the hosted build add the purchase rule.
 */
export type FreeTierOptions = { readonly prepaidBilling?: boolean }

/** SQL about plans. The names are the names `jobs/plan-sql.ts` exports. */
export type PlanSql = {
  /**
   * Condition: the tenant is on the free tier for the shared workers. With prepaid tokens on, an account holding
   * purchased tokens is not, although its plan stays `free` (the plan decides metering): otherwise a paying account
   * would keep the free tier's queue limit and running-job cap, and stop with everyone else when the free plan is
   * paused.
   */
  readonly freePlanTenantSql: (tenant: string, options?: FreeTierOptions) => string
  /** Condition: the tenant holds purchased tokens. */
  readonly purchasedTokensHeldSql: (tenant: string) => string
  /** Statement: the free-tier tenants with queued jobs while the free plan is paused. One column, `tenant`. */
  readonly pausedFreeTierTenantsSql: (options?: FreeTierOptions) => string
  /** Condition: an operator paused new work of the plan `plan` (a column or placeholder). */
  readonly planPausedSql: (plan: string) => string
}

/** `FALSE`, mentioning `value`. */
function never(value: string): string {
  return `(${value}::text IS NULL AND FALSE)`
}

/** A `NULL` of type text, mentioning `value`. */
function nothing(value: string): string {
  return `NULLIF(${value}::text, ${value}::text)`
}

/**
 * A self-hosted deployment has tenants, principals and API keys, and no console accounts, approval, plans, account
 * closure or MCP connections.
 */
export const OPEN_ACCOUNT_SQL: AccountSql = {
  // No account can be suspended or rejected.
  developerAccountBlockedSql: never,
  developerAccountSuspendedSql: never,
  // No account, so no approval status.
  developerAccountApprovalStatusSql: nothing,
  // Every tenant is on the `standard` plan: only the deployment limits apply.
  developerAccountPlanSql: (tenant) => `COALESCE(${nothing(tenant)}, 'standard')`,
  // No account rows. Both parameters are referenced so that their types are known.
  DEVELOPER_ACCOUNT_ROLES_SQL:
    "SELECT NULL::text AS principal_id, NULL::text AS role, NULL::text AS status WHERE $1::text IS NULL AND $2::text[] IS NULL AND FALSE",
  // No MCP connections to revoke. Never sent: this build issues no managed keys.
  MCP_CONNECTION_REVOKE_SQL: "SELECT 1 WHERE $1::text IS NULL AND $2::text IS NULL AND FALSE",
  // No closed accounts: nothing is folded and there are no folded rows to add.
  CLOSED_ACCOUNT_NOT_FOLDED_SQL: "",
  closedAccountProviderUsageUnionSql: () => "",
  closedAccountRequestUsageUnionSql: () => "",
  CLOSED_ACCOUNT_REQUEST_ALLOCATION_UNION_SQL: "",
  // No accounts, so no labels: the cost report shows tenant ids.
  DEVELOPER_ACCOUNT_LABELS_SQL: "SELECT NULL::text AS tenant, NULL::text AS label, NULL::text AS plan WHERE FALSE",
}

/**
 * Every tenant of a self-hosted deployment is served with the deployment limits: nobody is on a free tier, nobody holds
 * purchased tokens and no plan can be paused.
 */
export const OPEN_PLAN_SQL: PlanSql = {
  freePlanTenantSql: (tenant) => never(tenant),
  purchasedTokensHeldSql: never,
  // One text column and no rows.
  pausedFreeTierTenantsSql: () => "SELECT NULL::text WHERE FALSE",
  planPausedSql: never,
}
