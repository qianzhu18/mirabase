import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { log } from "../observability/logger.js"
import type { CostAlert } from "./alerts.js"
import type { CostAlertThresholds } from "./config.js"
import { loadCostInputs } from "./cost-facts.js"
import { buildCostReport } from "./cost-report.js"
import { notifierChannels, type OperatorNotifier } from "./operator-notifier.js"

/**
 * Periodically pushes cost alerts to the operator (started only when a channel is configured,
 * `bootstrap/cost-alerts.ts`).
 *
 * Two tables:
 *
 * - `cost_alert_notifications` (0119): one row per alert per day. An alert counts once a day and again the next day if
 *   it persists.
 * - `cost_alert_deliveries` (0120): delivery of the alert on each channel. A channel that delivered is not sent to
 *   again; a failed channel is retried alone.
 *
 * Each round (15 minutes):
 *
 * 1. Compute the alerts and register today's new alerts with a delivery row per channel (deduplicated by primary key
 *    across replicas).
 * 2. Per channel, under that channel's transaction lock: skip the round if a digest was sent within
 *    `COST_ALERT_CHANNEL_COOLDOWN_MS`; otherwise claim the delivery rows that are due, undelivered and below the retry
 *    limit, and push their next attempt past the backoff. The claim is a lease: other replicas cannot take the rows
 *    meanwhile.
 * 3. Outside the transaction, send one digest with all claimed alerts. Success sets `delivered_at`; a failure is
 *    retried after the backoff (1, 2, 4, 8 hours) and given up with an error log after `COST_ALERT_MAX_ATTEMPTS`
 *    attempts.
 *
 * Time always comes from the caller's `now`, never the database clock.
 */
export const COST_ALERT_INTERVAL_MS = 15 * 60_000
/** Minimum gap between two digests on one channel; also the backoff before the first retry. */
export const COST_ALERT_CHANNEL_COOLDOWN_MS = 60 * 60_000
/** Maximum attempts for one alert on one channel (1 plus backoffs of 1, 2, 4 and 8 hours, about 15 hours in total). */
export const COST_ALERT_MAX_ATTEMPTS = 5
const MAX_BACKOFF_MS = 12 * 60 * 60_000
/** Only alerts from today and yesterday are delivered. An alert that persists reappears as a new day's alert. */
const DELIVERY_HORIZON_DAYS = 1

export function costAlertBackoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, COST_ALERT_CHANNEL_COOLDOWN_MS * 2 ** Math.max(0, attempts - 1))
}

type StoredAlert = {
  readonly alert_key: string
  readonly day: string
  readonly attempts: number
  readonly severity: "warning" | "critical"
  readonly detail: Readonly<Record<string, unknown>>
}

function storedDetail(alert: CostAlert): string {
  // The titles are stored with the row: on a retry after backoff the alert may no longer be in the computed list.
  // Titles never contain a full email address (`alertTenantLabel`).
  return JSON.stringify({ code: alert.code, title_en: alert.title_en, title_zh: alert.title_zh, ...alert.detail })
}

function alertOf(row: StoredAlert): CostAlert {
  const { code, title_en: titleEn, title_zh: titleZh, ...detail } = row.detail
  return {
    code: String(code) as CostAlert["code"],
    severity: row.severity,
    key: row.alert_key,
    title_en: typeof titleEn === "string" ? titleEn : row.alert_key,
    title_zh: typeof titleZh === "string" ? titleZh : row.alert_key,
    detail: Object.fromEntries(Object.entries(detail).filter((entry): entry is [string, string | number] =>
      typeof entry[1] === "string" || typeof entry[1] === "number")),
  }
}

function digest(alerts: readonly CostAlert[], generatedAt: string) {
  const critical = alerts.some((alert) => alert.severity === "critical")
  return {
    kind: "cost_alert",
    subject: `${critical ? "[critical] " : ""}Mirabase cost alerts: ${alerts.length}`,
    text: alerts.map((alert) => `- [${alert.severity}] ${alert.title_en}`).join("\n"),
    data: { generated_at: generatedAt, alerts },
  }
}

/** Returns the alerts delivered to at least one channel in this round, deduplicated by key. */
export async function dispatchCostAlerts(input: {
  readonly db: Db
  readonly notifier: OperatorNotifier
  readonly thresholds: CostAlertThresholds
  readonly rootTenant?: string
  readonly now?: Date
}): Promise<readonly CostAlert[]> {
  const now = input.now ?? new Date()
  const at = now.toISOString()
  const day = at.slice(0, 10)
  const channels = notifierChannels(input.notifier)
  // Alerts look at today, the previous 7 days and the last hour, so 8 days are enough.
  const inputs = await loadCostInputs(input.db, { now, days: 8 })
  const report = buildCostReport(inputs, {
    thresholds: input.thresholds,
    ...(input.rootTenant === undefined ? {} : { rootTenant: input.rootTenant }),
  })
  if (report.alerts.length > 0) {
    const keys = report.alerts.map((alert) => alert.key)
    await runAcrossAllTenants("cost-alert-record", () => input.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO cost_alert_notifications (alert_key, day, severity, detail, created_at)
         SELECT item.alert_key, $2::date, item.severity, item.detail, $3::timestamptz
           FROM unnest($1::text[], $4::text[], $5::jsonb[]) AS item(alert_key, severity, detail)
         ON CONFLICT (alert_key, day) DO NOTHING`,
        [keys, day, at, report.alerts.map((alert) => alert.severity), report.alerts.map(storedDetail)],
      )
      await tx.query(
        `INSERT INTO cost_alert_deliveries (alert_key, day, channel, next_attempt_at, created_at)
         SELECT alert.alert_key, $2::date, channel.name, $3::timestamptz, $3::timestamptz
           FROM unnest($1::text[]) AS alert(alert_key) CROSS JOIN unnest($4::text[]) AS channel(name)
         ON CONFLICT (alert_key, day, channel) DO NOTHING`,
        [keys, day, at, channels.map((channel) => channel.name)],
      )
    }))
  }
  const delivered = new Map<string, CostAlert>()
  for (const channel of channels) {
    for (const alert of await deliverChannel(input.db, channel, now, report.generated_at)) delivered.set(alert.key, alert)
  }
  return [...delivered.values()]
}

async function deliverChannel(
  db: Db,
  channel: { readonly name: string; readonly notifier: OperatorNotifier },
  now: Date,
  generatedAt: string,
): Promise<readonly CostAlert[]> {
  const at = now.toISOString()
  const claimed = await runAcrossAllTenants("cost-alert-claim", () => db.transaction(async (tx) => {
    // The cooldown check and the claim share one lock, so two concurrent replicas send at most one digest in the
    // window.
    await acquireAdvisoryXactLock(tx, ["cost-alert-channel", channel.name])
    const recent = (await tx.query<{ readonly cooling: boolean }>(
      `SELECT COALESCE(max(last_attempt_at) > $2::timestamptz - make_interval(secs => $3), FALSE) AS cooling
         FROM cost_alert_deliveries WHERE channel = $1`,
      [channel.name, at, COST_ALERT_CHANNEL_COOLDOWN_MS / 1000],
    )).rows[0]
    if (recent?.cooling === true) return []
    return (await tx.query<StoredAlert>(
      `WITH due AS (
         SELECT alert_key, day FROM cost_alert_deliveries
          WHERE channel = $1 AND delivered_at IS NULL AND next_attempt_at <= $2::timestamptz AND attempts < $3
            AND day >= ($2::timestamptz AT TIME ZONE 'UTC')::date - $4::int
          ORDER BY day, alert_key
          FOR UPDATE SKIP LOCKED
       ), claimed AS (
         UPDATE cost_alert_deliveries AS delivery
            SET attempts = delivery.attempts + 1, last_attempt_at = $2::timestamptz,
                -- After the n-th failure the backoff is cooldown x 2^(n-1), capped at 12 hours (the same formula as costAlertBackoffMs).
                next_attempt_at = $2::timestamptz + LEAST(
                  make_interval(secs => $5::float8 * power(2, delivery.attempts) / 1000), make_interval(secs => $6))
           FROM due
          WHERE delivery.channel = $1 AND delivery.alert_key = due.alert_key AND delivery.day = due.day
         RETURNING delivery.alert_key, delivery.day, delivery.attempts
       )
       SELECT claimed.alert_key, to_char(claimed.day, 'YYYY-MM-DD') AS day, claimed.attempts, notice.severity, notice.detail
         FROM claimed JOIN cost_alert_notifications AS notice ON notice.alert_key = claimed.alert_key AND notice.day = claimed.day
        ORDER BY claimed.day, claimed.alert_key`,
      [channel.name, at, COST_ALERT_MAX_ATTEMPTS, DELIVERY_HORIZON_DAYS, COST_ALERT_CHANNEL_COOLDOWN_MS, MAX_BACKOFF_MS / 1000],
    )).rows
  }))
  if (claimed.length === 0) return []
  const alerts = claimed.map(alertOf)
  try {
    await channel.notifier.notify(digest(alerts, generatedAt))
  } catch (error) {
    const abandoned = claimed.filter((row) => row.attempts >= COST_ALERT_MAX_ATTEMPTS).length
    log.error("cost_alerts.notify_failed", { channel: channel.name, alerts: alerts.length, abandoned }, error)
    return []
  }
  await runAcrossAllTenants("cost-alert-delivered", () => db.query(
    `UPDATE cost_alert_deliveries SET delivered_at = $3::timestamptz
      WHERE channel = $1 AND (alert_key, day) IN (SELECT * FROM unnest($2::text[], $4::date[]))`,
    [channel.name, claimed.map((row) => row.alert_key), at, claimed.map((row) => row.day)],
  ))
  // The 0119 column keeps its meaning: the alert reached at least one channel.
  await runAcrossAllTenants("cost-alert-notice-delivered", () => db.query(
    `UPDATE cost_alert_notifications SET delivered_at = $2::timestamptz
      WHERE delivered_at IS NULL AND (alert_key, day) IN (SELECT * FROM unnest($1::text[], $3::date[]))`,
    [claimed.map((row) => row.alert_key), at, claimed.map((row) => row.day)],
  ))
  log.info("cost_alerts.sent", { channel: channel.name, alerts: alerts.length, critical: alerts.some((alert) => alert.severity === "critical") })
  return alerts
}

/** Deletes alerts older than 400 days, the ledger retention. Delivery rows cascade. */
export async function sweepExpiredCostAlerts(db: Db): Promise<number> {
  return runAcrossAllTenants("cost-alert-retention", async () => (await db.query<{ readonly alert_key: string }>(
    "DELETE FROM cost_alert_notifications WHERE created_at < now() - interval '400 days' RETURNING alert_key",
  )).rows.length)
}
