import type { CostAlertThresholds } from "./config.js"
import type { ProviderHealth } from "./cost-facts.js"

/**
 * Cost alert rules (pure functions). The cost page computes them on every load; with a channel configured, a periodic
 * job runs the same function and pushes the alerts deduplicated per day (`alert-dispatch.ts`).
 */
export type CostAlertCode =
  | "spend_spike"
  | "tenant_daily_spend"
  | "provider_error_rate"
  | "unpriced_usage"
  | "infra_data_stale"

export type CostAlert = {
  readonly code: CostAlertCode
  readonly severity: "warning" | "critical"
  readonly key: string
  readonly title_zh: string
  readonly title_en: string
  readonly detail: Readonly<Record<string, string | number>>
}

export type AlertInputs = {
  readonly now: string
  readonly thresholds: CostAlertThresholds
  /** Model spend today (UTC, so far). */
  readonly todayUsd: number
  /** Model spend of the 7 full days before today, per day. Missing days count as 0. */
  readonly previousDaysUsd: readonly number[]
  readonly tenantTodayUsd: ReadonlyMap<string, number>
  readonly tenantLabels: ReadonlyMap<string, string | null>
  readonly health: readonly ProviderHealth[]
  /** (provider, model) pairs with usage in the last 7 days but no matching price. */
  readonly unpriced: readonly { readonly provider: string; readonly model: string; readonly calls: number }[]
  readonly infraImportedAt: string | null
}

/**
 * Returns the name used for a tenant in alerts. Alerts go to webhooks and email, often into third-party chat tools, so
 * the full email address is never included: the tenant id, plus the domain when the label is an email. A GitHub login
 * is omitted too.
 */
export function alertTenantLabel(tenant: string, label: string | null): string {
  const at = label?.lastIndexOf("@") ?? -1
  const domain = label !== null && at > 0 ? label.slice(at + 1).trim().toLowerCase() : ""
  return /^[a-z0-9.-]{1,253}$/u.test(domain) ? `${tenant} (@${domain})` : tenant
}

const round = (value: number, digits = 2): number => Math.round(value * 10 ** digits) / 10 ** digits

export function evaluateCostAlerts(input: AlertInputs): readonly CostAlert[] {
  const alerts: CostAlert[] = []
  const { thresholds } = input
  const baseline = input.previousDaysUsd.length === 0
    ? 0
    : input.previousDaysUsd.reduce((sum, value) => sum + value, 0) / input.previousDaysUsd.length
  if (input.todayUsd >= thresholds.minDailyUsd && input.todayUsd > thresholds.spikeRatio * baseline) {
    const ratio = baseline > 0 ? input.todayUsd / baseline : Number.POSITIVE_INFINITY
    alerts.push({
      code: "spend_spike",
      severity: ratio > 2 * thresholds.spikeRatio ? "critical" : "warning",
      key: "spend_spike",
      title_zh: `今日模型花费 ${round(input.todayUsd)} 美元，超过前 7 日日均（${round(baseline)} 美元）的 ${thresholds.spikeRatio} 倍`,
      title_en: `Model spend today of USD ${round(input.todayUsd)} exceeds ${thresholds.spikeRatio}x the 7-day daily average (USD ${round(baseline)})`,
      detail: { today_usd: round(input.todayUsd, 4), baseline_usd: round(baseline, 4), ratio_threshold: thresholds.spikeRatio },
    })
  }
  for (const [tenant, usd] of [...input.tenantTodayUsd].sort((a, b) => b[1] - a[1])) {
    if (usd < thresholds.tenantDailyUsd) continue
    const label = alertTenantLabel(tenant, input.tenantLabels.get(tenant) ?? null)
    alerts.push({
      code: "tenant_daily_spend",
      severity: usd >= 2 * thresholds.tenantDailyUsd ? "critical" : "warning",
      key: `tenant_daily_spend:${tenant}`,
      title_zh: `租户 ${label} 今日模型花费 ${round(usd)} 美元，超过单租户日阈值 ${thresholds.tenantDailyUsd} 美元`,
      title_en: `Tenant ${label} model spend today of USD ${round(usd)} exceeds the daily threshold of USD ${thresholds.tenantDailyUsd}`,
      detail: { tenant_id: tenant, today_usd: round(usd, 4), threshold_usd: thresholds.tenantDailyUsd },
    })
  }
  for (const provider of input.health) {
    if (provider.calls1h < thresholds.minCallsForErrorRate) continue
    const rate = provider.errors1h / provider.calls1h
    const weekly = provider.calls7d === 0 ? 0 : provider.errors7d / provider.calls7d
    if (rate <= thresholds.errorRate || rate <= 3 * weekly) continue
    alerts.push({
      code: "provider_error_rate",
      severity: rate >= 0.5 ? "critical" : "warning",
      key: `provider_error_rate:${provider.provider}`,
      title_zh: `${provider.provider} 近 1 小时失败率 ${round(rate * 100, 1)}%（${provider.errors1h}/${provider.calls1h}），7 日平均 ${round(weekly * 100, 1)}%`,
      title_en: `${provider.provider} error rate over the last hour is ${round(rate * 100, 1)}% (${provider.errors1h}/${provider.calls1h}); 7-day average ${round(weekly * 100, 1)}%`,
      detail: { provider: provider.provider, error_rate_1h: round(rate, 4), error_rate_7d: round(weekly, 4), calls_1h: provider.calls1h },
    })
  }
  const unpriced = new Map<string, { provider: string; model: string; calls: number }>()
  for (const row of input.unpriced) {
    const key = `${row.provider}/${row.model}`
    const merged = unpriced.get(key) ?? { provider: row.provider, model: row.model, calls: 0 }
    merged.calls += row.calls
    unpriced.set(key, merged)
  }
  for (const row of unpriced.values()) {
    alerts.push({
      code: "unpriced_usage",
      severity: "warning",
      key: `unpriced_usage:${row.provider}/${row.model}`,
      title_zh: `${row.provider} 模型 ${row.model} 未定价：${row.calls} 次调用的花费未计入总额`,
      title_en: `${row.provider} model ${row.model} has no price: the spend of ${row.calls} calls is not in the totals`,
      detail: { provider: row.provider, model: row.model, calls: row.calls },
    })
  }
  if (input.infraImportedAt !== null) {
    const ageDays = (Date.parse(input.now) - Date.parse(input.infraImportedAt)) / 86_400_000
    if (ageDays > 3) {
      alerts.push({
        code: "infra_data_stale",
        severity: "warning",
        key: "infra_data_stale",
        title_zh: `基础设施账单已 ${Math.floor(ageDays)} 日未导入，基础设施花费不完整`,
        title_en: `Infrastructure bill last imported ${Math.floor(ageDays)} days ago; infrastructure spend is incomplete`,
        detail: { imported_at: input.infraImportedAt, age_days: Math.floor(ageDays) },
      })
    }
  }
  return alerts
}
