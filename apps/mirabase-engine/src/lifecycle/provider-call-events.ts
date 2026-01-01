import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { newId } from "../ids.js"
import { log } from "../observability/logger.js"
import {
  captureProviderCallContext,
  NOOP_PROVIDER_CALL_ADMISSION,
  PROVIDER_CALL_STAGES,
  PROVIDER_CALL_UNITS,
  PROVIDER_NAMES,
  unconfirmedUsage,
  type ProviderCall,
  type ProviderCallContext,
  type ProviderCallEstimate,
  type ProviderAdmissionOptions,
  type ProviderCallAdmission,
  type ProviderCallEstimator,
  type ProviderCallRecorder,
} from "../observability/provider-calls.js"
import { decodeUsageCursor, encodeUsageCursor, LLM_USAGE_VISIBILITY_DELAY_SECONDS } from "./llm-usage-events.js"

/**
 * Ledger of external model calls (`provider_call_events`, migration 0071): recorder, admin read and retention.
 *
 * One row per HTTP call. Recording is observation, not business logic: adapters hand rows over synchronously and they
 * are written asynchronously in batches. A row that cannot be written is dropped and logged; it never slows or
 * interrupts the model call.
 */

export type ProviderCallEventRecorder = ProviderCallRecorder & {
  /** Writes everything buffered. For tests and shutdown. Never throws. */
  flush(): Promise<void>
  /** Stops the timer and writes one last time; later `record` calls are dropped. Never throws. */
  close(): Promise<void>
  /**
   * Attaches the database. The embedding dimension probe at startup runs before the engine opens the database; rows
   * recorded until then are buffered and written on attach. Not needed when the database was given at construction.
   */
  attach(db: Db): void
  /**
   * Attaches the quota gate of the developer API (`developer-api/model-budget.ts`). Without a gate `admit` always
   * allows. One recorder both records and reserves, which is how actual usage reaches the ledger before its reservation
   * is released (see `admit`).
   */
  attachGate(gate: ProviderSpendGate): void
  admit(estimate: ProviderCallEstimator, options?: ProviderAdmissionOptions): Promise<ProviderCallAdmission>
  readonly pending: number
  /** Rows dropped because the backlog was full or a write failed, counted per process. */
  readonly dropped: number
}

/**
 * Per-tenant model usage gate. `reserve` reserves before a call is sent and throws `ModelQuotaExceededError` when the
 * estimate does not fit; it returns `undefined`, without evaluating `estimate`, for an unmetered tenant. The
 * reservation carries its id and the computed estimate, which settlement uses to record usage that cannot be confirmed
 * (`unconfirmedUsage`).
 *
 * `release` settles a reservation and may be called repeatedly. It removes the reservation and, in the same transaction
 * and only if this call actually removed it, calls `charge`, which the recorder uses to write the estimated row.
 * Implemented in `developer-api/model-budget.ts`.
 */
export interface ProviderSpendGate {
  reserve(tenant: string, estimate: ProviderCallEstimator, ttlSeconds: number): Promise<ProviderReservation | undefined>
  /**
   * `usage` is what this call really used: the rows it recorded plus the estimated row for the part it could not account
   * for (`unconfirmedUsage`). The free plan's gate ignores it (it re-reads the ledger); the prepaid-token gate debits it.
   */
  release(
    tenant: string,
    reservationId: string,
    charge?: (tx: Transaction) => Promise<void>,
    usage?: readonly ProviderCallUsage[],
  ): Promise<void>
}

/** One call's usage as the spend gate sees it at settlement. */
export type ProviderCallUsage = Pick<ProviderCall, "stage" | "inputTokens" | "outputTokens" | "totalTokens" | "units" | "unit">

export type ProviderReservation = { readonly id: string; readonly estimate: ProviderCallEstimate }

/**
 * Default `expires_at` of a reservation: 35 minutes, which covers the longest model call (the 30 minute streaming limit
 * in `llm.ts`). Long recordings pass a TTL based on their duration. A reservation still unsettled after expiry keeps
 * counting toward the month's usage (`readSpent` in `model-budget.ts`).
 */
export const DEFAULT_ADMISSION_TTL_SECONDS = 35 * 60
const MAX_ADMISSION_TTL_SECONDS = 8 * 3600

export type ProviderCallEventRecorderOptions = {
  /**
   * Longest wait before a batch is written. Defaults to 2 seconds, far below the 120 second delay window of the read.
   */
  readonly flushIntervalMs?: number
  readonly maxBatch?: number
  /** Maximum rows buffered in memory; beyond it new rows are dropped. Defaults to 5,000. */
  readonly maxPending?: number
  /** Delays in milliseconds before each settlement retry. Once exhausted, later flushes and shutdown retry. */
  readonly settleRetryMs?: readonly number[]
}

type ProviderCallRow = {
  readonly id: string
  readonly tenant: string | null
  readonly stage: string
  readonly provider: string
  readonly model: string
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly totalTokens: number | null
  readonly units: number | null
  readonly unit: string | null
  readonly estimated: boolean
  readonly outcome: string
  readonly client: string | null
  readonly requestId: string | null
  readonly jobId: string | null
  readonly latencyMs: number | null
  readonly apiKeyId: string | null
  readonly principalId: string | null
  readonly route: string | null
}

/** A call's latency is capped at 24 hours so one absurd value from a broken clock does not skew p95. */
const MAX_LATENCY_MS = 86_400_000

function latency(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), MAX_LATENCY_MS) : null
}

const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/

function tokenCount(value: number | undefined): number | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/**
 * Builds a row from a call and its context. Values outside the allowed sets are normalized (an unknown purpose becomes
 * `other`, a string that does not look like a model name becomes `redacted`) so one malformed row cannot fail a whole
 * batch.
 */
function toRow(call: ProviderCall, context: ProviderCallContext = captureProviderCallContext()): ProviderCallRow {
  const unit = call.unit !== undefined && (PROVIDER_CALL_UNITS as readonly string[]).includes(call.unit)
    ? call.unit
    : null
  const units = unit !== null && call.units !== undefined && Number.isFinite(call.units) && call.units >= 0
    ? call.units
    : null
  return {
    id: newId("pce"),
    tenant: context.tenant,
    stage: (PROVIDER_CALL_STAGES as readonly string[]).includes(call.stage) ? call.stage : "other",
    provider: (PROVIDER_NAMES as readonly string[]).includes(call.provider) ? call.provider : "other",
    model: SAFE_MODEL.test(call.model) ? call.model : "redacted",
    inputTokens: tokenCount(call.inputTokens),
    outputTokens: tokenCount(call.outputTokens),
    totalTokens: tokenCount(call.totalTokens),
    units,
    unit: units === null ? null : unit,
    estimated: call.estimated,
    outcome: call.outcome === "ok" ? "ok" : "error",
    client: context.client,
    requestId: context.requestId !== null && SAFE_REQUEST_ID.test(context.requestId) ? context.requestId : null,
    jobId: context.jobId !== null && context.jobId.length <= 256 ? context.jobId : null,
    latencyMs: latency(call.latencyMs),
    apiKeyId: context.apiKeyId,
    principalId: context.principalId,
    route: context.route,
  }
}

const INSERT_SQL = `
INSERT INTO provider_call_events (
  id, tenant, stage, provider, model, input_tokens, output_tokens, total_tokens,
  units, unit, estimated, outcome, client, request_id, job_id,
  latency_ms, api_key_id, principal_id, route
)
SELECT * FROM unnest(
  $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::bigint[], $8::bigint[],
  $9::numeric[], $10::text[], $11::boolean[], $12::text[], $13::text[], $14::text[], $15::text[],
  $16::integer[], $17::text[], $18::text[], $19::text[]
)
ON CONFLICT (id) DO NOTHING`

function insertParams(rows: readonly ProviderCallRow[]): unknown[] {
  return [
    rows.map((row) => row.id),
    rows.map((row) => row.tenant),
    rows.map((row) => row.stage),
    rows.map((row) => row.provider),
    rows.map((row) => row.model),
    rows.map((row) => row.inputTokens),
    rows.map((row) => row.outputTokens),
    rows.map((row) => row.totalTokens),
    rows.map((row) => row.units),
    rows.map((row) => row.unit),
    rows.map((row) => row.estimated),
    rows.map((row) => row.outcome),
    rows.map((row) => row.client),
    rows.map((row) => row.requestId),
    rows.map((row) => row.jobId),
    rows.map((row) => row.latencyMs),
    rows.map((row) => row.apiKeyId),
    rows.map((row) => row.principalId),
    rows.map((row) => row.route),
  ]
}

/**
 * Creates the batching recorder. One per process, wired in `server.ts` and injected into the adapters through the
 * engine.
 *
 * A batch spans tenants, so it is written in the cross-tenant scope; it only inserts rows it built and reads no tenant
 * data. If any row is rejected (typically a tenant in deletion or deleted, P7501 from the lifecycle write fence) the
 * whole INSERT rolls back, and the batch is retried row by row: rejected rows are dropped, the rest are written. A late
 * batch after tenant deletion therefore writes nothing for that tenant.
 */
export function createProviderCallEventRecorder(
  db: Db | undefined,
  options: ProviderCallEventRecorderOptions = {},
): ProviderCallEventRecorder {
  let target = db
  let gate: ProviderSpendGate | undefined
  const flushIntervalMs = options.flushIntervalMs ?? 2_000
  const maxBatch = Math.max(1, options.maxBatch ?? 200)
  const maxPending = Math.max(1, options.maxPending ?? 5_000)
  const settleRetryMs = options.settleRetryMs ?? [200, 1_000, 5_000, 15_000]
  // Private buffer mutated in place: copying the array per row would be quadratic under backlog.
  const queue: ProviderCallRow[] = []
  let dropped = 0
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  // Set when a flush is requested during a write; the in-flight flush runs one more round.
  let rerun = false

  const insert = (rows: readonly ProviderCallRow[]): Promise<unknown> => {
    const current = target
    if (current === undefined) return Promise.reject(new Error("provider call recorder has no database"))
    return runAcrossAllTenants("provider-call-events-record", () => current.query(INSERT_SQL, insertParams(rows)))
  }

  const writeBatch = async (rows: readonly ProviderCallRow[]): Promise<void> => {
    try {
      await insert(rows)
      return
    } catch (error) {
      if (rows.length === 1) {
        dropped += 1
        log.error("provider_calls.record_dropped", { rows: 1, tenant: rows[0]?.tenant ?? undefined }, error)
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
      log.error("provider_calls.record_dropped", { rows: lost })
    }
  }

  const drain = async (): Promise<void> => {
    if (target === undefined) return
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatch)
      await writeBatch(batch)
    }
  }

  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    // A flush already in flight absorbs this request and runs one more round for rows that arrived after it started. Do
    // not chain a new promise behind it: under steady writes such a chain grows without bound.
    if (inFlight !== undefined) {
      rerun = true
      return inFlight
    }
    const current: Promise<void> = (async () => {
      do {
        rerun = false
        try {
          await drain()
        } catch (error: unknown) {
          log.error("provider_calls.flush_failed", undefined, error)
        }
      } while (rerun && target !== undefined && queue.length > 0)
    })().finally(() => {
      if (inFlight === current) inFlight = undefined
      // A request that arrived just as the flush finished, after its loop had exited, starts a new round.
      if (rerun && target !== undefined && queue.length > 0) void flush()
    })
    inFlight = current
    return current
  }

  const schedule = (): void => {
    if (closed || target === undefined) return
    if (queue.length >= maxBatch) {
      void flush()
      return
    }
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, flushIntervalMs)
    // Observation data must not keep the process alive; `close` writes the last batch at shutdown.
    timer.unref?.()
  }

  type Settlement = {
    readonly gate: ProviderSpendGate
    readonly tenant: string
    readonly reservationId: string
    readonly charge: ProviderCallRow | undefined
    readonly usage: readonly ProviderCallUsage[]
  }
  /** Reservations whose settlement exhausted its retries. Retried on every flush, every reservation and at shutdown. */
  const unsettled: Settlement[] = []
  /** Calls that hold a reservation and have not yet been settled. */
  let openAdmissions = 0
  const settling = new Set<Promise<void>>()
  const track = (work: Promise<void>): void => {
    settling.add(work)
    void work.finally(() => { settling.delete(work) })
  }
  const settleOnce = async (item: Settlement): Promise<void> => {
    // Write the call's own rows first, then release the reservation: the reverse leaves a moment where neither exists.
    // If this flush dropped rows, do not release: overcounting is the safe side.
    const lostBefore = dropped
    await flush()
    if (closed && dropped > lostBefore) throw new Error("ledger rows were dropped during shutdown; the reservation is kept")
    const charge = item.charge
    await item.gate.release(item.tenant, item.reservationId, charge === undefined ? undefined : async (tx) => {
      await tx.query(INSERT_SQL, insertParams([charge]))
    }, item.usage)
  }
  const settle = async (item: Settlement): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await settleOnce(item)
        return
      } catch (error: unknown) {
        const wait = settleRetryMs[attempt]
        if (wait === undefined || closed) {
          unsettled.push(item)
          log.warn("provider_calls.reservation_release_failed", { tenant: item.tenant, attempts: attempt + 1 }, error)
          return
        }
        await new Promise<void>((resolve) => { setTimeout(resolve, wait).unref?.() })
      }
    }
  }
  let retrying: Promise<void> | undefined
  const retryUnsettled = (): Promise<void> => {
    retrying ??= (async () => {
      const batch = unsettled.splice(0, unsettled.length)
      for (const item of batch) {
        try {
          await settleOnce(item)
        } catch {
          unsettled.push(item)
        }
      }
    })().finally(() => { retrying = undefined })
    return retrying
  }

  return {
    record(call) {
      try {
        if (queue.length >= maxPending) {
          dropped += 1
          return
        }
        // After close nothing is accepted unless a reservation is still open: that is a billed call finishing, and its
        // rows are written at once.
        if (closed && openAdmissions === 0) return
        queue.push(toRow(call))
        if (closed) void flush()
        else schedule()
      } catch {
        // The recorder never propagates an exception to the caller.
      }
    },
    /**
     * Reserve, call, record, settle. Settlement uses `unconfirmedUsage`: when the recorded rows cannot tell what was
     * spent (cancelled after sending, timed out, abandoned asynchronous transcription), one `estimated` row is written
     * from the reservation's estimate.
     *
     * Settlement is durable. The call's own rows are flushed first; then one transaction releases the reservation and
     * writes the estimated row (`charge` of `gate.release`). At any time the usage is therefore in the reservation or
     * in the ledger, briefly in both, which only overcounts. If the transaction fails, neither happened; it is retried
     * with backoff and then kept in `unsettled` and retried on every flush, every reservation and at shutdown. Only a
     * process crash leaves a reservation until the end of the month.
     *
     * After `closed`, while a reservation is still open, late rows are not dropped: `record` accepts and writes them at
     * once and settlement proceeds. If the database is already closed, both fail and the reservation stays.
     */
    async admit(estimate, options) {
      const current = gate
      if (current === undefined) return NOOP_PROVIDER_CALL_ADMISSION
      const context = captureProviderCallContext()
      const tenant = context.tenant
      if (tenant === null) return NOOP_PROVIDER_CALL_ADMISSION
      if (unsettled.length > 0) void retryUnsettled()
      const ttl = Math.min(MAX_ADMISSION_TTL_SECONDS, Math.max(60, Math.ceil(options?.ttlSeconds ?? DEFAULT_ADMISSION_TTL_SECONDS)))
      const reservation = await current.reserve(tenant, estimate, ttl)
      if (reservation === undefined) return NOOP_PROVIDER_CALL_ADMISSION
      let released = false
      openAdmissions += 1
      return {
        release(recorded) {
          if (released) return
          released = true
          openAdmissions -= 1
          const unconfirmed = unconfirmedUsage(reservation.estimate, recorded)
          // Attributed to the context captured at reservation time (tenant, key, route, job), like the call's own rows.
          const charge = unconfirmed === undefined ? undefined : toRow({ ...unconfirmed, estimated: true, outcome: "error" }, context)
          if (unconfirmed !== undefined) {
            log.info("provider_calls.reservation_charged", { tenant, stage: unconfirmed.stage, provider: unconfirmed.provider })
          }
          const usage: ProviderCallUsage[] = [...recorded, ...(unconfirmed === undefined ? [] : [unconfirmed])]
          track(settle({ gate: current, tenant, reservationId: reservation.id, charge, usage }))
        },
      }
    },
    attachGate(next) {
      if (closed) return
      gate = next
    },
    flush() {
      return unsettled.length === 0 ? flush() : flush().then(retryUnsettled)
    },
    attach(next) {
      if (closed) return
      target = next
      void flush()
    },
    async close() {
      closed = true
      await flush()
      // Wait for in-flight settlements and retry unsettled ones once more, so shutdown does not leave a recorded
      // reservation until the end of the month.
      await Promise.allSettled([...settling])
      if (unsettled.length > 0) await retryUnsettled()
      if (unsettled.length > 0) log.error("provider_calls.reservations_unsettled", { reservations: unsettled.length })
      await flush()
      if (queue.length > 0) {
        dropped += queue.length
        log.error("provider_calls.record_dropped", { rows: queue.length })
        queue.splice(0, queue.length)
      }
    },
    get pending() {
      return queue.length
    },
    get dropped() {
      return dropped
    },
  }
}

export const PROVIDER_CALL_PAGE_DEFAULT = 100
export const PROVIDER_CALL_PAGE_MAX = 1_000

export type ProviderCallEvent = {
  readonly id: string
  readonly tenant: string | null
  readonly stage: string
  readonly provider: string
  readonly model: string
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly totalTokens: number | null
  readonly units: number | null
  readonly unit: string | null
  readonly estimated: boolean
  readonly outcome: string
  readonly client: string | null
  readonly requestId: string | null
  readonly jobId: string | null
  readonly latencyMs: number | null
  readonly apiKeyId: string | null
  readonly principalId: string | null
  readonly route: string | null
  readonly createdAt: string
}

export type ProviderCallEventPage = {
  /** Ordered by (created_at, id), oldest first. */
  readonly events: readonly ProviderCallEvent[]
  /** Position after the last row. An empty page returns `after` unchanged, or null when no `after` was given. */
  readonly nextCursor: string | null
}

type EventRow = {
  readonly id: string
  readonly tenant: string | null
  readonly stage: string
  readonly provider: string
  readonly model: string
  readonly input_tokens: number | null
  readonly output_tokens: number | null
  readonly total_tokens: number | null
  readonly units: number | null
  readonly unit: string | null
  readonly estimated: boolean
  readonly outcome: string
  readonly client: string | null
  readonly request_id: string | null
  readonly job_id: string | null
  readonly latency_ms: number | null
  readonly api_key_id: string | null
  readonly principal_id: string | null
  readonly route: string | null
  readonly created_at: string
}

/**
 * Reads one page across all tenants, for the operator's admin view. Delay window and cursor are the same as in
 * `llm-usage-events.ts`: rows younger than 120 seconds are withheld and the cursor is an opaque `(created_at, id)`.
 * `created_at` is the database clock at write time, at most two seconds after the call, so the window still covers it.
 */
export async function listProviderCallEvents(
  db: Queryable,
  input: { readonly after?: string; readonly limit: number },
): Promise<ProviderCallEventPage> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > PROVIDER_CALL_PAGE_MAX) {
    throw new EngineError("validation_error", 422, `limit must be an integer between 1 and ${PROVIDER_CALL_PAGE_MAX}`, "limit")
  }
  const position = input.after === undefined ? undefined : decodeUsageCursor(input.after)
  const params: unknown[] = [LLM_USAGE_VISIBILITY_DELAY_SECONDS]
  const keyset = position === undefined
    ? ""
    : `\n        AND (created_at, id) > ($${params.push(position.createdAt)}::timestamptz, $${params.push(position.id)})`
  const result = await runAcrossAllTenants("provider-call-events-read", () =>
    db.query<EventRow>(
      `SELECT id, tenant, stage, provider, model, input_tokens, output_tokens, total_tokens,
              units::float8 AS units, unit, estimated, outcome, client, request_id, job_id,
              latency_ms, api_key_id, principal_id, route,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
         FROM provider_call_events
        WHERE created_at <= now() - make_interval(secs => $1)${keyset}
        ORDER BY created_at, id
        LIMIT $${params.push(input.limit)}`,
      params,
    ))
  const last = result.rows.at(-1)
  return {
    events: result.rows.map((row) => ({
      id: row.id,
      tenant: row.tenant,
      stage: row.stage,
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      totalTokens: row.total_tokens,
      units: row.units,
      unit: row.unit,
      estimated: row.estimated,
      outcome: row.outcome,
      client: row.client,
      requestId: row.request_id,
      jobId: row.job_id,
      latencyMs: row.latency_ms,
      apiKeyId: row.api_key_id,
      principalId: row.principal_id,
      route: row.route,
      createdAt: row.created_at,
    })),
    nextCursor: last === undefined ? (input.after ?? null) : encodeUsageCursor(last.created_at, last.id),
  }
}

export const PROVIDER_CALL_RETENTION_DAYS = 400
const RETENTION_BATCH = 5_000
/** Maximum batches per run; the rest waits for the next run so one sweep does not occupy the database for long. */
const RETENTION_MAX_BATCHES = 20

/**
 * Deletes rows older than 400 days in batches with `SKIP LOCKED`, safe to run on several replicas. Returns the number
 * of rows deleted. Rows of deleted tenants are removed by tenant deletion, not here.
 */
export async function sweepExpiredProviderCallEvents(
  db: Db,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? PROVIDER_CALL_RETENTION_DAYS
  let deleted = 0
  // Batches are per tenant and pass the tenant lifecycle fence before locking ledger rows. The DELETE trigger takes the
  // shared fence anyway, and tenant deletion takes the exclusive fence and then deletes ledger rows; locking rows first
  // would deadlock with it. Tenants in deletion or deleted are skipped.
  const skipped = new Set<string>()
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const next = await runAcrossAllTenants("provider-call-events-retention-scan", () =>
      db.query<{ readonly tenant: string | null }>(
        `SELECT tenant FROM provider_call_events
          WHERE created_at < now() - make_interval(days => $1)
            AND (tenant IS NULL OR NOT (tenant = ANY($2::text[])))
          ORDER BY created_at, id
          LIMIT 1`,
        [days, [...skipped]],
      ))
    const row = next.rows[0]
    if (row === undefined) break
    const tenant = row.tenant
    let removed: number
    try {
      removed = await runAcrossAllTenants("provider-call-events-retention", () =>
        db.transaction(async (tx) => {
          if (tenant !== null) await guardTenantLifecycleWrite(tx, tenant)
          const result = await tx.query<{ readonly id: string }>(
            `WITH expired AS (
               SELECT id FROM provider_call_events
                WHERE created_at < now() - make_interval(days => $1)
                  AND tenant IS NOT DISTINCT FROM $3::text
                ORDER BY created_at, id
                LIMIT $2
                FOR UPDATE SKIP LOCKED
             )
             DELETE FROM provider_call_events AS event
              USING expired
              WHERE event.id = expired.id
             RETURNING event.id`,
            [days, RETENTION_BATCH, tenant],
          )
          return result.rows.length
        }))
    } catch (error) {
      if (tenant === null || !isTenantLifecycleWriteRejected(error)) throw error
      skipped.add(tenant)
      continue
    }
    deleted += removed
    // Every row of this batch is locked by a concurrent sweep: leave it for the next run.
    if (removed === 0) {
      if (tenant === null) break
      skipped.add(tenant)
    }
  }
  return deleted
}
