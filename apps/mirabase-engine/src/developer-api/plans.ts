import type { Queryable } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { planPolicy, type PlanModelQuotas } from "../hosted-seam/plan-policy.js"
import { developerAccountPlanSql } from "./account-state.js"
import type { DeveloperApiLimits } from "./config.js"

/**
 * Plan of a developer account (`developer_accounts.plan`, migration 0118).
 *
 * - `legacy`: accounts that existed before migration 0118. They use the deployment limits with none of the free plan
 *   quotas. Only operators can move an account into or out of this plan.
 * - `standard`: accounts opened by approval. They use the deployment limits (`DeveloperApiLimits`).
 * - `free`: accounts opened on signup under `MIRABASE_DEVELOPER_SIGNUP_MODE=instant`. What the plan limits is decided by
 *   the build's plan policy (`hosted-seam/plan-policy.ts`), not here.
 *
 * The plan is per team and read from the Owner row only. In an App database `developer_accounts` is empty, so the plan
 * is always `standard`.
 */
export const DEVELOPER_PLANS = ["free", "standard", "legacy"] as const
export type DeveloperPlan = (typeof DEVELOPER_PLANS)[number]

/**
 * Returns the SQL expression for a tenant's plan. `tenant` must be a placeholder or column name supplied by the call
 * site. A tenant without an Owner row is `standard`.
 */
export function tenantPlanSql(tenant: string): string {
  return developerAccountPlanSql(tenant)
}

/**
 * Reports whether this plan is charged tokens when prepaid tokens are on: only the self-signup `free` plan. `standard`
 * and `legacy` accounts are opened by an operator and are not metered.
 */
export function isPrepaidPlan(limits: Pick<DeveloperApiLimits, "prepaidBilling">, plan: DeveloperPlan): boolean {
  return limits.prepaidBilling === true && plan === "free"
}

/**
 * The plan an account is **served** on, for the shared workers' limits (queue length, running jobs, the free-plan
 * pause, the distillation rate and window limit). It differs from the stored plan in one case: a
 * self-signup (`free`) account that holds purchased tokens (an unexpired purchase lot with tokens left,
 * `purchasedTokensHeldSql` in `jobs/plan-sql.ts`) is served like `standard`. The stored plan still decides metering
 * (`isPrepaidPlan`): the account keeps paying tokens for what it uses. Request rates follow the balance tier
 * (`billingRateLimits`), which applies the same rule (`purchased > 0` -> the deployment's rates).
 *
 * When the purchased tokens are spent, refunded, charged back or expire, the account is on the free tier again. With
 * prepaid tokens off nothing is ever purchased and this is the stored plan.
 */
export function servicePlan(plan: DeveloperPlan, holdsPurchasedTokens: boolean): DeveloperPlan {
  return plan === "free" && holdsPurchasedTokens ? "standard" : plan
}

export function isDeveloperPlan(value: unknown): value is DeveloperPlan {
  return value === "free" || value === "standard" || value === "legacy"
}

/**
 * Returns the limits in effect for a plan, by the build's plan policy (`hosted-seam/plan-policy.ts`). The open build
 * has one plan and returns the deployment limits as they are.
 */
export function planLimits(limits: DeveloperApiLimits, plan: DeveloperPlan): DeveloperApiLimits {
  return planPolicy().limitsFor(limits, plan)
}

/**
 * Returns the two monthly model quota limits (`model-budget.ts`) of the build's plan policy; `undefined` means the plan
 * is unlimited (every plan of the open build).
 */
export function modelQuotas(limits: DeveloperApiLimits, plan: DeveloperPlan): PlanModelQuotas | undefined {
  return planPolicy().modelQuotas(limits, plan)
}

/**
 * Reads a plan across tenants, for call sites such as rate limiting and the cost gate that are not in the tenant's
 * scope. The lookup key is the tenant id and only an enum is returned.
 */
export async function readTenantPlan(db: Queryable, tenantId: string): Promise<DeveloperPlan> {
  const row = (await runAcrossAllTenants("developer-plan-read", () =>
    db.query<{ readonly plan: string }>(`SELECT ${tenantPlanSql("$1")} AS plan`, [tenantId]))).rows[0]
  return isDeveloperPlan(row?.plan) ? row.plan : "standard"
}

const PLAN_CACHE_TTL_MS = 60_000
const PLAN_CACHE_MAX = 10_000

export type TenantPlanCache = {
  /**
   * Cached in process for one minute. A plan change reaches rate limits within a minute; quotas checked in the database
   * apply at once.
   */
  planOf(tenantId: string): Promise<DeveloperPlan>
  readonly size: () => number
}

export function createTenantPlanCache(db: Queryable, now: () => number = () => Date.now()): TenantPlanCache {
  const cache = new Map<string, { readonly plan: DeveloperPlan; readonly at: number }>()
  return {
    async planOf(tenantId) {
      const hit = cache.get(tenantId)
      const at = now()
      if (hit !== undefined && at - hit.at < PLAN_CACHE_TTL_MS) return hit.plan
      const plan = await readTenantPlan(db, tenantId)
      if (cache.size >= PLAN_CACHE_MAX) cache.clear()
      cache.set(tenantId, { plan, at })
      return plan
    },
    size: () => cache.size,
  }
}

/** Returns 00:00 UTC on the first day of the next month as ISO text. */
export function nextMonthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
}
