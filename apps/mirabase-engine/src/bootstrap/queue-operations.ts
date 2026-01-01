import { resolveOperatorNotifyChannels, type OperatorNotifier } from "../costs/operator-notifier.js"
import type { Engine } from "../engine.js"
import { publishQueueGauges, startQueueGauges } from "../jobs/queue-gauges.js"
import { startQueueMetricsEmitter, type QueueMetricsConfig } from "../jobs/queue-metrics.js"
import { readQueueSnapshot } from "../jobs/queue-snapshot.js"
import { log } from "../observability/logger.js"
import { createOperatorNotifier } from "./operator-notifier.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * Operator notifier for the queue watchdog (purges that failed for good). It uses the `MIRABASE_OPERATOR_NOTIFY_*`
 * channels and does not depend on the developer API. Undefined when no channel is configured; the watchdog then only
 * logs.
 */
export function queueOperatorNotifier(env: Env): OperatorNotifier | undefined {
  return createOperatorNotifier(resolveOperatorNotifyChannels(env), env)
}

/**
 * Queue metrics. A process with a worker pool reads the whole queue each period; other processes emit only their own
 * counters.
 *
 * Two outputs from one snapshot:
 * - `/metrics` gauges (`jobs/queue-gauges.ts`), always on in a process with a worker pool, so a deployment that scrapes
 *   Prometheus can alert on a backlog;
 * - EMF on standard output, configured by `resolveQueueMetricsConfig`, off by default.
 * With EMF on, its snapshot also feeds the gauges, so the queue is read once per period, not twice.
 */
export function startQueueMetrics(
  engine: Pick<Engine, "db">,
  config: QueueMetricsConfig | undefined,
  options: { readonly processesJobs: boolean },
): { stop(): Promise<void> } | undefined {
  if (config === undefined) {
    return options.processesJobs ? startQueueGauges({ snapshot: () => readQueueSnapshot(engine.db) }) : undefined
  }
  const emitter = startQueueMetricsEmitter({
    config,
    ...(options.processesJobs
      ? {
          snapshot: async () => {
            const snapshot = await readQueueSnapshot(engine.db)
            publishQueueGauges(snapshot)
            return snapshot
          },
        }
      : {}),
  })
  log.info("queue_metrics.enabled", { interval_ms: config.intervalMs, deployment: config.deployment, cluster: options.processesJobs })
  return emitter
}
