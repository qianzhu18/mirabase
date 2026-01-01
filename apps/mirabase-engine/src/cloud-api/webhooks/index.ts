import { onChangesCommitted } from "../../change-feed/committed.js"
import type { Engine } from "../../engine.js"
import { runClaimLanes } from "../../jobs/claim-lanes.js"
import { log } from "../../observability/logger.js"
import { deliverWebhook, type WebhookDeliveryHooks } from "./deliver.js"
import { claimWebhook } from "../../webhooks/store.js"

export { sweepWebhookDeliveries } from "../../webhooks/store.js"
export type { WebhookDeliveryHooks } from "./deliver.js"

/** Maximum concurrent deliveries per process. */
export const WEBHOOK_CONCURRENCY = 4
/**
 * Interval of the periodic claim. Within a process a commit wakes the worker; across processes this interval applies.
 */
export const WEBHOOK_INTERVAL_MS = 2_000

export type RunWebhookDeliveriesOptions = {
  readonly signal?: AbortSignal
  readonly hooks?: WebhookDeliveryHooks
  /** Number of concurrent lanes. Defaults to 4. */
  readonly concurrency?: number
  /**
   * Maximum deliveries in this run, including filtered and disabled ones. By default it runs until nothing can be
   * claimed.
   */
  readonly maxDeliveries?: number
}

/**
 * Claims and delivers until no webhook is due, and returns the number of deliveries. Does nothing unless the feature is
 * on and an encryption key is configured. Each lane loops on claim: a webhook that was delivered can take its next
 * batch at once, so a backlog is cleared within one run, while a failed one backs off into the future and is not
 * claimed again in this run.
 */
export async function runWebhookDeliveries(engine: Engine, options: RunWebhookDeliveriesOptions = {}): Promise<number> {
  if (!engine.changeFeed.enabled || engine.webhooks.secrets === undefined) return 0
  return runClaimLanes({
    concurrency: options.concurrency ?? WEBHOOK_CONCURRENCY,
    ...(options.maxDeliveries === undefined ? {} : { budget: options.maxDeliveries }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    claim: () => claimWebhook(engine.db),
    run: async (leased) => {
      try {
        await deliverWebhook(engine, leased, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
        })
      } catch (error) {
        // A failure without a known cause: no outcome is written, and the webhook is retried after the lease expires
        // (`next_attempt_at` is already set to the lease expiry).
        log.error("webhook.delivery_error", { webhook_id: leased.id }, error)
      }
    },
  })
}

export type WebhookWorkerOptions = {
  readonly runWebhookDeliveries?: (signal: AbortSignal) => Promise<void>
  readonly webhookDeliveriesIntervalMs?: number
  readonly subscribeWebhookDeliveries?: (wake: () => void) => () => void
}

/**
 * Hooks for the worker pool, used by the wiring in `server.ts`. An empty object when the
 * feature is off or no encryption key is configured: the pool starts no timer and runs no statement.
 */
export function webhookWorkerOptions(engine: Engine): WebhookWorkerOptions {
  if (!engine.changeFeed.enabled || engine.webhooks.secrets === undefined) return {}
  return {
    webhookDeliveriesIntervalMs: WEBHOOK_INTERVAL_MS,
    runWebhookDeliveries: async (signal) => {
      await runWebhookDeliveries(engine, { signal })
    },
    subscribeWebhookDeliveries: onChangesCommitted,
  }
}
