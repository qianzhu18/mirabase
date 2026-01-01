import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"

import type { Db } from "../db/db-contract.js"
import { log } from "../observability/logger.js"
import { counter, type Counter } from "../observability/metrics.js"

/**
 * One row of the request log (migration 0124). Metadata only: no request body, response body, query string or key in
 * plain text.
 */
export type RequestLogRecord = {
  readonly tenant: string
  readonly id: string
  /** Time the request arrived (ISO 8601). */
  readonly createdAt: string
  readonly method: string
  readonly route: string
  readonly status: number
  readonly errorCode?: string
  readonly durationMs: number
  readonly authKind: "api_key" | "console" | "token"
  readonly principalId: string
  readonly keyId?: string
  readonly spaceId?: string
  readonly requestId: string
  readonly traceId?: string
  readonly client: string
  readonly clientVersion?: string
  /** The name an MCP client gave in `initialize` (migration 0140). */
  readonly clientName?: string
}

export type RequestLogSink = {
  /**
   * Accepts a record synchronously; rows are batched and written asynchronously. Never throws. When full, new records
   * are dropped.
   */
  push(record: RequestLogRecord): void
  /** Writes everything that is pending (for tests and shutdown). Never throws. */
  flush(): Promise<void>
  /** Stops the timer and writes the last batch. Later `push` calls are dropped. */
  close(): Promise<void>
  readonly pending: number
  readonly dropped: number
  /**
   * Requests not stored as a row (sampled-out 429s, over the tenant's daily cap, over the tenant's share of the queue),
   * counted in process by reason.
   */
  readonly skipped: Readonly<Record<RequestLogSkipReason, number>>
  /** Number of rows this tenant did not store today (UTC) because of the daily cap. */
  droppedToday(tenant: string): number
}

/**
 * Why a request is not stored as a full row:
 * - `rate_limited`: 429 (rate limit, concurrency slots, quota). Per key (per principal when there is no key) and route,
 *   only the first per minute is stored and the rest are counted. These requests are already aggregated by the request
 *   meter (`costs/request-meter.ts`, `request_usage_hourly`) per hour, route and key, so a caller looping into the rate
 *   limit cannot inflate a tenant's request log. The sampled combinations have a total cap and a per-tenant share;
 *   beyond either, requests are only counted.
 * - `tenant_daily_cap`: the tenant already stored `tenantDailyRows` rows today (UTC).
 * - `tenant_share`: the tenant's rows fill its share of the in-memory queue, so it cannot crowd out other tenants.
 */
export const REQUEST_LOG_SKIP_REASONS = ["rate_limited", "tenant_daily_cap", "tenant_share"] as const
export type RequestLogSkipReason = (typeof REQUEST_LOG_SKIP_REASONS)[number]

export type RequestLogSinkOptions = {
  /**
   * Maximum wait before a batch is written, 1 second by default, so that a console refresh shows the call just made.
   */
  readonly flushIntervalMs?: number
  /** Maximum rows per INSERT, 500 by default. */
  readonly maxBatch?: number
  /**
   * Maximum rows held in memory, 10,000 by default. Beyond it new rows are dropped, so a database outage cannot exhaust
   * process memory.
   */
  readonly maxPending?: number
  /** Maximum rows one tenant holds in the in-memory queue. Defaults to a tenth of `maxPending`, at least 1. */
  readonly maxPendingPerTenant?: number
  /**
   * Maximum rows stored per tenant per UTC day (`MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS`, 100,000 by
   * default). The first write for a tenant on a day counts the rows already stored today (up to the cap) and then
   * counts in process. Each replica counts for itself, so the cap can be exceeded by at most the number of replicas
   * times.
   */
  readonly tenantDailyRows?: number
  /**
   * Maximum (key, route) combinations remembered per minute for 429 sampling, 10,000 by default, so that memory stays
   * bounded when a caller rotates keys.
   */
  readonly maxRateLimitSamples?: number
  /** Maximum of those that one tenant can hold. Defaults to a tenth of the total, at least 1. */
  readonly maxRateLimitSamplesPerTenant?: number
  readonly now?: () => number
}

/** Default maximum rows stored per tenant per day. */
export const REQUEST_LOG_TENANT_DAILY_ROWS = 100_000
const MAX_TENANT_DAILY_ROWS = 10_000_000
/**
 * 429 sampling stores one row per key and route per minute. Beyond this many remembered combinations sampling stops and
 * requests are only counted, so that memory stays bounded when a caller rotates keys.
 *
 * The table is shared by all tenants, so each tenant has a share (a tenth by default, the same ratio as for the
 * in-memory queue). Otherwise one account rotating many keys across many routes could fill every combination each
 * minute, and other tenants' 429s would not be stored and would be missing from their request logs.
 */
const MAX_RATE_LIMIT_SAMPLES = 10_000

export function requestLogTenantDailyRows(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS"]?.trim()
  if (raw === undefined || raw === "") return REQUEST_LOG_TENANT_DAILY_ROWS
  const rows = /^\d{1,8}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(rows >= 1 && rows <= MAX_TENANT_DAILY_ROWS)) {
    throw new Error(`MIRABASE_DEVELOPER_REQUEST_LOG_TENANT_DAILY_ROWS must be an integer between 1 and ${String(MAX_TENANT_DAILY_ROWS)}`)
  }
  return rows
}

let skippedMetric: Counter | undefined
/** Registered on demand: only the developer API has a request log. The reasons are three constants. */
function skippedRows(): Counter {
  skippedMetric ??= counter("mirabase_request_log_rows_skipped_total", "Developer API requests not stored as a request-log row, by reason.", ["reason"])
  return skippedMetric
}

type TenantDay = { day: string; used: number; seeded: boolean; dropped: number; pending: number }

const INSERT_SQL = `
INSERT INTO api_request_logs (
  tenant, id, created_at, method, route, status, error_code, duration_ms, auth_kind, principal_id, key_id, space_id,
  request_id, trace_id, client, client_version, client_name
)
SELECT * FROM unnest(
  $1::text[], $2::text[], $3::timestamptz[], $4::text[], $5::text[], $6::smallint[], $7::text[], $8::integer[], $9::text[],
  $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[]
)
ON CONFLICT (tenant, id) DO NOTHING`

function insertParams(rows: readonly RequestLogRecord[]): unknown[] {
  const column = <T>(pick: (row: RequestLogRecord) => T): T[] => rows.map(pick)
  return [
    column((row) => row.tenant), column((row) => row.id), column((row) => row.createdAt), column((row) => row.method),
    column((row) => row.route), column((row) => row.status), column((row) => row.errorCode ?? null), column((row) => row.durationMs),
    column((row) => row.authKind), column((row) => row.principalId), column((row) => row.keyId ?? null), column((row) => row.spaceId ?? null),
    column((row) => row.requestId), column((row) => row.traceId ?? null), column((row) => row.client), column((row) => row.clientVersion ?? null),
    column((row) => row.clientName ?? null),
  ]
}

/**
 * Batching writer. The request path only pushes an object onto an array and the timer writes. A batch spans tenants and
 * is written in the cross-tenant scope: it only inserts rows it built and reads no tenant data, and the `tenant` of
 * each row passes the RLS WITH CHECK. If one row of a batch is rejected (typically a tenant being deleted, where the
 * lifecycle write fence raises), the whole INSERT rolls back; the batch is retried row by row and the rejected rows are
 * dropped.
 */
export function createRequestLogSink(db: Db, options: RequestLogSinkOptions = {}): RequestLogSink {
  const flushIntervalMs = options.flushIntervalMs ?? 1_000
  const maxBatch = Math.max(1, options.maxBatch ?? 500)
  const maxPending = Math.max(1, options.maxPending ?? 10_000)
  const maxPendingPerTenant = Math.max(1, options.maxPendingPerTenant ?? Math.floor(maxPending / 10))
  const tenantDailyRows = Math.max(1, options.tenantDailyRows ?? REQUEST_LOG_TENANT_DAILY_ROWS)
  const maxSamples = Math.max(1, options.maxRateLimitSamples ?? MAX_RATE_LIMIT_SAMPLES)
  const maxSamplesPerTenant = Math.max(1, options.maxRateLimitSamplesPerTenant ?? Math.floor(maxSamples / 10))
  const now = options.now ?? (() => Date.now())
  const queue: RequestLogRecord[] = []
  const days = new Map<string, TenantDay>()
  const samples = new Set<string>()
  /** Sampled combinations each tenant holds in the current minute. Cleared each minute together with `samples`. */
  const tenantSamples = new Map<string, number>()
  let sampleMinute = -1
  const skipped: Record<RequestLogSkipReason, number> = { rate_limited: 0, tenant_daily_cap: 0, tenant_share: 0 }
  let dropped = 0
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  let rerun = false

  const skip = (reason: RequestLogSkipReason): void => {
    skipped[reason] += 1
    skippedRows().inc({ reason })
  }

  /**
   * Returns this tenant's counters for today. They restart on a new day, and the previous day's dropped count is
   * logged.
   */
  const dayOf = (tenant: string, day: string): TenantDay => {
    const current = days.get(tenant)
    // Rows queued before midnight and written after it count toward the new day, so the counters never switch back.
    if (current !== undefined && day <= current.day) return current
    if (current !== undefined && current.dropped > 0) {
      log.warn("request_logs.tenant_rows_dropped", { tenant, day: current.day, rows: current.dropped, cap: tenantDailyRows })
    }
    const fresh: TenantDay = { day, used: 0, seeded: false, dropped: 0, pending: current?.pending ?? 0 }
    days.set(tenant, fresh)
    return fresh
  }

  /** Stores the first 429 per key and route per minute. Returns false when the request is only counted. */
  const sampleRateLimited = (record: RequestLogRecord): boolean => {
    const minute = Math.floor(Date.parse(record.createdAt) / 60_000)
    if (minute !== sampleMinute) {
      samples.clear()
      tenantSamples.clear()
      sampleMinute = minute
    }
    const key = JSON.stringify([record.tenant, record.keyId ?? record.principalId, record.route])
    if (samples.has(key)) return false
    // The tenant's own share is checked before the total cap, so a tenant that fills its share does not use slots left
    // for others.
    const used = tenantSamples.get(record.tenant) ?? 0
    if (used >= maxSamplesPerTenant || samples.size >= maxSamples) return false
    samples.add(key)
    tenantSamples.set(record.tenant, used + 1)
    return true
  }

  const insert = (rows: readonly RequestLogRecord[]): Promise<unknown> =>
    runAcrossAllTenants("request-logs-record", () => db.query(INSERT_SQL, insertParams(rows)))

  /**
   * On the first write for a tenant today, counts the rows already stored today (up to the cap), so that counting
   * continues across replicas and restarts.
   */
  const seed = async (tenant: string, state: TenantDay): Promise<void> => {
    if (state.seeded) return
    state.seeded = true
    try {
      const row = (await runInTenantScope(tenant, () => db.query<{ readonly n: number }>(
        `SELECT count(*)::int AS n FROM (
           SELECT 1 FROM api_request_logs WHERE tenant = $1 AND created_at >= $2::timestamptz LIMIT $3::int
         ) AS today`,
        [tenant, `${state.day}T00:00:00Z`, tenantDailyRows],
      ))).rows[0]
      state.used = Math.max(state.used, row?.n ?? 0)
    } catch (error) {
      // If the count fails, the in-process count is used: storing some extra rows that day is better than losing
      // request logs to one failed query.
      log.warn("request_logs.tenant_count_failed", { tenant }, error)
    }
  }

  /** Selects the rows of a batch that still fit under each tenant's daily cap. */
  const admit = async (rows: readonly RequestLogRecord[]): Promise<readonly RequestLogRecord[]> => {
    const kept: RequestLogRecord[] = []
    for (const row of rows) {
      const state = dayOf(row.tenant, row.createdAt.slice(0, 10))
      state.pending = Math.max(0, state.pending - 1)
      await seed(row.tenant, state)
      if (state.used >= tenantDailyRows) {
        state.dropped += 1
        skip("tenant_daily_cap")
        continue
      }
      state.used += 1
      kept.push(row)
    }
    return kept
  }

  const writeBatch = async (batch: readonly RequestLogRecord[]): Promise<void> => {
    const rows = await admit(batch)
    if (rows.length === 0) return
    try {
      await insert(rows)
      return
    } catch (error) {
      if (rows.length === 1) {
        dropped += 1
        log.warn("request_logs.record_dropped", { rows: 1 }, error)
        return
      }
    }
    let lost = 0
    for (const row of rows) {
      try {
        await insert([row])
      } catch {
        lost += 1
      }
    }
    if (lost > 0) {
      dropped += lost
      log.warn("request_logs.record_dropped", { rows: lost })
    }
  }

  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (inFlight !== undefined) {
      rerun = true
      return inFlight
    }
    const current: Promise<void> = (async () => {
      do {
        rerun = false
        try {
          while (queue.length > 0) await writeBatch(queue.splice(0, maxBatch))
        } catch (error: unknown) {
          log.warn("request_logs.flush_failed", undefined, error)
        }
      } while (rerun && queue.length > 0)
    })().finally(() => {
      if (inFlight === current) inFlight = undefined
      if (rerun && queue.length > 0) void flush()
    })
    inFlight = current
    return current
  }

  const schedule = (): void => {
    if (closed) return
    if (queue.length >= maxBatch) {
      void flush()
      return
    }
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, flushIntervalMs)
    // Observability data must not keep the process alive; `close` writes the last batch at shutdown.
    timer.unref?.()
  }

  return {
    push(record) {
      if (closed) return
      if (record.status === 429 && !sampleRateLimited(record)) {
        skip("rate_limited")
        return
      }
      const state = dayOf(record.tenant, record.createdAt.slice(0, 10))
      // A tenant known to be at its cap today is dropped before queueing.
      if (state.seeded && state.used + state.pending >= tenantDailyRows) {
        state.dropped += 1
        skip("tenant_daily_cap")
        return
      }
      if (state.pending >= maxPendingPerTenant) {
        skip("tenant_share")
        return
      }
      if (queue.length >= maxPending) {
        dropped += 1
        return
      }
      queue.push(record)
      state.pending += 1
      schedule()
    },
    flush,
    async close() {
      closed = true
      await flush()
    },
    get pending() { return queue.length },
    get dropped() { return dropped },
    get skipped() { return { ...skipped } },
    droppedToday(tenant) {
      const state = days.get(tenant)
      return state !== undefined && state.day === new Date(now()).toISOString().slice(0, 10) ? state.dropped : 0
    },
  }
}

/**
 * One writer per database: obtained when `registerDeveloperRoutes` is wired, and `closeRequestLogSinks` writes the last
 * batch at shutdown.
 */
const sinks = new Map<Db, RequestLogSink>()

export function requestLogSinkFor(db: Db, options?: RequestLogSinkOptions): RequestLogSink {
  let sink = sinks.get(db)
  if (sink === undefined) {
    sink = createRequestLogSink(db, options)
    sinks.set(db, sink)
  }
  return sink
}

/**
 * For tests: requests not stored as a row by all writers in this process (by reason), and the rows a tenant did not
 * store today because of the daily cap.
 */
export function requestLogSinkStats(tenant?: string): { readonly skipped: Readonly<Record<RequestLogSkipReason, number>>; readonly droppedToday: number } {
  const skipped: Record<RequestLogSkipReason, number> = { rate_limited: 0, tenant_daily_cap: 0, tenant_share: 0 }
  let droppedToday = 0
  for (const sink of sinks.values()) {
    for (const reason of REQUEST_LOG_SKIP_REASONS) skipped[reason] += sink.skipped[reason]
    if (tenant !== undefined) droppedToday += sink.droppedToday(tenant)
  }
  return { skipped, droppedToday }
}

/** For tests: writes all pending request logs, each writer to its own database. */
export async function flushRequestLogs(): Promise<void> {
  await Promise.all([...sinks.values()].map((sink) => sink.flush()))
}

export async function closeRequestLogSinks(): Promise<void> {
  const all = [...sinks.values()]
  sinks.clear()
  await Promise.all(all.map((sink) => sink.close()))
}
