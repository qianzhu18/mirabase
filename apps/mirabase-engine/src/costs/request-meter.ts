import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { log } from "../observability/logger.js"

/**
 * Developer API request counts per hour, route and key (`request_usage_hourly`, migration 0119).
 *
 * The cost report needs them as the denominator of cost per thousand requests and to allocate infrastructure by request
 * share. Written like the model call ledger: recorded synchronously at the end of the request, accumulated in memory
 * per key and upserted in batches; a batch that cannot be written is dropped with a log line and never slows the
 * request.
 *
 * Three separate accounts that are never added together:
 * - Quota: `writes` and `storage_bytes` in `api_usage_counters`, recorded on write; the free plan's `model_tokens` is
 *   counted from the model call ledger `provider_call_events` (`developer-api/plans.ts`).
 * - This table: request counts, only a denominator for cost allocation and not part of any limit. The in-process hop of
 *   MCP calling `/v2` is not counted again.
 * - Product events `developer_product_events`: milestones, one row per tenant and kind, not counters.
 * Only authenticated requests with a tenant are counted, so anonymous traffic cannot grow the table.
 */
export type RequestMeterEntry = {
  readonly tenant: string
  readonly route: string
  readonly apiKeyId: string | undefined
  readonly status: number
}

export interface RequestMeter {
  /** Synchronous; never throws. */
  record(entry: RequestMeterEntry): void
}

export type RequestMeterRecorder = RequestMeter & {
  flush(): Promise<void>
  close(): Promise<void>
  attach(db: Db): void
  readonly pending: number
  readonly dropped: number
}

type Bucket = {
  tenant: string
  hour: string
  route: string
  apiKeyId: string
  requests: number
  clientErrors: number
  serverErrors: number
}

const HOUR_MS = 3_600_000

/**
 * Per-tenant cap on buckets within one batch window (15 seconds). A bucket is tenant × hour × route × key; with only
 * the global `maxKeys`, one tenant with many keys and routes could fill every bucket and cause other tenants' requests
 * to be dropped. A tenant over its share has new (route, key) combinations folded into its own overflow bucket
 * (`OVERFLOW_ROUTE`, no key): the request count is kept and only the breakdown is lost. Defaults to a tenth of the
 * global limit.
 */
export const OVERFLOW_ROUTE = "OTHER /*"
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/
const SAFE_ROUTE = /^[A-Z]{3,7} \/[A-Za-z0-9_./:*{}+?-]{0,190}$/

const UPSERT_SQL = `
INSERT INTO request_usage_hourly (tenant, hour, route, api_key_id, requests, client_errors, server_errors)
SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::bigint[])
ON CONFLICT (tenant, hour, route, api_key_id) DO UPDATE SET
  requests = request_usage_hourly.requests + EXCLUDED.requests,
  client_errors = request_usage_hourly.client_errors + EXCLUDED.client_errors,
  server_errors = request_usage_hourly.server_errors + EXCLUDED.server_errors`

export function createRequestMeter(
  db: Db | undefined,
  options: {
    readonly flushIntervalMs?: number
    readonly maxKeys?: number
    readonly maxKeysPerTenant?: number
    readonly now?: () => number
  } = {},
): RequestMeterRecorder {
  let target = db
  const flushIntervalMs = options.flushIntervalMs ?? 15_000
  const maxKeys = Math.max(1, options.maxKeys ?? 10_000)
  const maxKeysPerTenant = Math.max(1, options.maxKeysPerTenant ?? Math.floor(maxKeys / 10))
  // Overflow buckets, one per tenant per hour, do not count toward `maxKeys`; they have their own hard cap so memory
  // stays bounded.
  const maxOverflowKeys = maxKeys
  const now = options.now ?? Date.now
  const buckets = new Map<string, Bucket>()
  /**
   * Per tenant in this window: normal buckets held, requests folded into the overflow bucket, and requests dropped
   * because even that was full. Reset on flush.
   */
  const tenantKeys = new Map<string, number>()
  const folded = new Map<string, number>()
  const droppedByTenant = new Map<string, number>()
  let overflowKeys = 0
  let dropped = 0
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined

  const write = async (rows: readonly Bucket[]): Promise<void> => {
    const current = target
    if (current === undefined) return
    const params = [
      rows.map((row) => row.tenant),
      rows.map((row) => row.hour),
      rows.map((row) => row.route),
      rows.map((row) => row.apiKeyId),
      rows.map((row) => row.requests),
      rows.map((row) => row.clientErrors),
      rows.map((row) => row.serverErrors),
    ]
    await runAcrossAllTenants("request-usage-record", () => current.query(UPSERT_SQL, params))
  }

  const drain = async (): Promise<void> => {
    if (target === undefined || buckets.size === 0) return
    const rows = [...buckets.values()]
    buckets.clear()
    tenantKeys.clear()
    overflowKeys = 0
    for (const [tenant, requests] of folded) log.warn("request_usage.tenant_overflow", { tenant, requests, cap: maxKeysPerTenant })
    for (const [tenant, requests] of droppedByTenant) log.error("request_usage.record_dropped", { tenant, rows: requests })
    folded.clear()
    droppedByTenant.clear()
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500)
      try {
        await write(batch)
      } catch {
        // One row rejected by the lifecycle write gate (tenant deleting or deleted) rolls back the batch: retry row by
        // row and drop the rejected ones.
        let lost = 0
        for (const row of batch) {
          try {
            await write([row])
          } catch {
            lost += 1
          }
        }
        if (lost > 0) {
          dropped += lost
          log.error("request_usage.record_dropped", { rows: lost })
        }
      }
    }
  }

  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    const previous = inFlight ?? Promise.resolve()
    const next = previous.then(drain).catch((error: unknown) => {
      log.error("request_usage.flush_failed", undefined, error)
    })
    inFlight = next
    void next.finally(() => {
      if (inFlight === next) inFlight = undefined
    })
    return next
  }

  const schedule = (): void => {
    if (closed || target === undefined || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, flushIntervalMs)
    timer.unref?.()
  }

  return {
    record(entry) {
      try {
        if (closed || !SAFE_ID.test(entry.tenant) || !SAFE_ROUTE.test(entry.route)) return
        const apiKeyId = entry.apiKeyId !== undefined && SAFE_ID.test(entry.apiKeyId) ? entry.apiKeyId : ""
        const hour = new Date(Math.floor(now() / HOUR_MS) * HOUR_MS).toISOString()
        const key = `${entry.tenant}\u0000${hour}\u0000${entry.route}\u0000${apiKeyId}`
        let bucket = buckets.get(key)
        if (bucket === undefined) {
          const held = tenantKeys.get(entry.tenant) ?? 0
          if (held < maxKeysPerTenant && buckets.size - overflowKeys < maxKeys) {
            bucket = { tenant: entry.tenant, hour, route: entry.route, apiKeyId, requests: 0, clientErrors: 0, serverErrors: 0 }
            buckets.set(key, bucket)
            tenantKeys.set(entry.tenant, held + 1)
          } else {
            // Over the share (or globally full): fold into this tenant's overflow bucket for the hour so the request
            // count is kept.
            const overflowKey = `${entry.tenant}\u0000${hour}\u0000${OVERFLOW_ROUTE}\u0000`
            bucket = buckets.get(overflowKey)
            if (bucket === undefined) {
              if (overflowKeys >= maxOverflowKeys) {
                dropped += 1
                droppedByTenant.set(entry.tenant, (droppedByTenant.get(entry.tenant) ?? 0) + 1)
                return
              }
              bucket = { tenant: entry.tenant, hour, route: OVERFLOW_ROUTE, apiKeyId: "", requests: 0, clientErrors: 0, serverErrors: 0 }
              buckets.set(overflowKey, bucket)
              overflowKeys += 1
            }
            folded.set(entry.tenant, (folded.get(entry.tenant) ?? 0) + 1)
          }
        }
        bucket.requests += 1
        if (entry.status >= 500) bucket.serverErrors += 1
        else if (entry.status >= 400) bucket.clientErrors += 1
        schedule()
      } catch {
        // Metering never throws into the request.
      }
    },
    flush,
    attach(next) {
      if (closed) return
      target = next
      if (buckets.size > 0) schedule()
    },
    async close() {
      closed = true
      await flush()
      if (buckets.size > 0) {
        dropped += buckets.size
        log.error("request_usage.record_dropped", { rows: buckets.size })
        buckets.clear()
      }
    },
    get pending() {
      return buckets.size
    },
    get dropped() {
      return dropped
    },
  }
}

export const REQUEST_USAGE_RETENTION_DAYS = 400

/**
 * Deletes hourly buckets older than 400 days, in batches per tenant. Pass the lifecycle fence first, then lock rows
 * (the same order as `sweepExpiredProviderCallEvents`); the reverse order can deadlock with tenant deletion. Tenants
 * being deleted or already deleted are skipped; the deletion flow removes their rows.
 */
export async function sweepExpiredRequestUsage(
  db: Db,
  input: { readonly retentionDays?: number; readonly signal?: AbortSignal; readonly batchSize?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? REQUEST_USAGE_RETENTION_DAYS
  const tenants = await runAcrossAllTenants("request-usage-retention-scan", async () => (await db.query<{ readonly tenant: string }>(
    `SELECT DISTINCT tenant FROM request_usage_hourly WHERE hour < now() - make_interval(days => $1) LIMIT 200`,
    [days],
  )).rows.map((row) => row.tenant))
  const batchSize = input.batchSize ?? REQUEST_USAGE_RETENTION_BATCH
  let deleted = 0
  for (const tenant of tenants) {
    // Batched per tenant: the first sweep after a long gap (or the first at all, 400 days in) may find a year of
    // buckets for a busy tenant, and one unbounded DELETE would hold its row locks and bloat the table in one go.
    for (let batch = 0; batch < REQUEST_USAGE_RETENTION_MAX_BATCHES_PER_TENANT; batch += 1) {
      if (input.signal?.aborted === true) return deleted
      let removed = 0
      try {
        removed = await runAcrossAllTenants("request-usage-retention", () =>
          db.transaction(async (tx) => {
            await guardTenantLifecycleWrite(tx, tenant)
            const result = await tx.query<{ readonly tenant: string }>(
              `WITH expired AS (
                 SELECT tenant, hour, route, api_key_id FROM request_usage_hourly
                  WHERE tenant = $1 AND hour < now() - make_interval(days => $2)
                  ORDER BY hour
                  LIMIT $3
                  FOR UPDATE SKIP LOCKED
               )
               DELETE FROM request_usage_hourly AS u USING expired AS e
                WHERE u.tenant = e.tenant AND u.hour = e.hour AND u.route = e.route AND u.api_key_id = e.api_key_id
               RETURNING u.tenant`,
              [tenant, days, batchSize],
            )
            return result.rows.length
          }))
      } catch (error) {
        if (!isTenantLifecycleWriteRejected(error)) throw error
      }
      deleted += removed
      if (removed < batchSize) break
    }
  }
  return deleted
}

/** Rows per delete batch of `sweepExpiredRequestUsage`, and batches per tenant per run (the rest waits an hour). */
export const REQUEST_USAGE_RETENTION_BATCH = 5000
const REQUEST_USAGE_RETENTION_MAX_BATCHES_PER_TENANT = 20
