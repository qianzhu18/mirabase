/**
 * SQL about developer accounts: console sign-in accounts, their approval, plan and team roles, account closure, and
 * the MCP connections a person authorizes. Only the hosted service's migrations create those tables, so the fragments
 * come from the build's schema (`schemaBuild().accountSql`, `migrations/schema-sql.ts`): the hosted ones name the
 * tables, the open ones answer what the empty tables would. Every statement that needs one of them is built from the
 * names here, so nothing else has to know which build it is. Each name is documented on `AccountSql`.
 *
 * The functions read `schemaBuild()` at each call, so they follow the edition installed in `migrations/registry.ts` whenever
 * it is bound. The five constants are read when this module loads: they feed other modules' load-time statements, and
 * making them lazy changes those callers (step S2 of `docs/open-core-cutover.md`).
 */
import { schemaBuild } from "../migrations/registry.js"

export { DEVELOPER_TEAM_OWNER_ROLE } from "../migrations/schema-sql.js"

/**
 * SQL condition: the tenant's developer account is suspended or rejected. Every re-check outside the request path uses
 * it: the key re-check inside write transactions, dreaming schedules, job claims and the cost gate. `tenant` must be a
 * constant or a placeholder supplied by the call site.
 */
export function developerAccountBlockedSql(tenant: string): string {
  return schemaBuild().accountSql.developerAccountBlockedSql(tenant)
}

/** SQL condition for suspension only. The request entry (`FIND_API_KEY_SQL`) uses it. */
export function developerAccountSuspendedSql(tenant: string): string {
  return schemaBuild().accountSql.developerAccountSuspendedSql(tenant)
}

/** SQL expression: the approval status of the tenant's developer account (`NULL` for a tenant without one). */
export function developerAccountApprovalStatusSql(tenant: string): string {
  return schemaBuild().accountSql.developerAccountApprovalStatusSql(tenant)
}

/** SQL expression for a tenant's plan; a tenant without an account is `standard` (`tenantPlanSql` in `plans.ts`). */
export function developerAccountPlanSql(tenant: string): string {
  return schemaBuild().accountSql.developerAccountPlanSql(tenant)
}

/** The account rows of principals of one tenant (`assertPrincipalAuthority`). `$1` the tenant, `$2` the principal ids. */
export function developerAccountRolesSql(): string {
  return schemaBuild().accountSql.DEVELOPER_ACCOUNT_ROLES_SQL
}

/** Revokes the MCP connection a key belongs to. `$1` the tenant, `$2` the key id. Only sent for a managed key. */
export function mcpConnectionRevokeSql(): string {
  return schemaBuild().accountSql.MCP_CONNECTION_REVOKE_SQL
}

/** Closed accounts in the cost inputs (`costs/cost-facts.ts`): leaves out tenants whose usage was folded at closure. */
export function closedAccountNotFoldedSql(): string {
  return schemaBuild().accountSql.CLOSED_ACCOUNT_NOT_FOLDED_SQL
}

/** The folded model-call rows, as a `UNION ALL` arm after the live ones. `closedFilter` narrows to one tenant. */
export function closedAccountProviderUsageUnionSql(closedFilter: string): string {
  return schemaBuild().accountSql.closedAccountProviderUsageUnionSql(closedFilter)
}

/** The folded request rows, as a `UNION ALL` arm after the live ones. */
export function closedAccountRequestUsageUnionSql(closedFilter: string): string {
  return schemaBuild().accountSql.closedAccountRequestUsageUnionSql(closedFilter)
}

/** The folded request rows per day and route, for cost allocation. */
export function closedAccountRequestAllocationUnionSql(): string {
  return schemaBuild().accountSql.CLOSED_ACCOUNT_REQUEST_ALLOCATION_UNION_SQL
}

/** One row per tenant with an account: `tenant`, a `label` for the cost report, `plan`. */
export function developerAccountLabelsSql(): string {
  return schemaBuild().accountSql.DEVELOPER_ACCOUNT_LABELS_SQL
}
