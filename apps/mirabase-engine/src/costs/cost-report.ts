import { evaluateCostAlerts, type CostAlert } from "./alerts.js"
import type { CostAlertThresholds } from "./config.js"
import { addDays, type CostInputs, type ProviderFact } from "./cost-facts.js"
import { allocateInfraCost, INFRA_ALLOCATION_METHOD } from "./infra-allocation.js"
import { costOf, PRICE_TABLE, PRICE_TABLE_VERSION, pricesOn, type PriceEntry } from "./price-table.js"

/**
 * Operator cost report (the JSON of `GET /v2/operator/costs`). Pure: every output number derives from the facts read by
 * `loadCostInputs`.
 *
 * Amounts are USD with 6 decimals, since a single call often costs less than 0.0001 USD.
 */

/**
 * Maps a ledger stage to the report's operation. The three embedding stages merge into one, and manual tidying counts
 * as distillation.
 */
export const OPERATION_OF_STAGE: Readonly<Record<string, string>> = {
  embed_index: "embed",
  embed_reembed: "embed",
  embed_query: "embed",
  rerank: "rerank",
  distill: "distill",
  consolidation: "distill",
  answer: "answer",
  ocr: "ocr",
  asr: "asr",
  summarize: "summarize",
  classify: "classify",
  briefing: "briefing",
  web_search: "web_search",
  context_plan: "context_plan",
}

export function operationOf(stage: string): string {
  return OPERATION_OF_STAGE[stage] ?? "other"
}

export const NO_ROUTE = "(background)"

const usd = (value: number): number => Math.round(value * 1e6) / 1e6
const ratio = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 1e4) / 1e4 : 0)

export type PricedFact = ProviderFact & { readonly usd: number; readonly priced: boolean; readonly operation: string }

/** Multiplies each row's usage by the price in effect on its day. */
export function priceFacts(facts: readonly ProviderFact[], table: readonly PriceEntry[] = PRICE_TABLE): readonly PricedFact[] {
  const cache = new Map<string, ReturnType<typeof pricesOn>>()
  return facts.map((fact) => {
    const key = `${fact.provider}\u0000${fact.model}\u0000${fact.day}`
    let prices = cache.get(key)
    if (prices === undefined) {
      prices = pricesOn(table, fact.provider, fact.model, fact.day)
      cache.set(key, prices)
    }
    const cost = costOf(prices, {
      inputTokens: fact.inputTokens,
      outputTokens: fact.outputTokens,
      totalTokens: fact.totalTokens,
      units: { seconds: fact.seconds, images: fact.images, pages: fact.pages, calls: fact.callUnits },
    })
    return { ...fact, usd: cost.usd, priced: cost.priced, operation: operationOf(fact.stage) }
  })
}

type Breakdown = { name: string; usd: number; calls: number; errors: number; provider?: string }

function breakdown(facts: readonly PricedFact[], keyOf: (fact: PricedFact) => string, provider = false): Breakdown[] {
  const out = new Map<string, Breakdown>()
  for (const fact of facts) {
    const name = keyOf(fact)
    const row = out.get(name) ?? { name, usd: 0, calls: 0, errors: 0, ...(provider ? { provider: fact.provider } : {}) }
    row.usd += fact.usd
    row.calls += fact.calls
    row.errors += fact.errors
    out.set(name, row)
  }
  return [...out.values()]
    .map((row) => ({ ...row, usd: usd(row.usd) }))
    .sort((a, b) => b.usd - a.usd || b.calls - a.calls || a.name.localeCompare(b.name))
}

export type CostReportOptions = {
  readonly thresholds: CostAlertThresholds
  /** The operator's own root tenant, which never counts as free plan. */
  readonly rootTenant?: string
  readonly table?: readonly PriceEntry[]
  readonly topTenants?: number
}

export type CostReport = ReturnType<typeof buildCostReport>

export function buildCostReport(inputs: CostInputs, options: CostReportOptions) {
  const table = options.table ?? PRICE_TABLE
  const today = inputs.now.slice(0, 10)
  const priced = priceFacts(inputs.providerFacts, table)
  const windows = [
    { window: "today" as const, from: today },
    { window: "7d" as const, from: addDays(today, -6) },
    { window: "30d" as const, from: inputs.from },
  ]
  const days: string[] = []
  for (let day = inputs.from; day <= today; day = addDays(day, 1)) days.push(day)
  const infra30 = allocateInfraCost({ infra: inputs.infraFacts, requests: inputs.requestFacts, storage: inputs.storage })
  const labels = new Map(inputs.tenants.map((tenant) => [tenant.tenant, tenant.label]))
  // Free plan = developer accounts whose plan is `free` (same rule as the quota). The operator's root tenant never
  // counts.
  const freeTenants = new Set(inputs.tenants.filter((tenant) => tenant.developer && tenant.plan === "free").map((tenant) => tenant.tenant))
  const freeTier = (tenant: string): boolean => freeTenants.has(tenant) && tenant !== options.rootTenant

  const windowReports = windows.map(({ window, from }) => {
    const inWindow = priced.filter((fact) => fact.day >= from)
    const requests = inputs.requestFacts.filter((fact) => fact.day >= from)
    const windowDays = new Set(days.filter((day) => day >= from))
    const infra = allocateInfraCost({ infra: inputs.infraFacts, requests: inputs.requestFacts, storage: inputs.storage, days: windowDays })
    const model = inWindow.reduce((sum, fact) => sum + fact.usd, 0)
    return {
      window,
      from,
      to: inputs.now,
      total_usd: usd(model + infra.total),
      model_usd: usd(model),
      infra_usd: usd(infra.total),
      calls: inWindow.reduce((sum, fact) => sum + fact.calls, 0),
      errors: inWindow.reduce((sum, fact) => sum + fact.errors, 0),
      requests: requests.reduce((sum, fact) => sum + fact.requests, 0),
      by_provider: breakdown(inWindow, (fact) => fact.provider),
      by_model: breakdown(inWindow, (fact) => fact.model, true),
      by_operation: breakdown(inWindow, (fact) => fact.operation),
    }
  })

  const daily = days.map((day) => {
    const facts = priced.filter((fact) => fact.day === day)
    return {
      day,
      model_usd: usd(facts.reduce((sum, fact) => sum + fact.usd, 0)),
      infra_usd: usd(infra30.byDay.get(day) ?? 0),
      calls: facts.reduce((sum, fact) => sum + fact.calls, 0),
      requests: inputs.requestFacts.filter((fact) => fact.day === day).reduce((sum, fact) => sum + fact.requests, 0),
    }
  })

  type TenantRow = { tenant: string; model: number; calls: number; requests: number; today: number }
  const tenants = new Map<string, TenantRow>()
  const tenantRow = (tenant: string): TenantRow => {
    let row = tenants.get(tenant)
    if (row === undefined) {
      row = { tenant, model: 0, calls: 0, requests: 0, today: 0 }
      tenants.set(tenant, row)
    }
    return row
  }
  for (const fact of priced) {
    if (fact.tenant === null) continue
    const row = tenantRow(fact.tenant)
    row.model += fact.usd
    row.calls += fact.calls
    if (fact.day === today) row.today += fact.usd
  }
  for (const fact of inputs.requestFacts) tenantRow(fact.tenant).requests += fact.requests
  for (const tenant of infra30.byTenant.keys()) tenantRow(tenant)
  const tenantTotals = [...tenants.values()].map((row) => {
    const infra = infra30.byTenant.get(row.tenant) ?? 0
    return {
      tenant_id: row.tenant,
      label: labels.get(row.tenant) ?? null,
      free_tier: freeTier(row.tenant),
      model_usd: usd(row.model),
      infra_usd: usd(infra),
      total_usd: usd(row.model + infra),
      calls: row.calls,
      requests: row.requests,
      active: row.calls > 0 || row.requests > 0,
    }
  }).sort((a, b) => b.total_usd - a.total_usd || a.tenant_id.localeCompare(b.tenant_id))

  const thirty = windowReports[2]
  const active = tenantTotals.filter((row) => row.active)
  const activeCost = active.reduce((sum, row) => sum + row.total_usd, 0)
  const unattributedModel = priced.filter((fact) => fact.tenant === null).reduce((sum, fact) => sum + fact.usd, 0)

  // Endpoints, 30 days. Model spend goes to the route where the call happened (a background job inherits the route of
  // the enqueuing request); infrastructure follows the route's share of the request pool.
  const routes = new Map<string, { requests: number; model: number }>()
  for (const fact of inputs.requestFacts) {
    const row = routes.get(fact.route) ?? { requests: 0, model: 0 }
    row.requests += fact.requests
    routes.set(fact.route, row)
  }
  for (const fact of priced) {
    const route = fact.route ?? NO_ROUTE
    const row = routes.get(route) ?? { requests: 0, model: 0 }
    row.model += fact.usd
    routes.set(route, row)
  }
  const endpoints = [...routes].map(([route, row]) => {
    const infra = infra30.byRoute.get(route) ?? 0
    return {
      route,
      requests: row.requests,
      model_usd: usd(row.model),
      infra_usd: usd(infra),
      usd_per_1k_requests: row.requests > 0 ? usd(((row.model + infra) / row.requests) * 1000) : null,
    }
  }).sort((a, b) => (b.model_usd + b.infra_usd) - (a.model_usd + a.infra_usd) || b.requests - a.requests)

  const free = tenantTotals.filter((row) => row.free_tier)
  const freeUsd30 = free.reduce((sum, row) => sum + row.total_usd, 0)
  const sevenDayFrom = addDays(today, -6)
  const free7 = priced.filter((fact) => fact.tenant !== null && freeTier(fact.tenant) && fact.day >= sevenDayFrom)
    .reduce((sum, fact) => sum + fact.usd, 0)
  const freeInfra7 = allocateInfraCost({
    infra: inputs.infraFacts, requests: inputs.requestFacts, storage: inputs.storage,
    days: new Set(days.filter((day) => day >= sevenDayFrom)),
  })
  const freeInfra7Usd = [...freeInfra7.byTenant].filter(([tenant]) => freeTier(tenant)).reduce((sum, [, value]) => sum + value, 0)
  const freeActive = free.filter((row) => row.active).length

  const unpricedSince = (from: string) => {
    const out = new Map<string, { provider: string; model: string; operation: string; calls: number }>()
    for (const fact of priced) {
      if (fact.priced || fact.day < from) continue
      const key = `${fact.provider}\u0000${fact.model}\u0000${fact.operation}`
      const row = out.get(key) ?? { provider: fact.provider, model: fact.model, operation: fact.operation, calls: 0 }
      row.calls += fact.calls
      out.set(key, row)
    }
    return [...out.values()].sort((a, b) => b.calls - a.calls)
  }
  const unpriced = unpricedSince(inputs.from)

  // Whole-service traffic, activity and storage (operations dashboard). All from facts already read above: the hourly
  // request rollup (`request_usage_hourly`), the model call ledger and the cumulative storage counter.
  const yesterday = addDays(today, -1)
  const trafficWindow = (window: "today" | "yesterday" | "7d" | "30d", from: string, to: string) => {
    const facts = inputs.requestFacts.filter((fact) => fact.day >= from && fact.day <= to)
    const requests = facts.reduce((sum, fact) => sum + fact.requests, 0)
    const serverErrors = facts.reduce((sum, fact) => sum + fact.serverErrors, 0)
    return {
      window,
      requests,
      client_errors: facts.reduce((sum, fact) => sum + fact.clientErrors, 0),
      server_errors: serverErrors,
      server_error_rate: ratio(serverErrors, requests),
    }
  }
  const activeBetween = (from: string, to: string): number => {
    const seen = new Set<string>()
    for (const fact of inputs.requestFacts) if (fact.day >= from && fact.day <= to && fact.requests > 0) seen.add(fact.tenant)
    for (const fact of priced) if (fact.tenant !== null && fact.day >= from && fact.day <= to && fact.calls > 0) seen.add(fact.tenant)
    return seen.size
  }
  const clientErrors7 = new Map<string, { requests: number; clientErrors: number }>()
  for (const fact of inputs.requestFacts) {
    if (fact.day < sevenDayFrom) continue
    const row = clientErrors7.get(fact.tenant) ?? { requests: 0, clientErrors: 0 }
    row.requests += fact.requests
    row.clientErrors += fact.clientErrors
    clientErrors7.set(fact.tenant, row)
  }

  const previousDays = days.filter((day) => day < today && day >= addDays(today, -7))
  const alerts: readonly CostAlert[] = evaluateCostAlerts({
    now: inputs.now,
    thresholds: options.thresholds,
    todayUsd: windowReports[0]?.model_usd ?? 0,
    previousDaysUsd: previousDays.map((day) => daily.find((row) => row.day === day)?.model_usd ?? 0),
    tenantTodayUsd: new Map(tenantTotals.filter((row) => (tenants.get(row.tenant_id)?.today ?? 0) > 0)
      .map((row) => [row.tenant_id, tenants.get(row.tenant_id)?.today ?? 0])),
    tenantLabels: labels,
    health: inputs.health,
    unpriced: unpricedSince(sevenDayFrom),
    infraImportedAt: inputs.infraImportedAt,
  })

  return {
    generated_at: inputs.now,
    currency: "USD" as const,
    price_table: {
      version: PRICE_TABLE_VERSION,
      entries: table.length,
      unconfirmed_entries: table.filter((entry) => !entry.confirmed).length,
    },
    windows: windowReports,
    daily,
    top_tenants: tenantTotals.slice(0, options.topTenants ?? 10).map(({ active: _active, ...row }) => row),
    active_tenants: {
      window: "30d" as const,
      count: active.length,
      total_usd: usd(activeCost),
      usd_per_active_tenant: active.length > 0 ? usd(activeCost / active.length) : null,
      unattributed_model_usd: usd(unattributedModel),
    },
    endpoints,
    free_tier: {
      definition: "developer accounts on the free plan (developer_accounts.plan = 'free'), excluding the operator's root tenant",
      tenants: free.length,
      active_tenants: freeActive,
      usd_30d: usd(freeUsd30),
      usd_per_active_tenant_30d: freeActive > 0 ? usd(freeUsd30 / freeActive) : null,
      projected_month_usd: usd(((free7 + freeInfra7Usd) / 7) * 30),
      share_of_total_30d: ratio(freeUsd30, thirty?.total_usd ?? 0),
    },
    providers: inputs.health.map((row) => ({
      provider: row.provider,
      calls_24h: row.calls24h,
      errors_24h: row.errors24h,
      error_rate_24h: ratio(row.errors24h, row.calls24h),
      error_rate_7d: ratio(row.errors7d, row.calls7d),
      error_rate_1h: ratio(row.errors1h, row.calls1h),
      p50_ms: row.p50Ms,
      p95_ms: row.p95Ms,
    })),
    unpriced,
    infra: {
      source: "aws_cost_explorer" as const,
      imported_at: inputs.infraImportedAt,
      last_day: inputs.infraFacts.at(-1)?.day ?? null,
      usd_30d: usd(infra30.total),
      by_service: [...infra30.byService].map(([service, amount]) => ({ service, usd: usd(amount) }))
        .sort((a, b) => b.usd - a.usd),
      allocation_method: INFRA_ALLOCATION_METHOD,
      unallocated_usd: usd(infra30.unallocated),
      non_usd_skipped: usd(infra30.skippedNonUsd),
    },
    alerts,
    traffic: {
      source: "request_usage_hourly" as const,
      windows: [
        trafficWindow("today", today, today),
        trafficWindow("yesterday", yesterday, yesterday),
        trafficWindow("7d", sevenDayFrom, today),
        trafficWindow("30d", inputs.from, today),
      ],
      client_errors_top_7d: [...clientErrors7]
        .filter(([, row]) => row.clientErrors > 0)
        .map(([tenant, row]) => ({ tenant_id: tenant, requests: row.requests, client_errors: row.clientErrors }))
        .sort((a, b) => b.client_errors - a.client_errors || a.tenant_id.localeCompare(b.tenant_id))
        .slice(0, 10),
      // Not stored in the database: latency percentiles are CloudWatch metrics (`Mirabase/Requests`), and 429 answers
      // are counted with the other 4xx answers. `null` rather than an estimate.
      latency_ms: null,
      rate_limited: null,
    },
    activity: {
      definition: "tenants with at least one metered request or model call in the window (UTC days)",
      today: activeBetween(today, today),
      yesterday: activeBetween(yesterday, yesterday),
      last_7d: activeBetween(sevenDayFrom, today),
      last_30d: activeBetween(inputs.from, today),
    },
    storage: {
      total_bytes: inputs.storage.reduce((sum, row) => sum + row.bytes, 0),
      tenants: inputs.storage.length,
    },
  }
}
