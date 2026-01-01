import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runInTenantScope } from "@mirabase/database"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { PROVIDER_USAGE_SUMS_SQL } from "../costs/cost-facts.js"
import { pricedUsageOf, quotaCostOf, toMicros } from "../costs/call-spend.js"
import { PRICE_TABLE, type PricedUsage, type PriceEntry } from "../costs/price-table.js"
import { newId } from "../ids.js"
import type { ProviderSpendGate } from "../lifecycle/provider-call-events.js"
import type { ProviderCallEstimate, ProviderCallStage } from "../observability/provider-calls.js"
import { ModelQuotaExceededError, type ModelQuota, type ModelQuotaWindow } from "../processing-contracts/quota-exceeded.js"
import { planPolicy } from "../hosted-seam/plan-policy.js"
import { carriedUsageSql, requireHostedPorts } from "../hosted-seam/ports.js"
import type { DeveloperApiLimits } from "./config.js"
import { createTenantPlanCache, isDeveloperPlan, tenantPlanSql, type DeveloperPlan } from "./plans.js"

/**
 * Monthly model quota of the free plan.
 *
 * The only source is the provider call ledger (`provider_call_events`, migration 0071), which the operator cost view
 * also uses. Two quotas are read from it:
 *
 * - `model_tokens`: input and output tokens of language-model calls, the stages in `LLM_TOKEN_STAGES`.
 * - `model_spend_micro_usd`: every billable call priced with `costs/price-table.ts`, using the same conversion as the
 *   cost view (`PROVIDER_USAGE_SUMS_SQL`, `pricesOn`, `costOf`). Usage with no listed price is charged at
 *   `FALLBACK_PRICES`. One money figure covers every unit, so a new billable use needs no new limit.
 *
 * Reserve first, settle later: before each billable call the adapter reserves the estimated usage through `admit` in
 * `lifecycle/provider-call-events.ts`. Under a per-tenant transaction-level lock it reads the month's ledger usage plus
 * unsettled reservations, inserts a `model_budget_reservations` row if the call fits and throws
 * `ModelQuotaExceededError` otherwise, so the call is not sent. The reservation is removed after the call is recorded
 * in the ledger. Concurrent calls therefore cannot exceed the limit together; overshoot comes only from one
 * underestimated call. Language model output is reserved at `MAX_OUTPUT_TOKENS`. A long recording is reserved in full
 * before transcription and rejected whole if it does not fit (`adapters/parsers.ts`).
 *
 * Calls with unknown cost are charged at the reservation: when a call is cancelled or times out the provider may still
 * bill, so settlement records an `estimated` row (`unconfirmedUsage` in `observability/provider-calls.ts`). For the
 * same reason an unsettled reservation counts until the end of the month, even past `expires_at`. Reservations from the
 * previous month are deleted on the next reservation.
 *
 * The free plan also has a daily spend ceiling (`freeModelSpendMicroUsdPerDay`, default 0.5 USD, `off` removes it): the
 * same ledger and prices from 00:00 UTC, checked in the same reservation after the monthly quotas (the day's first call
 * always fits, so one call larger than the ceiling is not refused for good), and reported as the
 * same 429 `quota_exceeded` with `quota: model_spend_micro_usd`, worded "for today" with the next 00:00 UTC.
 *
 * The `standard` plan is unlimited and reserves nothing: the rate limiter's one-minute plan cache answers without SQL.
 * Other callers are not behind this gate.
 */

/** Language model generation stages recorded by `adapters/llm.ts`. `model_tokens` counts only these. */
export const LLM_TOKEN_STAGES = ["answer", "distill", "summarize", "classify", "briefing", "consolidation", "context_plan"] as const satisfies readonly ProviderCallStage[]

export { FALLBACK_PRICES, quotaCostOf } from "../costs/call-spend.js"

const MONTH_START_SQL = "date_trunc('month', now(), 'UTC')"
const DAY_START_SQL = "date_trunc('day', now(), 'UTC')"
const TODAY_TEXT = "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')"
const NEXT_DAY_TEXT = `to_char((${DAY_START_SQL} + interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`
const MONTH_START_TEXT = `to_char(${MONTH_START_SQL} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
const NEXT_MONTH_TEXT = `to_char((${MONTH_START_SQL} + interval '1 month') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`

/** Returns the reservation for one call: tokens (only for `LLM_TOKEN_STAGES`) and micro-USD. */
export function estimateReservation(
  estimate: ProviderCallEstimate,
  day: string,
  table: readonly PriceEntry[] = PRICE_TABLE,
): { readonly tokens: number; readonly microUsd: number } {
  const usage = pricedUsageOf(estimate)
  const isLlm = (LLM_TOKEN_STAGES as readonly string[]).includes(estimate.stage)
  return { tokens: isLlm ? usage.totalTokens : 0, microUsd: toMicros(quotaCostOf(table, estimate.provider, estimate.model, day, usage)) }
}

export type ModelUsageFigure = { readonly used: number; readonly limit: number }

export type ModelUsage = {
  readonly plan: DeveloperPlan
  /** Start of the current month window in UTC; it resets at 00:00 UTC on the first day of the next month. */
  readonly windowStart: string
  readonly resetsAt: string
  /** Both are `undefined` on the `standard` plan, which is unlimited. */
  readonly tokens: ModelUsageFigure | undefined
  readonly spend: ModelUsageFigure | undefined
  /**
   * Today's spend (UTC day) against the plan's daily ceiling (`PlanPolicy.modelSpendPerDay`). `undefined` where
   * `spend` is, and when the ceiling is `off`. Not part of `GET /v2/usage`; a call over it gets 429 `quota_exceeded`.
   */
  readonly dailySpend?: ModelUsageFigure | undefined
  /** 00:00 UTC of the next day, when `dailySpend` starts again. Present with `dailySpend`. */
  readonly dayResetsAt?: string | undefined
}

type LedgerRow = {
  readonly day: string
  readonly provider: string
  readonly model: string
  readonly stage: string
  readonly input_tokens: string | number
  readonly output_tokens: string | number
  readonly total_tokens: string | number
  readonly seconds: number
  readonly images: number
  readonly pages: number
  readonly call_units: number
}

const num = (value: unknown): number => {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Returns this month's usage: the ledger, aggregated by day, model and stage through the `(tenant, created_at)` index
 * of migration 0119, plus reservations. `db` must be scoped to the tenant.
 * Failed calls count too: the ledger records usage once the provider accepts the call.
 */
export async function readSpent(
  db: Queryable,
  tenantId: string,
  table: readonly PriceEntry[] = PRICE_TABLE,
  options: { readonly today?: boolean } = {},
): Promise<{ readonly tokens: number; readonly microUsd: number; readonly todayMicroUsd: number }> {
  // One statement, one snapshot: under READ COMMITTED two separate reads could both miss a call that settles between
  // them, because settlement runs on another connection without the tenant's quota lock.
  // The last branch adds usage from before the same identity closed its account this month (`closed-account-usage.ts`).
  // Reservations are the `kind = 'reserved'` rows: every unsettled one created this month counts, even past
  // `expires_at`.
  // Today's spend (the daily ceiling) is the ledger rows of today's UTC date plus reservations made since 00:00 UTC.
  // Usage carried over from a closed account has no day, so it counts toward the month only. Without `today` (the
  // daily ceiling is off, or the caller needs only the month) the statement is the one from before the ceiling existed,
  // and `todayMicroUsd` is 0.
  const today = options.today === true
  const extra = (sql: string): string => (today ? sql : "")
  const rows = (await db.query<LedgerRow & {
    readonly kind: string
    readonly today: string
    readonly reserved_tokens: string | number
    readonly reserved_micro_usd: string | number
    readonly reserved_today_micro_usd: string | number
  }>(
    `SELECT 'ledger' AS kind, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, provider, model, stage,
            ${PROVIDER_USAGE_SUMS_SQL},
            0::bigint AS reserved_tokens, 0::bigint AS reserved_micro_usd${extra(`, 0::bigint AS reserved_today_micro_usd,
            ${TODAY_TEXT} AS today`)}
       FROM provider_call_events
      WHERE tenant = $1 AND created_at >= ${MONTH_START_SQL}
      GROUP BY 2, 3, 4, 5
     UNION ALL
     SELECT 'reserved', NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0, 0,
            COALESCE(sum(model_tokens), 0)::bigint, COALESCE(sum(spend_micro_usd), 0)::bigint${extra(`,
            COALESCE(sum(spend_micro_usd) FILTER (WHERE created_at >= ${DAY_START_SQL}), 0)::bigint, ${TODAY_TEXT}`)}
       FROM model_budget_reservations WHERE tenant = $1 AND created_at >= ${MONTH_START_SQL}
     UNION ALL
     SELECT 'reserved', NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0, 0,
            ${carriedUsageSql("model_tokens_used", "$1")}, ${carriedUsageSql("model_spend_micro_usd", "$1")}${extra(`, 0::bigint, ${TODAY_TEXT}`)}`,
    [tenantId],
  )).rows
  let tokens = 0
  let usd = 0
  let todayUsd = 0
  let reservedTokens = 0
  let reservedMicroUsd = 0
  let reservedTodayMicroUsd = 0
  for (const row of rows) {
    if (row.kind === "reserved") {
      reservedTokens += num(row.reserved_tokens)
      reservedMicroUsd += num(row.reserved_micro_usd)
      reservedTodayMicroUsd += num(row.reserved_today_micro_usd)
      continue
    }
    const usage: PricedUsage = {
      inputTokens: num(row.input_tokens),
      outputTokens: num(row.output_tokens),
      totalTokens: num(row.total_tokens),
      units: { seconds: num(row.seconds), images: num(row.images), pages: num(row.pages), calls: num(row.call_units) },
    }
    if ((LLM_TOKEN_STAGES as readonly string[]).includes(row.stage)) tokens += usage.totalTokens
    const cost = quotaCostOf(table, row.provider, row.model, row.day, usage)
    usd += cost
    if (today && row.day === row.today) todayUsd += cost
  }
  return {
    tokens: tokens + reservedTokens,
    microUsd: toMicros(usd) + reservedMicroUsd,
    todayMicroUsd: toMicros(todayUsd) + reservedTodayMicroUsd,
  }
}

/**
 * Returns the tenant's model usage and limits for this month, used by `GET /v2/usage` and by the checks before answers
 * and background stages. The ledger is read only on the free plan. `used` includes reservations of calls in flight.
 * `db` must be scoped to the tenant (`scopeEngine(...).db` in a request, `withEngineTenant(...).db` in a worker).
 */
export async function readModelUsage(
  db: Queryable,
  limits: DeveloperApiLimits,
  tenantId: string,
  table: readonly PriceEntry[] = PRICE_TABLE,
): Promise<ModelUsage> {
  // The statement is built before the plan is known, so the daily ceiling is asked for without one.
  const daily = planPolicy().modelSpendPerDay(limits)
  // With the daily ceiling off the statement is the one from before it existed.
  const row = (await db.query<{ readonly plan: string; readonly window_text: string; readonly resets_text: string; readonly day_resets_text?: string }>(
    `SELECT ${tenantPlanSql("$1")} AS plan, ${MONTH_START_TEXT} AS window_text, ${NEXT_MONTH_TEXT} AS resets_text${daily === undefined ? "" : `,
            ${NEXT_DAY_TEXT} AS day_resets_text`}`,
    [tenantId],
  )).rows[0]
  const plan = isDeveloperPlan(row?.plan) ? row.plan : "standard"
  const base = { plan, windowStart: row?.window_text ?? "", resetsAt: row?.resets_text ?? "" }
  // The plan's quotas are the plan policy's (`hosted-seam/plan-policy.ts`): none in the open build, and none with
  // prepaid tokens, where the balance replaces them (`billing/`). Without a quota the ledger is not read.
  const quotas = planPolicy().modelQuotas(limits, plan)
  if (quotas === undefined) return { ...base, tokens: undefined, spend: undefined }
  const spent = await readSpent(db, tenantId, table, { today: daily !== undefined })
  return {
    ...base,
    tokens: { used: spent.tokens, limit: quotas.tokens },
    spend: { used: spent.microUsd, limit: quotas.spendMicroUsd },
    ...(daily === undefined ? {} : { dailySpend: { used: spent.todayMicroUsd, limit: daily }, dayResetsAt: row?.day_resets_text ?? "" }),
  }
}

type Exhausted = { readonly quota: ModelQuota; readonly window: ModelQuotaWindow; readonly resetsAt: string }

/**
 * Returns the exhausted quota, or `undefined` when none is. The monthly quotas come first: when both are used up, the
 * later reset is the one that matters.
 */
function exhaustedQuota(usage: ModelUsage): Exhausted | undefined {
  if (usage.tokens !== undefined && usage.tokens.used >= usage.tokens.limit) return { quota: "model_tokens", window: "month", resetsAt: usage.resetsAt }
  if (usage.spend !== undefined && usage.spend.used >= usage.spend.limit) return { quota: "model_spend_micro_usd", window: "month", resetsAt: usage.resetsAt }
  if (usage.dailySpend !== undefined && usage.dailySpend.used >= usage.dailySpend.limit) {
    return { quota: "model_spend_micro_usd", window: "day", resetsAt: usage.dayResetsAt ?? usage.resetsAt }
  }
  return undefined
}

/**
 * Quick check before calling a model, so an exhausted account gets a clean 429 or pause without running retrieval
 * first. Throws when either quota is used up. The exact check is the per-call reservation (`createModelBudgetGate`).
 */
export async function assertModelBudgetRoom(db: Queryable, limits: DeveloperApiLimits, tenantId: string): Promise<void> {
  const usage = await readModelUsage(db, limits, tenantId)
  // Prepaid tokens: a zero balance, net of reservations for calls in flight, returns 402 before retrieval runs. The
  // exact check is still the per-call reservation (`billing/gate.ts`).
  if (usage.plan === "free" && limits.prepaidBilling === true) {
    // Balance, the key's limit and the account's monthly budget are read in one statement (`assertPrepaidModelRoom` in
    // `billing/gate.ts` of the hosted build).
    await requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.assertModelRoom(db, tenantId, limits)
    return
  }
  const exhausted = exhaustedQuota(usage)
  if (exhausted !== undefined) throw new ModelQuotaExceededError(exhausted.quota, exhausted.resetsAt, undefined, exhausted.window)
}

/**
 * Reports whether the tenant's monthly model quota or today's spend ceiling is exhausted. Background stages use it:
 * dreaming D4 stops; distillation pauses until `modelBudgetPausedUntil`.
 */
export async function modelBudgetExhausted(db: Queryable, limits: DeveloperApiLimits, tenantId: string): Promise<boolean> {
  return await modelBudgetPausedUntil(db, limits, tenantId) !== undefined
}

/**
 * Which window is exhausted and when it starts again (ISO text): the start of next month for the monthly quotas, the next 00:00 UTC
 * for the daily ceiling. `undefined` when nothing is exhausted.
 */
export async function modelBudgetPausedUntil(
  db: Queryable,
  limits: DeveloperApiLimits,
  tenantId: string,
): Promise<{ readonly window: ModelQuotaWindow; readonly resetsAt: string } | undefined> {
  const exhausted = exhaustedQuota(await readModelUsage(db, limits, tenantId))
  return exhausted === undefined ? undefined : { window: exhausted.window, resetsAt: exhausted.resetsAt }
}

type Reservation = {
  readonly stage: ProviderCallStage
  readonly tokens: number
  readonly microUsd: number
  readonly ttlSeconds: number
}

function budgetLock(tenantId: string): readonly string[] {
  return ["developer-model-budget", tenantId]
}

/**
 * Reserves one call. Reservations of one tenant are serialized on a transaction-level lock; inside it the ledger and
 * reservations are read and the row is inserted only if the call fits. Returns the reservation id, or `undefined` when
 * the tenant is not on the free plan. The plan is read again inside the transaction, so the database wins over a stale
 * cache.
 */
export async function reserveModelBudget(
  db: Db,
  limits: DeveloperApiLimits,
  tenantId: string,
  reservation: Reservation,
  table: readonly PriceEntry[] = PRICE_TABLE,
): Promise<string | undefined> {
  return runInTenantScope(tenantId, () => db.transaction(async (tx: Transaction) => {
    await acquireAdvisoryXactLock(tx, budgetLock(tenantId))
    // Unsettled reservations from the previous month no longer count (`readSpent`) and are deleted. Those from this
    // month stay and count even past `expires_at`.
    await tx.query(`DELETE FROM model_budget_reservations WHERE tenant = $1 AND created_at < ${MONTH_START_SQL}`, [tenantId])
    const usage = await readModelUsage(tx, limits, tenantId, table)
    if (usage.tokens === undefined || usage.spend === undefined) return undefined
    if (reservation.tokens > 0 && usage.tokens.used + reservation.tokens > usage.tokens.limit) {
      // The message does not state how much is needed or left. It is returned verbatim in the 429, and narrowed keys
      // can call answer and retrieval, so an integrator's end users must not learn the account's remaining quota. The
      // account owner reads `GET /v2/usage`.
      throw new ModelQuotaExceededError("model_tokens", usage.resetsAt, `this ${reservation.stage} call does not fit in what is left`)
    }
    if (usage.spend.used + reservation.microUsd > usage.spend.limit) {
      throw new ModelQuotaExceededError("model_spend_micro_usd", usage.resetsAt, `this ${reservation.stage} call does not fit in what is left`)
    }
    // The day's first call always fits the daily ceiling (the monthly quota above still bounds it): a long recording
    // that costs more than one day's ceiling would otherwise never be transcribed on the free plan.
    const today = usage.dailySpend
    if (today !== undefined && today.used > 0 && today.used + reservation.microUsd > today.limit) {
      throw new ModelQuotaExceededError(
        "model_spend_micro_usd", usage.dayResetsAt ?? usage.resetsAt, `this ${reservation.stage} call does not fit in what is left`, "day",
      )
    }
    const id = newId("mbr")
    await tx.query(
      `INSERT INTO model_budget_reservations (tenant, id, stage, model_tokens, spend_micro_usd, expires_at)
       VALUES ($1, $2, $3, $4::bigint, $5::bigint, now() + make_interval(secs => $6))`,
      [tenantId, id, reservation.stage, reservation.tokens, reservation.microUsd, reservation.ttlSeconds],
    )
    return id
  }))
}

/**
 * Settles a reservation. Deleting the reservation and inserting the `charge` row happen in one transaction. `charge` is
 * the estimated row for a call with unknown cost (`unconfirmedUsage`) and is written only when this call actually
 * deleted the reservation, so a resent statement never charges twice. On failure neither happens and the reservation
 * keeps counting. Idempotent.
 */
export async function releaseModelBudget(
  db: Db,
  tenantId: string,
  reservationId: string,
  charge?: (tx: Transaction) => Promise<void>,
): Promise<void> {
  const remove = (target: Queryable) => target.query<{ readonly id: string }>(
    "DELETE FROM model_budget_reservations WHERE tenant = $1 AND id = $2 RETURNING id", [tenantId, reservationId])
  await runInTenantScope(tenantId, async () => {
    if (charge === undefined) {
      await remove(db)
      return
    }
    await db.transaction(async (tx: Transaction) => {
      if ((await remove(tx)).rows.length > 0) await charge(tx)
    })
  })
}

/**
 * Creates the quota gate of the developer API, attached to the process ledger recorder (`providerCalls.attachGate` in
 * `server.ts`). The plan comes from a one-minute in-process cache; `standard` passes without estimation or SQL.
 */
export function createModelBudgetGate(
  db: Db,
  limits: DeveloperApiLimits,
  options: { readonly table?: readonly PriceEntry[]; readonly now?: () => Date } = {},
): ProviderSpendGate {
  const plans = createTenantPlanCache(db)
  const table = options.table ?? PRICE_TABLE
  const now = options.now ?? (() => new Date())
  return {
    async reserve(tenant, estimate, ttlSeconds) {
      if (await plans.planOf(tenant) !== "free") return undefined
      const call = await estimate()
      const cost = estimateReservation(call, now().toISOString().slice(0, 10), table)
      const id = await reserveModelBudget(db, limits, tenant, { stage: call.stage, ...cost, ttlSeconds }, table)
      return id === undefined ? undefined : { id, estimate: call }
    },
    release: (tenant, reservationId, charge) => releaseModelBudget(db, tenant, reservationId, charge),
  }
}
