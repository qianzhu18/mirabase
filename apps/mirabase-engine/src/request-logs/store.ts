import { runAcrossAllTenants } from "@mirabase/database"

import type { Queryable } from "../db/db-contract.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { unknownQueryParameter } from "../requests/unknown-query.js"
import { decodeUsageCursor, encodeUsageCursor, utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { REQUEST_LOG_CLIENTS } from "./client.js"

/**
 * Request logs are kept for 14 days by default. `MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS` changes it (1 to 90).
 */
export const REQUEST_LOG_RETENTION_DAYS = 14
const MAX_RETENTION_DAYS = 90

export function requestLogRetentionDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS"]?.trim()
  if (raw === undefined || raw === "") return REQUEST_LOG_RETENTION_DAYS
  const days = /^\d{1,3}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(days >= 1 && days <= MAX_RETENTION_DAYS)) {
    throw new Error(`MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS must be an integer between 1 and ${String(MAX_RETENTION_DAYS)}`)
  }
  return days
}

export const STATUS_CLASSES = ["2xx", "3xx", "4xx", "5xx"] as const
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const QUERY_KEYS = new Set(["cursor", "limit", "status_class", "route", "key_id", "error_code", "client", "auth", "since", "until", "request_id", "trace_id"])
export const AUTH_KINDS = ["api_key", "console", "token"] as const
const ROUTE = /^(GET|HEAD|POST|PUT|PATCH|DELETE) \/[\x21-\x7e]{0,190}$/u
const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/u
const CODE = /^[a-z][a-z0-9_]{0,63}$/u

export type RequestLogQuery = {
  readonly limit: number
  readonly cursor?: { readonly createdAt: string; readonly id: string }
  readonly statusClass?: (typeof STATUS_CLASSES)[number]
  readonly route?: string
  readonly keyId?: string
  readonly errorCode?: string
  readonly client?: string
  /**
   * Credential kind. The console shows only key calls by default, so requests made by browsing the console are not
   * mixed in.
   */
  readonly auth?: (typeof AUTH_KINDS)[number]
  readonly since?: string
  readonly until?: string
  readonly requestId?: string
  readonly traceId?: string
}

function invalid(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

function timestamp(raw: string, field: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw invalid(`${field} must be an RFC 3339 date-time such as 2026-11-17T08:00:00Z`, field)
  }
  return raw
}

export function parseRequestLogQuery(raw: Readonly<Record<string, readonly string[]>>): RequestLogQuery {
  for (const [key, values] of Object.entries(raw)) {
    if (!QUERY_KEYS.has(key)) throw unknownQueryParameter(key, QUERY_KEYS)
    if (values.length !== 1) throw invalid("query parameter must be specified once", key)
  }
  const one = (key: string): string | undefined => raw[key]?.[0]
  const limitText = one("limit")
  const limit = limitText === undefined ? DEFAULT_LIMIT : /^\d{1,3}$/u.test(limitText) ? Number(limitText) : 0
  if (limit < 1 || limit > MAX_LIMIT) throw invalid(`limit must be an integer between 1 and ${String(MAX_LIMIT)}`, "limit")
  const cursorText = one("cursor")
  let cursor: RequestLogQuery["cursor"]
  if (cursorText !== undefined) {
    try {
      cursor = decodeUsageCursor(cursorText)
    } catch {
      throw invalid("cursor is not a cursor this service issued", "cursor")
    }
  }
  const statusClass = one("status_class")
  if (statusClass !== undefined && !(STATUS_CLASSES as readonly string[]).includes(statusClass)) {
    throw invalid("status_class must be one of 2xx, 3xx, 4xx, 5xx", "status_class")
  }
  const route = one("route")
  if (route !== undefined && !ROUTE.test(route)) throw invalid("route must be a method and a route template such as POST /v2/retrieval/search", "route")
  const client = one("client")
  if (client !== undefined && !(REQUEST_LOG_CLIENTS as readonly string[]).includes(client)) throw invalid("client is not a known client name", "client")
  const auth = one("auth")
  if (auth !== undefined && !(AUTH_KINDS as readonly string[]).includes(auth)) throw invalid("auth must be one of api_key, console, token", "auth")
  const errorCode = one("error_code")
  if (errorCode !== undefined && !CODE.test(errorCode)) throw invalid("error_code must be an error code such as not_found", "error_code")
  const tokens = Object.fromEntries((["key_id", "request_id", "trace_id"] as const).map((key) => {
    const value = one(key)
    if (value !== undefined && !TOKEN.test(value)) throw invalid(`${key} is not a valid id`, key)
    return [key, value]
  }))
  const since = one("since")
  const until = one("until")
  return {
    limit,
    ...(cursor === undefined ? {} : { cursor }),
    ...(statusClass === undefined ? {} : { statusClass: statusClass as RequestLogQuery["statusClass"] & string }),
    ...(route === undefined ? {} : { route }),
    ...(tokens["key_id"] === undefined ? {} : { keyId: tokens["key_id"] }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(client === undefined ? {} : { client }),
    ...(auth === undefined ? {} : { auth: auth as (typeof AUTH_KINDS)[number] }),
    ...(since === undefined ? {} : { since: timestamp(since, "since") }),
    ...(until === undefined ? {} : { until: timestamp(until, "until") }),
    ...(tokens["request_id"] === undefined ? {} : { requestId: tokens["request_id"] }),
    ...(tokens["trace_id"] === undefined ? {} : { traceId: tokens["trace_id"] }),
  }
}

type Row = {
  readonly id: string
  readonly created_text: string
  readonly method: string
  readonly route: string
  readonly status: number
  readonly error_code: string | null
  readonly duration_ms: number
  readonly auth_kind: string
  readonly principal_id: string
  readonly key_id: string | null
  readonly key_name: string | null
  readonly key_prefix: string | null
  readonly space_id: string | null
  readonly request_id: string
  readonly trace_id: string | null
  readonly client: string
  readonly client_version: string | null
  readonly client_name: string | null
}

/**
 * Builds the view; absent fields are omitted. The key's name and prefix are read from `api_keys` at read time, so a
 * deleted key leaves only its id.
 */
function view(row: Row) {
  return {
    id: row.id,
    created_at: row.created_text,
    method: row.method,
    route: row.route,
    status: row.status,
    ...(row.error_code === null ? {} : { error_code: row.error_code }),
    duration_ms: row.duration_ms,
    auth: row.auth_kind,
    principal_id: row.principal_id,
    ...(row.key_id === null ? {} : { key_id: row.key_id }),
    ...(row.key_name === null ? {} : { key_name: row.key_name }),
    ...(row.key_prefix === null ? {} : { key_prefix: row.key_prefix }),
    ...(row.space_id === null ? {} : { space_id: row.space_id }),
    request_id: row.request_id,
    ...(row.trace_id === null ? {} : { trace_id: row.trace_id }),
    client: row.client,
    ...(row.client_name === null ? {} : { client_name: row.client_name }),
    ...(row.client_version === null ? {} : { client_version: row.client_version }),
  }
}
export type RequestLogView = ReturnType<typeof view>

const SELECT = `
  SELECT log.id, ${utcTimestampText("log.created_at")} AS created_text, log.method, log.route, log.status, log.error_code,
         log.duration_ms, log.auth_kind, log.principal_id, log.key_id, key.name AS key_name, key.prefix AS key_prefix,
         log.space_id, log.request_id, log.trace_id, log.client, log.client_version, log.client_name
    FROM api_request_logs log
    LEFT JOIN api_keys key ON key.tenant = log.tenant AND key.id = log.key_id`

/**
 * Reads one page of request logs, newest first. Filters run on this tenant's time order (or the partial index on key).
 * Rows past retention are not returned.
 */
export async function readRequestLogs(db: Queryable, tenantId: string, query: RequestLogQuery, retentionDays: number) {
  const params: unknown[] = [tenantId, retentionDays]
  const clauses = ["log.tenant = $1", "log.created_at >= now() - make_interval(days => $2)"]
  const add = (sql: (param: string) => string, value: unknown): void => { clauses.push(sql(`$${String(params.push(value))}`)) }
  if (query.statusClass !== undefined) add((p) => `log.status BETWEEN ${p}::int AND ${p}::int + 99`, Number(query.statusClass[0]) * 100)
  if (query.route !== undefined) add((p) => `log.route = ${p}`, query.route)
  if (query.keyId !== undefined) add((p) => `log.key_id = ${p}`, query.keyId)
  if (query.errorCode !== undefined) add((p) => `log.error_code = ${p}`, query.errorCode)
  if (query.client !== undefined) add((p) => `log.client = ${p}`, query.client)
  if (query.auth !== undefined) add((p) => `log.auth_kind = ${p}`, query.auth)
  if (query.since !== undefined) add((p) => `log.created_at >= ${p}::timestamptz`, query.since)
  if (query.until !== undefined) add((p) => `log.created_at < ${p}::timestamptz`, query.until)
  if (query.requestId !== undefined) add((p) => `log.request_id = ${p}`, query.requestId)
  if (query.traceId !== undefined) add((p) => `log.trace_id = ${p}`, query.traceId)
  if (query.cursor !== undefined) {
    const at = `$${String(params.push(query.cursor.createdAt))}`
    const id = `$${String(params.push(query.cursor.id))}`
    clauses.push(`(log.created_at, log.id) < (${at}::timestamptz, ${id})`)
  }
  const rows = (await db.query<Row>(
    `${SELECT} WHERE ${clauses.join(" AND ")} ORDER BY log.created_at DESC, log.id DESC LIMIT $${String(params.push(query.limit + 1))}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: page.map(view),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: encodeUsageCursor(last.created_text, last.id) } : {}),
    retention_days: retentionDays,
  }
}

export async function readRequestLog(db: Queryable, tenantId: string, id: string, retentionDays: number): Promise<RequestLogView | undefined> {
  const row = (await db.query<Row>(
    `${SELECT} WHERE log.tenant = $1 AND log.id = $2 AND log.created_at >= now() - make_interval(days => $3)`,
    [tenantId, id, retentionDays],
  )).rows[0]
  return row === undefined ? undefined : view(row)
}

const RETENTION_BATCH = 5_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes expired request logs across tenants. The table has a lifecycle write fence: deleting rows of a tenant that is
 * being deleted would roll back the whole batch, so those tenants are filtered out first and tenant deletion removes
 * their rows. Each batch is one transaction, and `SKIP LOCKED` lets replicas delete disjoint rows. A run is capped; the
 * rest waits for the next timer run.
 */
export async function sweepExpiredRequestLogs(
  engine: Pick<Engine, "db" | "env">,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? requestLogRetentionDays(engine.env)
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("request-logs-retention", () =>
      engine.db.transaction(async (tx) => {
        const result = await tx.query<{ readonly id: string }>(
          `WITH expired AS (
             SELECT log.tenant, log.id FROM api_request_logs AS log
              WHERE log.created_at < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = log.tenant AND state.state <> 'active'
                )
              ORDER BY log.created_at
              LIMIT $2
              FOR UPDATE OF log SKIP LOCKED
           )
           DELETE FROM api_request_logs AS log USING expired
            WHERE log.tenant = expired.tenant AND log.id = expired.id
           RETURNING log.id`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}
