import type { Queryable } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import {
  closedAccountNotFoldedSql,
  closedAccountRequestAllocationUnionSql,
  closedAccountProviderUsageUnionSql,
  closedAccountRequestUsageUnionSql,
  developerAccountLabelsSql,
} from "../developer-api/account-state.js"
import { isDeveloperPlan, type DeveloperPlan } from "../developer-api/plans.js"

/**
 * Raw facts for the cost report: read from the database, aggregated per UTC day and handed to the pure functions
 * (`cost-report.ts`, `tenant-usage.ts`) for pricing, ranking and alerts.
 *
 * All reads cross tenants (operator view). Aggregation per day happens in SQL: prices change only at UTC midnight
 * (`price-table.ts`), so summing per day and then pricing equals pricing per row, with far fewer rows returned.
 *
 * Scale: 30 days × tenant × route × model × stage. This fits one read for hundreds of tenants; thousands of active
 * tenants need a daily rollup table.
 */

export type ProviderFact = {
  readonly day: string
  readonly tenant: string | null
  /** Set only when reading by key (single-tenant view). */
  readonly apiKeyId: string | null
  readonly route: string | null
  readonly provider: string
  readonly model: string
  readonly stage: string
  readonly calls: number
  readonly errors: number
  /** Input tokens normalized per row: for a row with a total but no input (rerank), the total counts as input. */
  readonly inputTokens: number
  readonly outputTokens: number
  /** Total tokens normalized per row: input + output when the row has no total. */
  readonly totalTokens: number
  readonly seconds: number
  readonly images: number
  readonly pages: number
  readonly callUnits: number
  /** Number of calls with a latency and the sum of their latencies, for the average. */
  readonly timedCalls: number
  readonly latencyMsSum: number
}

export type RequestFact = {
  readonly day: string
  readonly tenant: string
  readonly route: string
  readonly apiKeyId: string | null
  readonly requests: number
  readonly clientErrors: number
  readonly serverErrors: number
}

export type InfraFact = {
  readonly day: string
  readonly service: string
  readonly amount: number
  readonly currency: string
}

export type ProviderHealth = {
  readonly provider: string
  readonly calls1h: number
  readonly errors1h: number
  readonly calls24h: number
  readonly errors24h: number
  readonly calls7d: number
  readonly errors7d: number
  readonly p50Ms: number | null
  readonly p95Ms: number | null
}

export type TenantInfo = {
  readonly tenant: string
  /** Owner's email or GitHub login. Shown to the operator only. */
  readonly label: string | null
  /** Has a developer API account (self-service or created by the operator). */
  readonly developer: boolean
  /**
   * Plan of the account (`developer_accounts.plan` from migration 0118, read from the Owner row; same rule as the
   * limits in `developer-api/plans.ts`). The free plan in the cost report is `free`; `standard` accounts are not
   * included.
   */
  readonly plan: DeveloperPlan
}

export type CostInputs = {
  /** ISO time; the report's "now". */
  readonly now: string
  readonly from: string
  readonly providerFacts: readonly ProviderFact[]
  readonly requestFacts: readonly RequestFact[]
  readonly infraFacts: readonly InfraFact[]
  readonly storage: readonly { readonly tenant: string; readonly bytes: number }[]
  readonly tenants: readonly TenantInfo[]
  readonly health: readonly ProviderHealth[]
  readonly infraImportedAt: string | null
}

export type CostInputQuery = {
  readonly now: Date
  readonly days: number
  readonly tenant?: string
  /**
   * Split by key. Only for the single-tenant view: across all tenants it multiplies the row count by the number of
   * keys.
   */
  readonly byKey?: boolean
}

/**
 * Normalizes ledger usage per row and sums it. Shared by the cost report and the free plan's model quota
 * (`developer-api/model-budget.ts`), so quota spend and operator cost are the same number. For a row with only input or
 * only a total (rerank), the total counts as input; a row without a total uses input + output.
 */
export const PROVIDER_USAGE_SUMS_SQL = `COALESCE(sum(COALESCE(input_tokens, CASE WHEN output_tokens IS NULL THEN total_tokens END)), 0) AS input_tokens,
              COALESCE(sum(output_tokens), 0) AS output_tokens,
              COALESCE(sum(COALESCE(total_tokens, input_tokens + output_tokens, input_tokens, output_tokens)), 0) AS total_tokens,
              COALESCE(sum(units) FILTER (WHERE unit = 'seconds'), 0)::float8 AS seconds,
              COALESCE(sum(units) FILTER (WHERE unit = 'images'), 0)::float8 AS images,
              COALESCE(sum(units) FILTER (WHERE unit = 'pages'), 0)::float8 AS pages,
              COALESCE(sum(units) FILTER (WHERE unit = 'calls'), 0)::float8 AS call_units`

const DAY_MS = 86_400_000

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function addDays(day: string, days: number): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS))
}

const num = (value: unknown): number => {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

export async function loadCostInputs(db: Queryable, query: CostInputQuery): Promise<CostInputs> {
  const today = utcDay(query.now)
  const from = addDays(today, -(query.days - 1))
  const start = `${from}T00:00:00Z`
  const end = query.now.toISOString()
  const tenant = query.tenant
  const byKey = query.byKey === true
  return runAcrossAllTenants("cost-report-read", async () => {
    const params: unknown[] = [start, end]
    const tenantFilter = tenant === undefined ? "" : ` AND tenant = $${params.push(tenant)}`
    const keyColumn = byKey ? "api_key_id" : "NULL::text"
    const closedFilter = tenant === undefined ? "" : ` AND closed_tenant = $${params.length}`
    const provider = await db.query<Record<string, unknown>>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, tenant, ${keyColumn} AS api_key_id, route,
              provider, model, stage,
              count(*) AS calls,
              count(*) FILTER (WHERE outcome = 'error') AS errors,
              ${PROVIDER_USAGE_SUMS_SQL},
              count(latency_ms) AS timed_calls,
              COALESCE(sum(latency_ms), 0) AS latency_ms_sum
         FROM provider_call_events
        WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz${tenantFilter}${closedAccountNotFoldedSql()}
        GROUP BY 1, 2, 3, 4, 5, 6, 7${closedAccountProviderUsageUnionSql(closedFilter)}`,
      params,
    )
    const requests = await db.query<Record<string, unknown>>(
      `SELECT to_char(hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, tenant, route,
              ${byKey ? "NULLIF(api_key_id, '')" : "NULL::text"} AS api_key_id,
              sum(requests) AS requests, sum(client_errors) AS client_errors, sum(server_errors) AS server_errors
         FROM request_usage_hourly
        WHERE hour >= $1::timestamptz AND hour < $2::timestamptz${tenantFilter}${closedAccountNotFoldedSql()}
        GROUP BY 1, 2, 3, 4${closedAccountRequestUsageUnionSql(closedFilter)}`,
      params,
    )
    const infra = await db.query<Record<string, unknown>>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, service, amount::float8 AS amount, currency
         FROM infra_cost_daily
        WHERE source = 'aws_cost_explorer' AND day >= $1::date AND day <= $2::date
        ORDER BY day, service`,
      [from, today],
    )
    const imported = await db.query<{ readonly imported_at: string | null }>(
      `SELECT to_char(max(imported_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS imported_at FROM infra_cost_daily`,
    )
    // Storage share: the cumulative `storage_bytes` counter owned by quota accounting, read-only here.
    const storage = await db.query<Record<string, unknown>>(
      `SELECT tenant, sum(used) AS bytes FROM api_usage_counters
        WHERE metric = 'storage_bytes' AND window_start = 'epoch'::timestamptz
        GROUP BY tenant HAVING sum(used) > 0`,
    )
    const tenants = await db.query<Record<string, unknown>>(
      developerAccountLabelsSql(),
    )
    const healthParams: unknown[] = [end]
    const healthTenant = tenant === undefined ? "" : ` AND tenant = $${healthParams.push(tenant)}`
    const health = await db.query<Record<string, unknown>>(
      `SELECT provider,
              count(*) FILTER (WHERE created_at >= $1::timestamptz - interval '1 hour') AS calls_1h,
              count(*) FILTER (WHERE created_at >= $1::timestamptz - interval '1 hour' AND outcome = 'error') AS errors_1h,
              count(*) FILTER (WHERE created_at >= $1::timestamptz - interval '24 hours') AS calls_24h,
              count(*) FILTER (WHERE created_at >= $1::timestamptz - interval '24 hours' AND outcome = 'error') AS errors_24h,
              count(*) AS calls_7d,
              count(*) FILTER (WHERE outcome = 'error') AS errors_7d,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms)
                FILTER (WHERE created_at >= $1::timestamptz - interval '24 hours') AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)
                FILTER (WHERE created_at >= $1::timestamptz - interval '24 hours') AS p95
         FROM provider_call_events
        WHERE created_at >= $1::timestamptz - interval '7 days' AND created_at < $1::timestamptz${healthTenant}
        GROUP BY provider
        ORDER BY provider`,
      healthParams,
    )
    return {
      now: end,
      from,
      providerFacts: provider.rows.map((row) => ({
        day: String(row["day"]),
        tenant: row["tenant"] === null ? null : String(row["tenant"]),
        apiKeyId: row["api_key_id"] === null ? null : String(row["api_key_id"]),
        route: row["route"] === null ? null : String(row["route"]),
        provider: String(row["provider"]),
        model: String(row["model"]),
        stage: String(row["stage"]),
        calls: num(row["calls"]),
        errors: num(row["errors"]),
        inputTokens: num(row["input_tokens"]),
        outputTokens: num(row["output_tokens"]),
        totalTokens: num(row["total_tokens"]),
        seconds: num(row["seconds"]),
        images: num(row["images"]),
        pages: num(row["pages"]),
        callUnits: num(row["call_units"]),
        timedCalls: num(row["timed_calls"]),
        latencyMsSum: num(row["latency_ms_sum"]),
      })),
      requestFacts: requests.rows.map((row) => ({
        day: String(row["day"]),
        tenant: String(row["tenant"]),
        route: String(row["route"]),
        apiKeyId: row["api_key_id"] === null ? null : String(row["api_key_id"]),
        requests: num(row["requests"]),
        clientErrors: num(row["client_errors"]),
        serverErrors: num(row["server_errors"]),
      })),
      infraFacts: infra.rows.map((row) => ({
        day: String(row["day"]),
        service: String(row["service"]),
        amount: num(row["amount"]),
        currency: String(row["currency"]),
      })),
      storage: storage.rows.map((row) => ({ tenant: String(row["tenant"]), bytes: num(row["bytes"]) })),
      tenants: tenants.rows.map((row) => ({
        tenant: String(row["tenant"]),
        label: row["label"] === null ? null : String(row["label"]),
        developer: true,
        plan: isDeveloperPlan(row["plan"]) ? row["plan"] : "standard",
      })),
      health: health.rows.map((row) => ({
        provider: String(row["provider"]),
        calls1h: num(row["calls_1h"]),
        errors1h: num(row["errors_1h"]),
        calls24h: num(row["calls_24h"]),
        errors24h: num(row["errors_24h"]),
        calls7d: num(row["calls_7d"]),
        errors7d: num(row["errors_7d"]),
        p50Ms: row["p50"] === null ? null : Math.round(num(row["p50"])),
        p95Ms: row["p95"] === null ? null : Math.round(num(row["p95"])),
      })),
      infraImportedAt: imported.rows[0]?.imported_at ?? null,
    }
  })
}

/**
 * Loads request counts per day and route for all tenants. The single-tenant view needs the full request shares to
 * allocate infrastructure cost.
 */
export async function loadRequestFactsForAllocation(db: Queryable, query: { readonly now: Date; readonly days: number }): Promise<readonly RequestFact[]> {
  const today = utcDay(query.now)
  const from = addDays(today, -(query.days - 1))
  const rows = await runAcrossAllTenants("cost-report-read", () => db.query<Record<string, unknown>>(
    `SELECT to_char(hour AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, tenant, route, sum(requests) AS requests
       FROM request_usage_hourly
      WHERE hour >= $1::timestamptz AND hour < $2::timestamptz${closedAccountNotFoldedSql()}
      GROUP BY 1, 2, 3${closedAccountRequestAllocationUnionSql()}`,
    [`${from}T00:00:00Z`, query.now.toISOString()],
  ))
  return rows.rows.map((row) => ({
    day: String(row["day"]),
    tenant: String(row["tenant"]),
    route: String(row["route"]),
    apiKeyId: null,
    requests: num(row["requests"]),
    clientErrors: 0,
    serverErrors: 0,
  }))
}
