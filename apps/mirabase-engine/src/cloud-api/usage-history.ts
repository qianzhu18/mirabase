import type { Queryable } from "@mirabase/database"

import { addDays, PROVIDER_USAGE_SUMS_SQL, utcDay } from "../costs/cost-facts.js"
import { operationOf } from "../costs/cost-report.js"
import { EngineError } from "../engine-error.js"

/**
 * The usage history of an account (`GET /v2/usage/history`): the last 30 days by day, key or operation.
 *
 * It reads the same two ledgers as the operator route `GET /v2/operator/tenants/{id}/usage` (`costs/tenant-usage.ts`):
 * the model call ledger (`provider_call_events`) and hourly request counts (`request_usage_hourly`), with the same
 * usage SQL (`PROVIDER_USAGE_SUMS_SQL`). Quantities only: requests, calls, tokens, seconds, images, pages. Prices,
 * cost, allocation, margin and provider or model names are not exposed here.
 *
 * Only the tenant of the caller is read: the query has `tenant = $1` and the connection is bound to the tenant (RLS).
 * With `apiKeyId` only rows of that key are counted; the route sets it when the caller does not manage the whole
 * account.
 *
 * Size: grouped by one dimension the result is 30 rows (days), the number of keys (including keys used in the window
 * and later revoked) or about ten operations. Everything is read at once and sorted and paginated in memory; the cursor
 * is the group key of the last row of the previous page.
 */
export const USAGE_HISTORY_GROUPS = ["day", "key", "operation"] as const
export type UsageHistoryGroup = (typeof USAGE_HISTORY_GROUPS)[number]

export const USAGE_HISTORY_MAX_DAYS = 30

export type UsageHistoryRow = {
  /** `group_by=day`: `YYYY-MM-DD`, UTC. */
  readonly day?: string
  /** `group_by=key`: the key id; `null` is the part not made through a key (console session requests). */
  readonly api_key_id?: string | null
  /** `group_by=operation`. */
  readonly operation?: string
  /**
   * Requests are recorded by route and key and cannot be attributed to operations, so `group_by=operation` lacks these
   * three fields.
   */
  readonly requests?: number
  readonly client_errors?: number
  readonly server_errors?: number
  readonly model_calls: number
  readonly model_errors: number
  readonly input_tokens: number
  readonly output_tokens: number
  readonly total_tokens: number
  readonly audio_seconds: number
  readonly images: number
  readonly pages: number
}

export type UsageHistoryQuery = {
  readonly groupBy: UsageHistoryGroup
  readonly days: number
  /** Count only this key. */
  readonly apiKeyId?: string
}

export type UsageHistory = {
  readonly group_by: UsageHistoryGroup
  /** First day (inclusive), UTC. */
  readonly from: string
  /** Time of the read. */
  readonly to: string
  readonly rows: readonly UsageHistoryRow[]
}

type Model = { calls: number; errors: number; input: number; output: number; total: number; seconds: number; images: number; pages: number }
type Requests = { requests: number; clientErrors: number; serverErrors: number }

const num = (value: unknown): number => {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const emptyModel = (): Model => ({ calls: 0, errors: 0, input: 0, output: 0, total: 0, seconds: 0, images: 0, pages: 0 })

const daySql = (column: string): string => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`

function modelFields(model: Model) {
  return {
    model_calls: model.calls,
    model_errors: model.errors,
    input_tokens: model.input,
    output_tokens: model.output,
    total_tokens: model.total,
    audio_seconds: Math.round(model.seconds * 1000) / 1000,
    images: model.images,
    pages: model.pages,
  }
}

export async function readUsageHistory(db: Queryable, tenantId: string, query: UsageHistoryQuery, now: Date = new Date()): Promise<UsageHistory> {
  const today = utcDay(now)
  const from = addDays(today, -(query.days - 1))
  const to = now.toISOString()
  const params: unknown[] = [tenantId, `${from}T00:00:00Z`, to]
  const keyFilter = query.apiKeyId === undefined ? "" : ` AND api_key_id = $${params.push(query.apiKeyId)}`
  // The key column is nullable in the ledger (background calls, session requests) and an empty string in the request
  // table; both are normalized to the empty string before joining.
  const modelGroup = query.groupBy === "day" ? daySql("created_at") : query.groupBy === "key" ? "COALESCE(api_key_id, '')" : "stage"
  const modelRows = (await db.query<Record<string, unknown>>(
    `SELECT ${modelGroup} AS bucket,
            count(*) AS calls,
            count(*) FILTER (WHERE outcome = 'error') AS errors,
            ${PROVIDER_USAGE_SUMS_SQL}
       FROM provider_call_events
      WHERE tenant = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz${keyFilter}
      GROUP BY 1`,
    params,
  )).rows
  const models = new Map<string, Model>()
  for (const row of modelRows) {
    // The three embedding stages count as one operation (`operationOf`), so rows are read by stage and merged.
    const bucket = query.groupBy === "operation" ? operationOf(String(row["bucket"])) : String(row["bucket"])
    const into = models.get(bucket) ?? emptyModel()
    into.calls += num(row["calls"])
    into.errors += num(row["errors"])
    into.input += num(row["input_tokens"])
    into.output += num(row["output_tokens"])
    into.total += num(row["total_tokens"])
    into.seconds += num(row["seconds"])
    into.images += num(row["images"])
    into.pages += num(row["pages"])
    models.set(bucket, into)
  }

  const requests = new Map<string, Requests>()
  if (query.groupBy !== "operation") {
    const requestRows = (await db.query<Record<string, unknown>>(
      `SELECT ${query.groupBy === "day" ? daySql("hour") : "api_key_id"} AS bucket,
              sum(requests) AS requests, sum(client_errors) AS client_errors, sum(server_errors) AS server_errors
         FROM request_usage_hourly
        WHERE tenant = $1 AND hour >= $2::timestamptz AND hour < $3::timestamptz${keyFilter}
        GROUP BY 1`,
      params,
    )).rows
    for (const row of requestRows) {
      requests.set(String(row["bucket"]), {
        requests: num(row["requests"]), clientErrors: num(row["client_errors"]), serverErrors: num(row["server_errors"]),
      })
    }
  }

  const buckets = new Set<string>([...models.keys(), ...requests.keys()])
  // By day: days without usage get a zero row so charts need no gap filling.
  if (query.groupBy === "day") for (let day = from; day <= today; day = addDays(day, 1)) buckets.add(day)
  const rows = [...buckets].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((bucket): UsageHistoryRow => {
    const model = modelFields(models.get(bucket) ?? emptyModel())
    if (query.groupBy === "operation") return { operation: bucket, ...model }
    const request = requests.get(bucket) ?? { requests: 0, clientErrors: 0, serverErrors: 0 }
    const counts = { requests: request.requests, client_errors: request.clientErrors, server_errors: request.serverErrors }
    return query.groupBy === "day"
      ? { day: bucket, ...counts, ...model }
      : { api_key_id: bucket === "" ? null : bucket, ...counts, ...model }
  })
  return { group_by: query.groupBy, from, to, rows }
}

/** The group key of a row, used for the cursor and sorting. */
export function usageHistoryRowKey(row: UsageHistoryRow): string {
  return row.day ?? row.operation ?? row.api_key_id ?? ""
}

const CURSOR_ALPHABET = /^[A-Za-z0-9_-]{1,512}$/u

function invalidCursor(): EngineError {
  return new EngineError("validation_error", 422, "cursor is not a cursor this service issued", "cursor")
}

/** The cursor carries the grouping: using a by-day cursor to page by key is 422, not a silent restart. */
export function encodeUsageHistoryCursor(groupBy: UsageHistoryGroup, key: string): string {
  return Buffer.from(JSON.stringify([groupBy, key]), "utf8").toString("base64url")
}

export function decodeUsageHistoryCursor(cursor: string, groupBy: UsageHistoryGroup): string {
  if (!CURSOR_ALPHABET.test(cursor)) throw invalidCursor()
  const text = Buffer.from(cursor, "base64url").toString("utf8")
  if (Buffer.from(text, "utf8").toString("base64url") !== cursor) throw invalidCursor()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw invalidCursor()
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== groupBy || typeof parsed[1] !== "string") throw invalidCursor()
  return parsed[1]
}

export function pageUsageHistory(
  history: UsageHistory,
  page: { readonly limit: number; readonly after?: string },
): { readonly data: readonly UsageHistoryRow[]; readonly next_cursor?: string } {
  const after = page.after
  const rest = after === undefined ? history.rows : history.rows.filter((row) => usageHistoryRowKey(row) > after)
  const data = rest.slice(0, page.limit)
  const last = data.at(-1)
  return {
    data,
    ...(rest.length > page.limit && last !== undefined ? { next_cursor: encodeUsageHistoryCursor(history.group_by, usageHistoryRowKey(last)) } : {}),
  }
}

const REQUEST_COLUMNS = ["requests", "client_errors", "server_errors"] as const
const MODEL_COLUMNS = ["model_calls", "model_errors", "input_tokens", "output_tokens", "total_tokens", "audio_seconds", "images", "pages"] as const
const GROUP_COLUMN = { day: "day", key: "api_key_id", operation: "operation" } as const

/**
 * CSV (RFC 4180, `\r\n` line endings). Values containing commas, quotes or line breaks are quoted.
 *
 * A text cell starting with `=`, `+`, `-`, `@`, tab or carriage return is prefixed with a single quote, because
 * spreadsheet software would evaluate it as a formula. Cells are currently produced by the server (dates, key ids,
 * operation names), but key ids and operation names come from database rows and the file is meant to be opened in a
 * spreadsheet. Numbers are not prefixed.
 */
const FORMULA_LEAD = /^[=+\-@\t\r]/u

/** One CSV cell: quoted when needed, a leading formula character neutralized on text (numbers stay numbers). */
export function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? "" : String(value)
  const text = typeof value === "string" && FORMULA_LEAD.test(raw) ? `'${raw}` : raw
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function usageHistoryCsv(history: UsageHistory): string {
  const columns: readonly string[] = [
    GROUP_COLUMN[history.group_by],
    ...(history.group_by === "operation" ? [] : REQUEST_COLUMNS),
    ...MODEL_COLUMNS,
  ]
  const cell = csvCell
  const lines = [columns.join(",")]
  for (const row of history.rows) {
    const record: Readonly<Record<string, unknown>> = row
    lines.push(columns.map((column) => cell(record[column])).join(","))
  }
  return `${lines.join("\r\n")}\r\n`
}
