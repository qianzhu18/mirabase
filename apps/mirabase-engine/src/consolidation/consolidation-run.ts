import { randomUUID } from "node:crypto"

import type { ConsolidationProgress } from "./consolidation-progress.js"
import type { Engine } from "../engine.js"
import { newId } from "../ids.js"
import { currentContext } from "../observability/context.js"
import { log } from "../observability/logger.js"

// Run ledger of consolidation (migration 0034).
//
// Run state lives in PostgreSQL so that every replica, including one that only serves reads, sees the same answer to
// who is running, how far it is, and whether it must stop.
//
// The mechanism is the lease of jobs (`jobs/fencing.ts`):
// - starting a run writes the lease (`worker_id`, `lease_token`, `lease_expires_at`);
// - the heartbeat renews the lease and, in the same statement, writes progress and reads back `cancel_requested_at`;
// - the final write is fenced by `lease_token`: once the lease belongs to someone else nothing is written.
//
// Unlike jobs there is no queue: a run is started directly by `POST /v1/consolidations/run`, is not queued and is not
// retried automatically. See `consolidate.ts` for the reasons.

/** Lease duration, the same as for jobs (`LEASE_DURATION_SECONDS` in `jobs/fencing.ts`). */
export const CONSOLIDATION_LEASE_SECONDS = 60

/**
 * Heartbeat interval. Shorter than the 15 seconds of jobs because this heartbeat also reads back cancel requests: it
 * bounds how long a cancel takes to stop the run. The cost is at most 12 single-row UPDATEs per minute.
 */
export const CONSOLIDATION_HEARTBEAT_MS = 5_000

/**
 * Status message for a run whose lease expired and whose replica never returned. It must not be omitted: the row still
 * says `running`, and without the message the progress would appear stuck forever.
 */
export const ABANDONED_RUN_MESSAGE = "the replica running this consolidation was lost (lease expired); trigger consolidation again to rerun it"

/**
 * The progress fields a run may change. `running` is derived from the lease and the final state, not set by the caller.
 */
export type ConsolidationCounters = Omit<ConsolidationProgress, "running">

export type ConsolidationOutcome = "succeeded" | "cancelled" | "failed"

const IDLE_COUNTERS: ConsolidationCounters = {
  stage: "idle",
  totalItems: 0,
  processedItems: 0,
  organizedCount: 0,
  totalDays: 0,
  processedDays: 0,
  factCount: 0,
}

export const IDLE_CONSOLIDATION_PROGRESS: ConsolidationProgress = {
  running: false,
  ...IDLE_COUNTERS,
}

type RunRow = {
  readonly id: string
  readonly stage: string
  readonly total_items: number
  readonly processed_items: number
  readonly organized_count: number
  readonly total_days: number
  readonly processed_days: number
  readonly fact_count: number
  readonly last_error: string | null
  readonly active: boolean
  readonly abandoned: boolean
}

function toStage(raw: string): ConsolidationProgress["stage"] {
  switch (raw) {
    case "indexing":
    case "classifying":
    case "understanding":
      return raw
    default:
      return "idle"
  }
}

/**
 * Returns the progress of the tenant's latest run. Every replica gives the same answer, including retrieval-only
 * replicas that never execute runs.
 *
 * When no run exists the result is the idle zero value, which keeps the wire shape of `GET
 * /v1/consolidations/run/status` unchanged.
 */
export async function readConsolidationProgress(engine: Engine): Promise<ConsolidationProgress> {
  const result = await engine.db.query<RunRow>(
    `SELECT id, stage, total_items, processed_items, organized_count,
            total_days, processed_days, fact_count, last_error,
            (status = 'running' AND lease_expires_at > now()) AS active,
            (status = 'running' AND lease_expires_at <= now()) AS abandoned
       FROM consolidation_runs
      WHERE tenant = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [engine.tenant],
  )
  const row = result.rows[0]
  if (row === undefined) return IDLE_CONSOLIDATION_PROGRESS
  // An abandoned run is marked failed by the next trigger (see `ConsolidationRun.start`). The read path does not write.
  const lastError = row.last_error ?? (row.abandoned ? ABANDONED_RUN_MESSAGE : undefined)
  return {
    running: row.active,
    stage: toStage(row.stage),
    totalItems: row.total_items,
    processedItems: row.processed_items,
    organizedCount: row.organized_count,
    totalDays: row.total_days,
    processedDays: row.processed_days,
    factCount: row.fact_count,
    ...(lastError === undefined ? {} : { lastError }),
  }
}

export type CancelConsolidationResult =
  | { readonly kind: "requested"; readonly runId: string }
  | { readonly kind: "not_running" }

/**
 * Requests cancellation of the tenant's current run.
 *
 * Only the row is written, no process memory, which is what makes a cancel work across replicas: the replica executing
 * the run reads it on its next heartbeat.
 *
 * Returns `not_running` when no run is active, and the route then does not report success.
 *
 * A repeated request still succeeds (`COALESCE` keeps the first timestamp): the run is running and the cancel is
 * pending.
 */
export async function requestConsolidationCancel(engine: Engine): Promise<CancelConsolidationResult> {
  const result = await engine.db.query<{ readonly id: string }>(
    `UPDATE consolidation_runs
        SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
            updated_at = now()
      WHERE tenant = $1
        AND status = 'running'
        AND lease_expires_at > now()
      RETURNING id`,
    [engine.tenant],
  )
  const row = result.rows[0]
  return row === undefined ? { kind: "not_running" } : { kind: "requested", runId: row.id }
}

/**
 * Handle of one run: the progress snapshot held by this process plus the lease on the row.
 *
 * Progress accumulates in memory and `flush` writes it in one statement.
 */
export class ConsolidationRun {
  #counters: ConsolidationCounters = IDLE_COUNTERS
  #cancelled = false
  #released = false
  #timer: ReturnType<typeof setInterval> | undefined

  private constructor(
    private readonly engine: Engine,
    readonly id: string,
    private readonly leaseToken: string,
  ) {
    this.#timer = setInterval(() => {
      void this.flush().catch((error: unknown) => {
        // A failed heartbeat does not mean the lease is lost (transient error, lock contention). If it is lost, the
        // lease expires and the next trigger marks the run failed; here the failure is only logged.
        log.warn("consolidation.heartbeat_failed", { run_id: this.id }, error)
      })
    }, CONSOLIDATION_HEARTBEAT_MS)
    // The heartbeat must not keep the process alive.
    this.#timer.unref?.()
  }

  /**
   * Starts a run: marks an abandoned run failed, then inserts the new row, both in one transaction. Returns `undefined`
   * when the tenant already has a run in progress.
   *
   * Closing the abandoned run is how this path heals. If the executing process crashes mid-run, the row stays `running`
   * and `consolidation_runs_active_uq` would make every later `POST /run` return `already_running`. An expired lease
   * means not running, and the next trigger cleans up, so no background sweeper job is needed.
   *
   * `ON CONFLICT … DO NOTHING` is required for correctness: when two replicas are triggered at once, a
   * check-then-insert in the application would let both through and two runs would process the same days concurrently.
   */
  static async start(engine: Engine): Promise<ConsolidationRun | undefined> {
    const runId = newId("crn")
    // The lease token and worker id are UUIDs as for jobs. The token is used only for fencing and `worker_id` only to
    // identify the replica; neither carries business meaning.
    const leaseToken = randomUUID()
    const workerId = randomUUID()
    const originated = currentContext()
    return engine.db.transaction(async (tx) => {
      const reaped = await tx.query<{ readonly id: string }>(
        `UPDATE consolidation_runs
            SET status = 'failed',
                last_error = COALESCE(last_error, $2),
                worker_id = NULL,
                lease_token = NULL,
                heartbeat_at = NULL,
                lease_expires_at = NULL,
                finished_at = now(),
                updated_at = now()
          WHERE tenant = $1
            AND status = 'running'
            AND lease_expires_at <= now()
          RETURNING id`,
        [engine.tenant, ABANDONED_RUN_MESSAGE],
      )
      for (const row of reaped.rows) {
        // A reclaimed lease means a replica died mid-run, the same kind of signal as `worker.leases_reclaimed`.
        log.warn("consolidation.run_reclaimed", { run_id: row.id })
      }
      const inserted = await tx.query<{ readonly id: string }>(
        `INSERT INTO consolidation_runs (
           id, tenant, status, stage, worker_id, lease_token,
           heartbeat_at, lease_expires_at, trace_id, request_id
         )
         VALUES ($1, $2, 'running', 'idle', $3, $4, now(), now() + ($5 || ' seconds')::interval, $6, $7)
         ON CONFLICT (tenant) WHERE status = 'running' DO NOTHING
         RETURNING id`,
        [
          runId,
          engine.tenant,
          workerId,
          leaseToken,
          String(CONSOLIDATION_LEASE_SECONDS),
          originated?.trace_id ?? null,
          originated?.request_id ?? null,
        ],
      )
      if (inserted.rows[0] === undefined) return undefined
      return new ConsolidationRun(engine, runId, leaseToken)
    })
  }

  /** Current progress snapshot (read-only). Read it before using `patch` on cumulative fields. */
  get progress(): ConsolidationCounters {
    return this.#counters
  }

  /**
   * Whether the run must stop.
   *
   * True in two cases: a cancel was requested, or the row no longer belongs to this process (its lease expired and was
   * taken over). The second case must stop too: the run would spend model calls nobody tracks, and its progress writes
   * would be fenced off.
   */
  get cancelled(): boolean {
    return this.#cancelled
  }

  /** Updates the local snapshot without SQL. A later `flush` writes it. */
  patch(fields: Partial<ConsolidationCounters>): void {
    this.#counters = { ...this.#counters, ...fields }
  }

  /**
   * Renews the lease, writes progress and reads back the cancel request. Every call issues the statement. Do not skip
   * the write when the snapshot is unchanged: the call would then silently stop reading cancel requests.
   */
  async flush(): Promise<void> {
    if (this.#released) return
    const counters = this.#counters
    const result = await this.engine.db.query<{ readonly cancel_requested: boolean }>(
      `UPDATE consolidation_runs
          SET stage = $3,
              total_items = $4,
              processed_items = $5,
              organized_count = $6,
              total_days = $7,
              processed_days = $8,
              fact_count = $9,
              last_error = $10,
              heartbeat_at = now(),
              lease_expires_at = now() + ($11 || ' seconds')::interval,
              updated_at = now()
        WHERE id = $1 AND lease_token = $2 AND status = 'running'
        RETURNING cancel_requested_at IS NOT NULL AS cancel_requested`,
      [
        this.id,
        this.leaseToken,
        counters.stage,
        counters.totalItems,
        counters.processedItems,
        counters.organizedCount,
        counters.totalDays,
        counters.processedDays,
        counters.factCount,
        counters.lastError ?? null,
        String(CONSOLIDATION_LEASE_SECONDS),
      ],
    )
    const row = result.rows[0]
    if (row === undefined) {
      // The fence failed: the row no longer belongs to this process. Treated as a cancel; see `cancelled`.
      this.#cancelled = true
      this.#released = true
      this.stopHeartbeat()
      log.warn("consolidation.lease_lost", { run_id: this.id })
      return
    }
    if (row.cancel_requested) this.#cancelled = true
  }

  /**
   * Writes the final state and releases the lease. Writes nothing when the fence fails because the row was taken over.
   */
  async finish(outcome: ConsolidationOutcome): Promise<void> {
    this.stopHeartbeat()
    if (this.#released) return
    this.#released = true
    const counters = this.#counters
    await this.engine.db.query(
      `UPDATE consolidation_runs
          SET status = $3,
              stage = $4,
              total_items = $5,
              processed_items = $6,
              organized_count = $7,
              total_days = $8,
              processed_days = $9,
              fact_count = $10,
              last_error = $11,
              worker_id = NULL,
              lease_token = NULL,
              heartbeat_at = NULL,
              lease_expires_at = NULL,
              finished_at = now(),
              updated_at = now()
        WHERE id = $1 AND lease_token = $2 AND status = 'running'`,
      [
        this.id,
        this.leaseToken,
        outcome,
        counters.stage,
        counters.totalItems,
        counters.processedItems,
        counters.organizedCount,
        counters.totalDays,
        counters.processedDays,
        counters.factCount,
        counters.lastError ?? null,
      ],
    )
  }

  private stopHeartbeat(): void {
    if (this.#timer === undefined) return
    clearInterval(this.#timer)
    this.#timer = undefined
  }
}
