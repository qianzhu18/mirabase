import { COST_ALERT_INTERVAL_MS, dispatchCostAlerts } from "../costs/alert-dispatch.js"
import { operatorNotifyEnabled } from "../costs/operator-notifier.js"
import { resolveDeveloperApiConfig } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import { createOperatorNotifier } from "./operator-notifier.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Starts the cost alert timer. Alerts go out through the operator notifier (`./operator-notifier.ts`). Returns
 * undefined and starts no timer when the developer API is off or no channel is configured.
 */
export function startCostAlertDispatch(
  engine: Pick<Engine, "db">,
  env: Env,
  options: { readonly intervalMs?: number; readonly fetchImpl?: typeof fetch } = {},
): { stop(): void } | undefined {
  const developer = resolveDeveloperApiConfig(env)
  if (developer === undefined) return undefined
  const channels = developer.operatorNotify
  const { thresholds } = developer.costMonitoring
  if (!operatorNotifyEnabled(channels)) return undefined
  const notifier = createOperatorNotifier(channels, env, options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl })
  if (notifier === undefined) return undefined
  const rootTenant = (developer.operator ?? developer.accountApproval)?.rootTenant
  let running = false
  const tick = (): void => {
    if (running) return
    running = true
    void dispatchCostAlerts({ db: engine.db, notifier, thresholds, ...(rootTenant === undefined ? {} : { rootTenant }) })
      .catch((error: unknown) => log.error("cost_alerts.dispatch_failed", undefined, error))
      .finally(() => {
        running = false
      })
  }
  const timer = setInterval(tick, options.intervalMs ?? COST_ALERT_INTERVAL_MS)
  timer.unref?.()
  log.info("cost_alerts.enabled", { webhook: channels.webhookUrl !== undefined, email: channels.emailTo !== undefined })
  return { stop: () => clearInterval(timer) }
}
