import { runAcrossAllTenants } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { requestLogRetentionDays } from "./store.js"

const MAX_RETENTION_DAYS = 90

/**
 * How long a search trace keeps the text of its query: `MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS` (1 to 90). Not
 * set, it is the retention of the request log (`MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS`, 14 days by default):
 * a trace is the retrieval detail of a request-log row and is reached from it by `trace_id`.
 *
 * Why the text is cleared and the row kept. A search query is the caller's content, and nothing else in
 * `recall_traces` is: answer and context traces already store an empty string, and the rest of a row is ids, counts and
 * timings. Until this sweep the query was kept until the account was closed. Deleting the row instead would also delete
 * the feedback given on a context pack (`context_pack_feedback` cascades from this table) and the counts the per-day
 * search outcomes are read from, neither of which holds content. Storing an empty string from the start, as answer
 * does, would remove the one field that makes a search trace useful for debugging while the request is recent
 * (`GET /v2/retrieval/traces/{trace_id}` returns `query`).
 */
export function traceQueryRetentionDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env["MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS"]?.trim()
  if (raw === undefined || raw === "") return requestLogRetentionDays(env)
  const days = /^\d{1,3}$/u.test(raw) ? Number(raw) : Number.NaN
  if (!(days >= 1 && days <= MAX_RETENTION_DAYS)) {
    throw new Error(`MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS must be an integer between 1 and ${String(MAX_RETENTION_DAYS)}`)
  }
  return days
}

const RETENTION_BATCH = 2_000
const RETENTION_MAX_BATCHES = 100

/**
 * Clears the query text, then the answer text (`sweepExpiredTraceAnswers`), of traces older than the retention, across
 * tenants; returns the number of rows cleared. Only `question` and `answer` change: the row, its counts and its citations stay. Rows are found through the partial index
 * `recall_traces_query_retention_ix` (rows that still hold text, by age), which a cleared row leaves.
 *
 * The table has a lifecycle write fence: touching a row of a tenant that is being deleted would roll back the whole
 * batch, so those tenants are filtered out and tenant deletion removes their rows. Each batch is one transaction, and
 * `SKIP LOCKED` lets replicas work on different rows. A run is capped; the rest waits for the next timer run.
 *
 * Run only by the developer API's retention (`sweepDeveloperRetention`). With the developer API off, questions are kept as
 * the user's own history and exported.
 */
export async function sweepExpiredTraceQueries(
  engine: Pick<Engine, "db" | "env">,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? traceQueryRetentionDays(engine.env)
  let cleared = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const done = await runAcrossAllTenants("trace-query-retention", () =>
      engine.db.transaction(async (tx) => {
        const result = await tx.query<{ readonly id: string }>(
          `WITH expired AS (
             SELECT trace.id FROM recall_traces AS trace
              WHERE trace.question <> '' AND trace.created_at < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = trace.tenant AND state.state <> 'active'
                )
              ORDER BY trace.created_at
              LIMIT $2
              FOR UPDATE OF trace SKIP LOCKED
           )
           UPDATE recall_traces AS trace SET question = '' FROM expired WHERE trace.id = expired.id
           RETURNING trace.id`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    cleared += done
    if (done < RETENTION_BATCH) break
  }
  return cleared + await sweepExpiredTraceAnswers(engine, { days, ...(input.signal === undefined ? {} : { signal: input.signal }) })
}

/**
 * Clears the generated answer text (`recall_traces.answer`, written by `persistCloudAnswerText`) of traces older than
 * the same retention; the row, its citations and counts stay, as for the query text. An answer is model output that may
 * quote stored memories and passages, so it is the caller's content too: kept indefinitely, it would outlive the erase
 * of a memory it quotes (security review 1129 #8). It is swept on the query's schedule rather than matched against the
 * erased memory: an answer paraphrases, and no test on its text can tell reliably that it carries a given memory.
 *
 * No partial index covers these rows yet (the one for `question` cannot), so a batch scans by age; the run is capped
 * like the query sweep. A partial index `ON recall_traces (created_at) WHERE answer IS NOT NULL` belongs in the next
 * migration.
 */
async function sweepExpiredTraceAnswers(
  engine: Pick<Engine, "db" | "env">,
  input: { readonly days: number; readonly signal?: AbortSignal },
): Promise<number> {
  let cleared = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const done = await runAcrossAllTenants("trace-answer-retention", () =>
      engine.db.transaction(async (tx) => {
        const result = await tx.query<{ readonly id: string }>(
          `WITH expired AS (
             SELECT trace.id FROM recall_traces AS trace
              WHERE trace.answer IS NOT NULL AND trace.created_at < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = trace.tenant AND state.state <> 'active'
                )
              LIMIT $2
              FOR UPDATE OF trace SKIP LOCKED
           )
           UPDATE recall_traces AS trace SET answer = NULL FROM expired WHERE trace.id = expired.id
           RETURNING trace.id`,
          [input.days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    cleared += done
    if (done < RETENTION_BATCH) break
  }
  return cleared
}
