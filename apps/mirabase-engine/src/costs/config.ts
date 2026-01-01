/**
 * Cost alert thresholds. Parsed only when the developer API is enabled (`developer-api/config.ts`).
 *
 * Thresholds decide which alerts the cost page shows. Whether they are pushed depends on the operator notification
 * channels (`MIRABASE_OPERATOR_NOTIFY_*` in `operator-notifier.ts`), which are off by default. An invalid value fails
 * at startup, and the message names only the variable.
 */
export type CostAlertThresholds = {
  /** Today's spend is a spike above this multiple of the previous 7-day daily average. */
  readonly spikeRatio: number
  /** Spend below this amount (USD per day) never counts as a spike. */
  readonly minDailyUsd: number
  /** Alert when one tenant's spend today reaches this amount (USD). */
  readonly tenantDailyUsd: number
  /**
   * Alert when a provider's failure rate over the last hour exceeds this value with at least `minCallsForErrorRate`
   * calls.
   */
  readonly errorRate: number
  readonly minCallsForErrorRate: number
}

export type CostMonitoringConfig = {
  readonly thresholds: CostAlertThresholds
}

export const COST_ALERT_ENV = {
  spikeRatio: "MIRABASE_COST_ALERT_SPIKE_RATIO",
  minDailyUsd: "MIRABASE_COST_ALERT_MIN_DAILY_USD",
  tenantDailyUsd: "MIRABASE_COST_ALERT_TENANT_DAILY_USD",
  errorRate: "MIRABASE_COST_ALERT_ERROR_RATE",
} as const

export const DEFAULT_COST_ALERT_THRESHOLDS: CostAlertThresholds = {
  spikeRatio: 3,
  minDailyUsd: 1,
  tenantDailyUsd: 5,
  errorRate: 0.2,
  minCallsForErrorRate: 20,
}

export class CostMonitoringConfigurationError extends Error {
  override readonly name = "CostMonitoringConfigurationError"
}

type Env = Readonly<Record<string, string | undefined>>

function positive(env: Env, name: string, fallback: number, max: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!/^\d+(\.\d+)?$/u.test(raw) || !(value > 0) || value > max) {
    throw new CostMonitoringConfigurationError(`${name} must be a positive number no greater than ${max}`)
  }
  return value
}

export function resolveCostMonitoringConfig(env: Env): CostMonitoringConfig {
  const thresholds: CostAlertThresholds = {
    spikeRatio: positive(env, COST_ALERT_ENV.spikeRatio, DEFAULT_COST_ALERT_THRESHOLDS.spikeRatio, 1_000),
    minDailyUsd: positive(env, COST_ALERT_ENV.minDailyUsd, DEFAULT_COST_ALERT_THRESHOLDS.minDailyUsd, 1_000_000),
    tenantDailyUsd: positive(env, COST_ALERT_ENV.tenantDailyUsd, DEFAULT_COST_ALERT_THRESHOLDS.tenantDailyUsd, 1_000_000),
    errorRate: positive(env, COST_ALERT_ENV.errorRate, DEFAULT_COST_ALERT_THRESHOLDS.errorRate, 1),
    minCallsForErrorRate: DEFAULT_COST_ALERT_THRESHOLDS.minCallsForErrorRate,
  }
  return { thresholds }
}
