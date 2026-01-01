import { randomBytes } from "node:crypto"

import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import { z } from "zod"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { developerAccountBlockedSql } from "../developer-api/account-state.js"
import { newId } from "../ids.js"
import type { DreamCell } from "./cells.js"
import { DORMANT_VETO_FACT_PATTERN, factDigestSql } from "./marks.js"

/**
 * Writes to `memory_dream_runs` (migration 0104): create, claim, lease fencing, cursor, terminal state, requeue,
 * retention. The design follows `tree_jobs` without importing its internals: a claim is a short cross-tenant
 * transaction with `FOR UPDATE SKIP LOCKED`, `next_run_at` is both the queue time and the lease expiry, every chunk
 * commit checks the token and renews the lease, and the cursor commits in the same transaction as the chunk's writes.
 *
 * Time is compared and computed only in SQL, never through a JS Date.
 */

export const DREAM_RUN_ID_PREFIX = "drm_"
export const DREAM_LEASE_SECONDS = 60
/**
 * Backoff before a `space_busy` run (the suppression lock was not acquired within 2 seconds in the apply phase) is
 * claimed again. Not counted as a failure.
 */
export const DREAM_BACKOFF_SECONDS = 30
/** Consecutive claims without progress before the run fails with `internal_error`. */
export const DREAM_MAX_ATTEMPTS = 5
export const DREAM_CHUNK_FACTS = 200
/**
 * Maximum facts verified per run; the rest is recorded as `remaining`. A successful terminal state keeps the cursor,
 * and the cell's next run (manual or timed) resumes from it. At the end (`remaining = 0`) the cursor is cleared and the
 * following run starts over. See `resumeSeedSql`.
 */
export const DREAM_RUN_FACT_LIMIT = 10_000
/** Days a run is kept after its terminal state. Actions are deleted with the run by cascade. */
export const DREAM_RUN_RETENTION_DAYS = 90
/** Undo window: 30 days after `finished_at`, or 3 later successful runs of the cell, whichever comes first. */
export const DREAM_UNDO_WINDOW_DAYS = 30
export const DREAM_UNDO_WINDOW_RUNS = 3

export function isDreamRunId(id: string): boolean {
  return id.startsWith(DREAM_RUN_ID_PREFIX)
}

export const DREAM_STATUSES = ["queued", "running", "succeeded", "failed"] as const
export type DreamStatus = (typeof DREAM_STATUSES)[number]
export type DreamTrigger = "manual" | "schedule"

const Count = z.number().int().nonnegative()

export const D4_SKIP_REASONS = [
  "deployment_off", "model_not_configured", "space_off", "distill_disabled", "distill_paused",
  "rate_limited", "token_budget", "group_limit", "too_many_open_proposals",
] as const
export type D4SkipReason = (typeof D4_SKIP_REASONS)[number]

/**
 * Progress and results of D4, stored in `counts.d4` of the run row. Whole-cell numbers; omitted for members with a read
 * root (`DevDream.d4`).
 */
export const DreamD4CountsSchema = z.object({
  status: z.enum(["ran", "skipped"]),
  skipped: z.enum(D4_SKIP_REASONS).optional(),
  nominated: Count,
  judged: Count,
  cached: Count,
  proposed: Count,
  shadow: Count,
  discarded: Count,
  stale_skipped: Count,
  failed: Count,
  remaining: Count,
  tokens: Count,
}).strict()
export type DreamD4Counts = z.infer<typeof DreamD4CountsSchema>


/**
 * Whole-cell counts stored on the run row; they contain no user text. The counts filtered per requester
 * (`dormant_marked`, `dormancy_candidates`, `dormant_unused`, `undone`, `conflict_skipped`) are computed from the
 * action table when read; the stored values serve only the runner and tell whether the dormancy phase ran.
 */
export const DreamCountsSchema = z.object({
  checked: Count.optional(),
  skipped_confirmed: Count.optional(),
  skipped_not_ready: Count.optional(),
  skipped_no_quote: Count.optional(),
  stale_skipped: Count.optional(),
  vetoed: Count.optional(),
  already_dormant: Count.optional(),
  dormant_marked: Count.optional(),
  groups: Count.optional(),
  grouped_facts: Count.optional(),
  remaining: Count.optional(),
  /**
   * Present once the dormancy phase ran: facts judged to sleep and still valid on re-check (`reported` plus `applied`).
   */
  dormancy_candidates: Count.optional(),
  dormant_unused: Count.optional(),
  /**
   * Facts computed in the dormancy phase, including those that failed the re-check. Counted against
   * `DORMANCY_RUN_LIMIT`; not exposed.
   */
  dormancy_handled: Count.optional(),
  d4: DreamD4CountsSchema.optional(),
}).strict()
export type DreamCounts = z.infer<typeof DreamCountsSchema>

/** The four view numbers: `*_before` is recorded in the first chunk and `*_after` in the last. */
export const DreamViewSchema = z.object({
  live_before: Count,
  tokens_before: Count,
  live_after: Count.optional(),
  tokens_after: Count.optional(),
}).strict()
export type DreamView = z.infer<typeof DreamViewSchema>

export type DreamRunRow = {
  readonly tenant: string
  readonly id: string
  readonly space_id: string
  readonly cell: DreamCell
  readonly trigger: DreamTrigger
  readonly status: DreamStatus
  readonly phase: string | null
  readonly cursor: string | null
  readonly counts: unknown
  readonly view: unknown
  readonly attempts: number
  readonly lease_token: string | null
  /** Who started the run (NULL for a scheduled run's key): the runner charges its model work to them (`runner.ts`). */
  readonly principal_id: string | null
  readonly key_id: string | null
}

const RUN_COLUMNS = "tenant, id, space_id, cell, trigger, status, phase, cursor, counts, view, attempts, lease_token, principal_id, key_id"

export type LeasedDreamRun = DreamRunRow & { readonly lease_token: string }

/**
 * SQL subquery for where the cell resumes, with columns `cursor` and `fact_watermark`: the cursor left by the latest
 * successful run, and its watermark. If that run reached the end (NULL cursor) the next starts over without a
 * watermark, which the first chunk records again.
 *
 * The watermark is carried because one pass from start to end can span several runs. It must be the one recorded when
 * the pass began; otherwise later runs would advance it and facts distilled before the cursor during the pass would
 * never be verified. A failed run leaves no cursor (`finishRun`), so the next run resumes from the last successful one.
 * The three arguments must be constants from the call site.
 */
export function resumeSeedSql(tenant: string, space: string, cell: string): string {
  return `SELECT prior.cursor, CASE WHEN prior.cursor IS NULL THEN NULL ELSE prior.fact_watermark END AS fact_watermark
      FROM memory_dream_runs AS prior
     WHERE prior.tenant = ${tenant} AND prior.space_id = ${space} AND prior.cell = ${cell} AND prior.status = 'succeeded'
     ORDER BY prior.finished_at DESC, prior.id DESC
     LIMIT 1`
}

/**
 * Inserts a manually triggered run in the request transaction, after the Space lock. Returns undefined when the cell
 * already has a queued or running run (partial unique index); the caller answers 409 `dream_run_in_flight`.
 */
export async function insertManualRun(tx: Transaction, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly cell: DreamCell
  readonly principalId: string
  readonly keyId: string | undefined
  readonly requestId?: string | undefined
  readonly traceId?: string | undefined
}): Promise<string | undefined> {
  const rows = await tx.query<{ readonly id: string }>(
    `INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, principal_id, key_id, request_id, trace_id, cursor, fact_watermark)
     SELECT $1, $2, $3, $4, 'manual', $5, $6, $7, $8, resume.cursor, resume.fact_watermark
       FROM (SELECT 1) AS one
       LEFT JOIN LATERAL (${resumeSeedSql("$1::text", "$3::text", "$4::text")}) AS resume ON TRUE
     ON CONFLICT (tenant, space_id, cell) WHERE status IN ('queued', 'running') DO NOTHING
     RETURNING id`,
    [
      input.tenantId, newId("drm"), input.spaceId, input.cell, input.principalId, input.keyId ?? null,
      input.requestId ?? null, input.traceId ?? null,
    ],
  )
  return rows.rows[0]?.id
}

function newLeaseToken(): string {
  return randomBytes(16).toString("hex")
}

/**
 * Claims a runnable run: queued and due, or with an expired lease. Cross-tenant, since the owner is unknown before the
 * claim. Tenants being deleted are skipped (their rows are covered by the lifecycle write fence), as are tenants whose
 * account is disabled or rejected; their runs stay queued until the account is restored. `SKIP LOCKED`: of two runners
 * racing for a row one gets it and the other does not wait.
 *
 * Fair across tenants: first the tenant with the fewest running runs, then the one served longest ago (never served
 * first), then by due time. However many runs one tenant queues, each claim moves it behind the other tenants with
 * work. The two subqueries run once per due row on the tenant primary-key prefix.
 */
export async function claimDreamRun(db: Db): Promise<LeasedDreamRun | undefined> {
  const token = newLeaseToken()
  // Claims are serialized by a queue-level transaction lock. The ordering reads how many runs a tenant has in flight
  // from the statement snapshot, so concurrent claims would not see each other and would all pick the same tenant. The
  // lock covers only this statement; the run executes outside it.
  const claimed = await runAcrossAllTenants("memory-dreams-claim", () => db.transaction(async (tx) => {
    await acquireAdvisoryXactLock(tx, ["queue-claim", "memory_dream_runs"])
    return tx.query<DreamRunRow>(
      `WITH next AS (
         SELECT run.tenant, run.id FROM memory_dream_runs AS run
          WHERE run.status IN ('queued', 'running') AND run.next_run_at <= now()
            AND NOT EXISTS (
              SELECT 1 FROM tenant_lifecycle_state AS state
               WHERE state.tenant = run.tenant AND state.state <> 'active')
            AND NOT ${developerAccountBlockedSql("run.tenant")}
          ORDER BY
            (SELECT count(*) FROM memory_dream_runs AS busy
              WHERE busy.tenant = run.tenant AND busy.id <> run.id
                AND busy.status = 'running' AND busy.lease_expires_at > now()),
            (SELECT max(served.started_at) FROM memory_dream_runs AS served
              WHERE served.tenant = run.tenant AND served.id <> run.id) NULLS FIRST,
            run.next_run_at, run.id
          LIMIT 1
          FOR UPDATE OF run SKIP LOCKED
       )
       UPDATE memory_dream_runs AS run
          SET status = 'running', lease_token = $1, attempts = run.attempts + 1,
              started_at = COALESCE(run.started_at, now()),
              lease_expires_at = now() + make_interval(secs => $2), next_run_at = now() + make_interval(secs => $2)
         FROM next
        WHERE run.tenant = next.tenant AND run.id = next.id
       RETURNING ${RUN_COLUMNS.split(",").map((column) => `run.${column.trim()}`).join(", ")}`,
      [token, DREAM_LEASE_SECONDS],
    )
  }))
  const row = claimed.rows[0]
  return row === undefined ? undefined : { ...row, lease_token: token }
}

/**
 * The lease is no longer held: another runner took over, or the run was deleted by the Space deletion cascade. The
 * chunk rolls back and the runner lets go.
 */
export class DreamLeaseLost extends Error {
  override readonly name = "DreamLeaseLost"
}

/**
 * Locks the run row and checks the lease in the apply phase. An expired lease nobody else has claimed still counts as
 * held: fencing compares the token.
 */
export async function lockLeasedRun(tx: Transaction, run: LeasedDreamRun): Promise<DreamRunRow> {
  const rows = await tx.query<DreamRunRow>(
    `SELECT ${RUN_COLUMNS} FROM memory_dream_runs WHERE tenant = $1 AND id = $2 FOR UPDATE`,
    [run.tenant, run.id],
  )
  const row = rows.rows[0]
  if (row?.status !== "running" || row.lease_token !== run.lease_token) throw new DreamLeaseLost()
  return row
}

/**
 * Renews the lease during a model call with a single statement that touches only the run row. Returns false when the
 * lease is no longer held.
 */
export async function renewDreamLease(db: Queryable, run: LeasedDreamRun): Promise<boolean> {
  const rows = await db.query(
    `UPDATE memory_dream_runs
        SET lease_expires_at = now() + make_interval(secs => $3), next_run_at = now() + make_interval(secs => $3)
      WHERE tenant = $1 AND id = $2 AND lease_token = $4 AND status = 'running'
      RETURNING id`,
    [run.tenant, run.id, DREAM_LEASE_SECONDS, run.lease_token],
  )
  return rows.rows.length > 0
}

export type DreamProgress = {
  readonly phase: string
  readonly cursor: string | null
  readonly counts: DreamCounts
  readonly view?: DreamView
  /**
   * In the first chunk, records the latest distillation time in the cell's ledger; scheduling uses it to detect new
   * facts. A run resuming from a cursor was created with the watermark of its pass and does not overwrite it.
   */
  readonly recordWatermark?: boolean
}

const WATERMARK_SQL = (tenant: string, space: string, cell: string): string => `(
  SELECT max(ledger.distilled_at) FROM entry_distillations AS ledger
    JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
   WHERE e.tenant = ${tenant} AND e.collection_id = ${space}
     AND (CASE WHEN e.memory_scope IS NULL OR e.memory_scope = 'project' THEN 'project' ELSE e.memory_scope END) = ${cell})`

/**
 * Advances the cursor and renews the lease in the same transaction as the chunk's writes. Progress resets the
 * consecutive-failure count.
 */
export async function advanceRun(tx: Transaction, run: LeasedDreamRun, progress: DreamProgress): Promise<void> {
  await tx.query(
    `UPDATE memory_dream_runs AS run
        SET phase = $3, cursor = $4, counts = $5::jsonb, view = COALESCE($6::jsonb, run.view), attempts = 0,
            fact_watermark = CASE WHEN $9 AND run.fact_watermark IS NULL
                                  THEN ${WATERMARK_SQL("run.tenant", "run.space_id", "run.cell")} ELSE run.fact_watermark END,
            lease_expires_at = now() + make_interval(secs => $7), next_run_at = now() + make_interval(secs => $7)
      WHERE run.tenant = $1 AND run.id = $2 AND run.lease_token = $8`,
    [
      run.tenant, run.id, progress.phase, progress.cursor, JSON.stringify(progress.counts),
      progress.view === undefined ? null : JSON.stringify(progress.view), DREAM_LEASE_SECONDS, run.lease_token,
      progress.recordWatermark === true,
    ],
  )
}

export type DreamOutcome =
  | {
    readonly status: "succeeded"
    readonly counts: DreamCounts
    readonly view: DreamView
    readonly recordWatermark?: boolean
    /**
     * The id of the last verified fact when the limit was reached with facts left; kept in `cursor` on the terminal
     * state for the next run. Null at the end.
     */
    readonly resumeAfter: string | null
  }
  | { readonly status: "failed"; readonly code: string; readonly field?: string | undefined }

/**
 * Writes the terminal state and releases the lease. The cursor is kept only on success before the end (`resumeAfter`)
 * and cleared otherwise. Writes only while the lease is still held and returns whether it wrote. A successful terminal
 * state is written in the same transaction as the last chunk (pass the transaction); a failure is written separately
 * after that chunk rolled back, keeping the counts and view of the committed chunks.
 */
export async function finishRun(db: Queryable, run: LeasedDreamRun, outcome: DreamOutcome): Promise<boolean> {
  const succeeded = outcome.status === "succeeded"
  const rows = await db.query(
    `UPDATE memory_dream_runs AS run
        SET status = $3, phase = NULL, cursor = $10, lease_token = NULL, lease_expires_at = NULL,
            counts = COALESCE($4::jsonb, run.counts), view = COALESCE($5::jsonb, run.view),
            fact_watermark = CASE WHEN $8 AND run.fact_watermark IS NULL
                                  THEN ${WATERMARK_SQL("run.tenant", "run.space_id", "run.cell")} ELSE run.fact_watermark END,
            error_code = $6, error_field = $7, finished_at = now(),
            attempts = CASE WHEN $3 = 'succeeded' THEN 0 ELSE run.attempts END
      WHERE run.tenant = $1 AND run.id = $2 AND run.lease_token = $9 AND run.status = 'running'
      RETURNING run.id`,
    [
      run.tenant, run.id, outcome.status,
      succeeded ? JSON.stringify(outcome.counts) : null, succeeded ? JSON.stringify(outcome.view) : null,
      succeeded ? null : outcome.code.slice(0, 64), succeeded ? null : outcome.field?.slice(0, 256) ?? null,
      succeeded && outcome.recordWatermark === true, run.lease_token, succeeded ? outcome.resumeAfter : null,
    ],
  )
  return rows.rows.length > 0
}

/**
 * Returns the run to the queue to be claimed after `delaySeconds`, cursor untouched. `refund`: this claim does not
 * count as a failure (backoff, shutdown).
 */
export async function requeueRun(
  db: Queryable,
  run: LeasedDreamRun,
  input: { readonly delaySeconds?: number; readonly refund: boolean },
): Promise<void> {
  await db.query(
    `UPDATE memory_dream_runs
        SET status = 'queued', lease_token = NULL, lease_expires_at = NULL,
            attempts = CASE WHEN $5 THEN GREATEST(attempts - 1, 0) ELSE attempts END,
            next_run_at = now() + make_interval(secs => $3)
      WHERE tenant = $1 AND id = $2 AND lease_token = $4 AND status = 'running'`,
    [run.tenant, run.id, input.delaySeconds ?? DREAM_BACKOFF_SECONDS, run.lease_token, input.refund],
  )
}

export function attemptsExhausted(run: Pick<DreamRunRow, "attempts">): boolean {
  return run.attempts > DREAM_MAX_ATTEMPTS
}

/** Parses the stored counts. Unparseable counts are treated as zero, which only happens for an empty row. */
export function countsOf(row: Pick<DreamRunRow, "counts">): DreamCounts {
  const parsed = DreamCountsSchema.safeParse(row.counts)
  return parsed.success ? parsed.data : {}
}

export function viewOf(row: Pick<DreamRunRow, "view">): DreamView | undefined {
  if (row.view === null || row.view === undefined) return undefined
  const parsed = DreamViewSchema.safeParse(row.view)
  return parsed.success ? parsed.data : undefined
}

/**
 * SQL expression for an open undo window: terminal state, not undone, less than 30 days after the anchor, and fewer
 * than 3 later successful runs of the cell. `run` is the alias of the run row and must be a constant from the call
 * site.
 */
export function undoWindowOpenSql(run: string): string {
  const anchor = undoAnchorSql(run)
  return `(${run}.status IN ('succeeded', 'failed') AND ${run}.undone_at IS NULL
    AND ${anchor} > now() - make_interval(days => ${String(DREAM_UNDO_WINDOW_DAYS)})
    AND (SELECT count(*) FROM memory_dream_runs AS later
          WHERE later.tenant = ${run}.tenant AND later.space_id = ${run}.space_id AND later.cell = ${run}.cell
            AND later.status = 'succeeded' AND later.finished_at > ${anchor}) < ${String(DREAM_UNDO_WINDOW_RUNS)})`
}

/**
 * SQL for the anchor of the undo window: the later of the run's end and its last applied approval, so a supersession
 * approved on day 29 can still be undone the next day. `GREATEST` ignores NULL, so a run without approvals uses
 * `finished_at`. `run` must be a constant from the call site.
 */
export function undoAnchorSql(run: string): string {
  return `GREATEST(${run}.finished_at, (SELECT max(landed.created_at) FROM memory_dream_actions AS landed
    WHERE landed.tenant = ${run}.tenant AND landed.run_id = ${run}.id AND landed.action IN ('supersede', 'merge')))`
}

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes runs 90 days after their terminal state; actions cascade. The period starts at the undo anchor (the later of
 * `finished_at` and the last approval), so the actions of a late-approved run are not deleted before the window
 * promised by `undo_expires_at` ends. The `finished_at` condition is implied by the anchor condition and is kept for
 * the index. Tenants being deleted are skipped. One transaction per batch; `SKIP LOCKED` lets replicas delete disjoint
 * rows.
 */
export async function sweepFinishedDreamRuns(
  db: Db,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  const days = input.retentionDays ?? DREAM_RUN_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("memory-dreams-retention", () =>
      db.transaction(async (tx) => {
        const result = await tx.query(
          `WITH expired AS (
             SELECT run.tenant, run.id FROM memory_dream_runs AS run
              WHERE run.finished_at < now() - make_interval(days => $1)
                AND ${undoAnchorSql("run")} < now() - make_interval(days => $1)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state
                   WHERE state.tenant = run.tenant AND state.state <> 'active')
              ORDER BY run.finished_at
              LIMIT $2
              FOR UPDATE OF run SKIP LOCKED
           )
           DELETE FROM memory_dream_runs AS run USING expired
            WHERE run.tenant = expired.tenant AND run.id = expired.id
           RETURNING run.id`,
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
 * Removes dangling derived state: marks, served rows and dormant vetoes whose fact is gone, links with a missing end,
 * and marks whose version no longer equals the ledger version or whose digest no longer equals the fact's content.
 * These tables have no foreign keys to the fact and ledger tables, which would add a check to every fact deletion and purge,
 * so this sweep cleans them. The rows hold no user text, and while dangling they cannot be joined by the read path.
 */
export async function sweepDanglingDreamState(db: Db, input: { readonly signal?: AbortSignal } = {}): Promise<number> {
  const statements = [
    `DELETE FROM memory_fact_marks AS mark
      WHERE (mark.tenant, mark.fact_id, mark.reason) IN (
        SELECT stale.tenant, stale.fact_id, stale.reason FROM memory_fact_marks AS stale
         WHERE NOT EXISTS (
                 SELECT 1 FROM entry_distillations AS ledger JOIN facts AS f ON f.tenant = ledger.tenant AND f.id = stale.fact_id
                  WHERE ledger.tenant = stale.tenant AND ledger.entry_id = stale.entry_id
                    AND ledger.version_id = stale.version_id AND stale.fact_id = ANY(ledger.fact_ids)
                    AND stale.fact_digest = ${factDigestSql("f")})
           AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = stale.tenant AND state.state <> 'active')
         LIMIT $1 FOR UPDATE OF stale SKIP LOCKED)
      RETURNING 1`,
    `DELETE FROM memory_served AS served
      WHERE (served.tenant, served.fact_id) IN (
        SELECT stale.tenant, stale.fact_id FROM memory_served AS stale
         WHERE NOT EXISTS (SELECT 1 FROM facts AS f WHERE f.tenant = stale.tenant AND f.id = stale.fact_id)
           AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = stale.tenant AND state.state <> 'active')
         LIMIT $1 FOR UPDATE OF stale SKIP LOCKED)
      RETURNING 1`,
    `DELETE FROM memory_fact_links AS link
      WHERE (link.tenant, link.fact_id) IN (
        SELECT stale.tenant, stale.fact_id FROM memory_fact_links AS stale
         WHERE (NOT EXISTS (SELECT 1 FROM facts AS f WHERE f.tenant = stale.tenant AND f.id = stale.fact_id)
             OR NOT EXISTS (SELECT 1 FROM facts AS f WHERE f.tenant = stale.tenant AND f.id = stale.target_fact_id))
           AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = stale.tenant AND state.state <> 'active')
         LIMIT $1 FOR UPDATE OF stale SKIP LOCKED)
      RETURNING 1`,
    `DELETE FROM memory_dream_vetoes AS veto
      WHERE (veto.tenant, veto.space_id, veto.cell, veto.action, veto.subject) IN (
        SELECT stale.tenant, stale.space_id, stale.cell, stale.action, stale.subject FROM memory_dream_vetoes AS stale
         WHERE stale.action IN ('dormant', 'dormant:unused')
           AND NOT EXISTS (SELECT 1 FROM facts AS f
                            WHERE f.tenant = stale.tenant AND f.id = substring(stale.subject FROM '${DORMANT_VETO_FACT_PATTERN}'))
           AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = stale.tenant AND state.state <> 'active')
         LIMIT $1 FOR UPDATE OF stale SKIP LOCKED)
      RETURNING 1`,
  ]
  let deleted = 0
  for (const sql of statements) {
    for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
      if (input.signal?.aborted === true) return deleted
      const removed = await runAcrossAllTenants("memory-dreams-dangling", () =>
        db.transaction(async (tx) => (await tx.query(sql, [RETENTION_BATCH])).rows.length))
      deleted += removed
      if (removed < RETENTION_BATCH) break
    }
  }
  return deleted
}
