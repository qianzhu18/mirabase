/**
 * SQL about plans: which accounts are on the free tier, and whether new work of a plan is paused. Plans belong to
 * developer accounts, which only the hosted service's migrations create, so the fragments come from the build's schema
 * (`schemaBuild().planSql`, `migrations/schema-sql.ts`): in the open build no tenant is on the free tier and nothing is
 * paused. Users: the claim (`fencing.ts`), the plan pause (`plan-pauses.ts`), the queue limit
 * (`cloud-api/usage-counters.ts`) and the distillation rate (`ingest/stage-distill.ts`). Each name is documented on
 * `PlanSql`.
 *
 * Each function reads `schemaBuild()` at the call, so nothing is fixed when this module loads.
 *
 * With prepaid tokens off (`FreeTierOptions.prepaidBilling` unset) every statement stays exactly as it was before prepaid
 * tokens existed (`billing-off.test.ts`, `billing-off-surface.test.ts`: no statement names a billing table).
 */
import { schemaBuild } from "../migrations/registry.js"
import type { FreeTierOptions } from "../migrations/schema-sql.js"

export type { FreeTierOptions } from "../migrations/schema-sql.js"

/** SQL condition: the tenant (a column or placeholder of the call site) is on the free tier for the shared workers. */
export function freePlanTenantSql(tenant: string, options: FreeTierOptions = {}): string {
  return schemaBuild().planSql.freePlanTenantSql(tenant, options)
}

/** SQL condition: the tenant holds purchased tokens (always false with prepaid tokens off). */
export function purchasedTokensHeldSql(tenant: string): string {
  return schemaBuild().planSql.purchasedTokensHeldSql(tenant)
}

/** `SELECT` of the free-tier tenants with queued jobs while the free plan is paused. One column, `tenant`. */
export function pausedFreeTierTenantsSql(options: FreeTierOptions = {}): string {
  return schemaBuild().planSql.pausedFreeTierTenantsSql(options)
}

/** SQL condition: an operator paused new work of the plan `plan` (a column or placeholder of the call site). */
export function planPausedSql(plan: string): string {
  return schemaBuild().planSql.planPausedSql(plan)
}
