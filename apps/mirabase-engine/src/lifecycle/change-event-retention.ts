import { runAcrossAllTenants } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { sweepExpiredBranches } from "./branch-retention.js"
import { log } from "../observability/logger.js"
import { sweepExpiredAccessEvents } from "./access-event-retention.js"
import { sweepFinishedTreeJobs } from "../tree-jobs/store.js"
import { sweepExportArtifacts } from "../tree-jobs/export-store.js"
import { sweepWebhookDeliveries } from "../webhooks/store.js"
import { sweepDreamingRetention } from "../dreaming/index.js"
import { hostedPorts, type BillingSweepRunner } from "../hosted-seam/ports.js"
import { sweepExpiredRequestLogs } from "../request-logs/store.js"
import { sweepExpiredTraceQueries } from "../request-logs/trace-retention.js"

/** Change events are kept for 90 days; an expired cursor gets 410 `cursor_expired`. */
export const CHANGE_EVENT_RETENTION_DAYS = 90

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes expired change events across tenants. `space_change_heads` is untouched and sequence numbers never go back;
 * the read path uses it to detect an expired cursor.
 *
 * The table has a lifecycle write fence: deleting rows of a tenant in deletion would throw and roll back the whole
 * batch, so those tenants are filtered out first. One transaction per batch; `SKIP LOCKED` lets replicas work on
 * different rows.
 */
export async function sweepExpiredChangeEvents(
  engine: Pick<Engine, "db" | "changeFeed">,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  if (!engine.changeFeed.enabled) return 0
  const { db } = engine
  const days = input.retentionDays ?? CHANGE_EVENT_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("change-events-retention", () =>
      db.transaction(async (tx) => {
        const result = await tx.query<{ readonly seq: string }>(
          `WITH expired AS (
             SELECT event.tenant, event.space_id, event.seq FROM space_change_events AS event
              WHERE event.created_at < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state
                   WHERE state.tenant = event.tenant AND state.state <> 'active'
                )
              ORDER BY event.created_at
              LIMIT $2
              FOR UPDATE OF event SKIP LOCKED
           )
           DELETE FROM space_change_events AS event USING expired
            WHERE event.tenant = expired.tenant AND event.space_id = expired.space_id AND event.seq = expired.seq
           RETURNING event.seq::text AS seq`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}

/**
 * Retention for the developer API, run by the wiring in `server-runtime.ts`. Each step is a no-op
 * when its switch is off.
 *
 * The steps for product analytics, closed-account tombstones and prepaid tokens belong to the hosted build
 * (`hosted-seam/ports.ts`). `billing` is the worker's runner with the operator notification channel; without it the sweep
 * runs with no channel.
 */
export async function sweepDeveloperRetention(engine: Engine, signal: AbortSignal, billing?: BillingSweepRunner): Promise<void> {
  const hosted = hostedPorts()
  const expiredAccess = await sweepExpiredAccessEvents(engine, { signal })
  if (expiredAccess > 0) log.info("access_events.retention_swept", { deleted: expiredAccess })
  const expiredRequests = engine.changeFeed.enabled ? await sweepExpiredRequestLogs(engine, { signal }) : 0
  if (expiredRequests > 0) log.info("request_logs.retention_swept", { deleted: expiredRequests })
  // The query text of search traces is the caller's content and is kept as long as the request log; the rows stay.
  const clearedQueries = engine.changeFeed.enabled ? await sweepExpiredTraceQueries(engine, { signal }) : 0
  if (clearedQueries > 0) log.info("recall_traces.query_retention_swept", { cleared: clearedQueries })
  const expiredChanges = await sweepExpiredChangeEvents(engine, { signal })
  if (expiredChanges > 0) log.info("change_events.retention_swept", { deleted: expiredChanges })
  const expiredProductEvents = await hosted?.retention.sweepProductEvents(engine, { signal }) ?? 0
  if (expiredProductEvents > 0) log.info("product_events.retention_swept", { deleted: expiredProductEvents })
  const expiredLogins = await hosted?.retention.sweepConsoleLoginTraces(engine, { signal }) ?? 0
  if (expiredLogins > 0) log.info("developer_login.retention_swept", { deleted: expiredLogins })
  if (engine.changeFeed.enabled && hosted !== undefined) {
    const closed = await hosted.retention.sweepClosedAccounts(engine.db)
    if (closed.tombstones + closed.ledgerRows > 0) {
      log.info("developer_closed_accounts.retention_swept", { tombstones: closed.tombstones, ledger_rows: closed.ledgerRows })
    }
  }
  // Whenever the hosted build has the tables, not only where the switch is on: expired codes and tokens left from a
  // time it was on, or written by the API role while this worker has it off, still age out.
  const oauth = await hosted?.retention.sweepMcpOAuth?.(engine) ?? 0
  if (oauth > 0) log.info("mcp_oauth.retention_swept", { deleted: oauth })
  await sweepExpiredBranches(engine, { signal })
  // Export artifacts: the object is deleted first, then the columns are cleared; the job row itself is deleted after 7
  // days.
  const artifacts = engine.changeFeed.enabled ? await sweepExportArtifacts(engine.db, engine.objects, signal) : 0
  if (artifacts > 0) log.info("tree_jobs.export_artifacts_swept", { cleared: artifacts })
  const finishedJobs = engine.changeFeed.enabled ? await sweepFinishedTreeJobs(engine.db, { signal }) : 0
  if (finishedJobs > 0) log.info("tree_jobs.retention_swept", { deleted: finishedJobs })
  const deliveries = engine.changeFeed.enabled ? await sweepWebhookDeliveries(engine.db, { signal }) : 0
  if (deliveries > 0) log.info("webhook_deliveries.retention_swept", { deleted: deliveries })
  // Dreaming runs are kept 90 days and dangling derived state is swept daily; statements are sent only when both
  // switches are on.
  await sweepDreamingRetention(engine, signal)
  if (billing !== undefined) await billing(engine, signal)
  else await hosted?.retention.sweepBilling(engine, signal)
}
