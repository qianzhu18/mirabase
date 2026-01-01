import { randomBytes } from "node:crypto"

import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import { z } from "zod"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { developerAccountBlockedSql } from "../developer-api/account-state.js"
import { newId } from "../ids.js"

/**
 * Writes to `knowledge_runs` (migration 0144): create, claim, lease fencing, checkpoint, terminal state, requeue,
 * retention. The shared run framework of the knowledge layer's background steps (§8.1 of the design), modeled on
 * `dreaming/runs-store.ts` without importing it: a claim is a short cross-tenant transaction with `FOR UPDATE SKIP
 * LOCKED`, `next_run_at` is both the queue time and the lease expiry, every landing checks the token and renews the
 * lease, and the checkpoint (`cursor`, the last label lane landed) commits in the same transaction as that lane's
 * writes. Model calls happen with no transaction open; the lease is renewed meanwhile and a lost lease drops the work.
 *
 * Time is compared and computed only in SQL.
 */

export const KNOWLEDGE_RUN_ID_PREFIX = "kr_"
export const KNOWLEDGE_LEASE_SECONDS = 60
/** Backoff before a run that could not take its locks within 2 seconds is claimed again; not a failure. */
export const KNOWLEDGE_BACKOFF_SECONDS = 30
/** Consecutive claims without progress before the run fails with `internal_error`. */
export const KNOWLEDGE_MAX_ATTEMPTS = 5
/** Days a run is kept after its terminal state; snapshots go with it, or earlier once the undo window passed. */
export const KNOWLEDGE_RUN_RETENTION_DAYS = 90
/** Undo window of a topics run: 7 days after it finished, and only the Space's latest run. */
export const KNOWLEDGE_UNDO_WINDOW_DAYS = 7

export type KnowledgeRunKind = "topics"
export type KnowledgeRunStatus = "queued" | "running" | "succeeded" | "failed"

export function isKnowledgeRunId(id: string): boolean {
  return id.startsWith(KNOWLEDGE_RUN_ID_PREFIX)
}

const Count = z.number().int().nonnegative()

export const NAMING_SKIP_REASONS = [
  "model_not_configured", "distill_disabled", "distill_paused", "rate_limited", "token_budget", "run_limit", "space_off",
] as const
export type NamingSkipReason = (typeof NAMING_SKIP_REASONS)[number]

/** Whole-Space numbers stored on the run; no user text. Never shown to a caller as is (they may include unreadable sources). */
export const KnowledgeRunCountsSchema = z.object({
  lanes: Count.optional(),
  lanes_done: Count.optional(),
  units: Count.optional(),
  /** Input facts read (since 0146; entries before). */
  entries: Count.optional(),
  /** Statements embedded into the vector cache this run, and whether an embedding request failed. */
  embedded: Count.optional(),
  embed_failed: Count.optional(),
  /** The newest distillation of the Space this run saw, in ms since the epoch rounded up (`scheduler.ts`). */
  distill_mark_ms: Count.optional(),
  pending_units: Count.optional(),
  topics: Count.optional(),
  created: Count.optional(),
  updated: Count.optional(),
  retired: Count.optional(),
  unassigned: Count.optional(),
  full: Count.optional(),
  incremental: Count.optional(),
  named: Count.optional(),
  naming_kept: Count.optional(),
  naming_failed: Count.optional(),
  naming_discarded: Count.optional(),
  naming_remaining: Count.optional(),
  naming_skipped: z.enum(NAMING_SKIP_REASONS).optional(),
  tokens: Count.optional(),
  stale_skipped: Count.optional(),
}).strict()
export type KnowledgeRunCounts = z.infer<typeof KnowledgeRunCountsSchema>

export type KnowledgeRunRow = {
  readonly tenant: string
  readonly id: string
  readonly space_id: string
  readonly kind: KnowledgeRunKind
  readonly trigger: "manual" | "schedule"
  readonly status: KnowledgeRunStatus
  readonly phase: string | null
  readonly cursor: string | null
  readonly counts: unknown
  readonly attempts: number
  readonly lease_token: string | null
  readonly principal_id: string | null
  readonly key_id: string | null
  readonly change_seq: string | null
}

const RUN_COLUMNS = "tenant, id, space_id, kind, trigger, status, phase, cursor, counts, attempts, lease_token, principal_id, key_id, change_seq"

export type LeasedKnowledgeRun = KnowledgeRunRow & { readonly lease_token: string }

export function countsOf(row: Pick<KnowledgeRunRow, "counts">): KnowledgeRunCounts {
  const parsed = KnowledgeRunCountsSchema.safeParse(row.counts)
  return parsed.success ? parsed.data : {}
}

/**
 * Inserts a manual run in the caller's transaction (after the Space lock). Undefined when the Space already has a
 * queued or running run of this kind; the caller answers 409.
 */
export async function insertManualKnowledgeRun(tx: Transaction, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly kind: KnowledgeRunKind
  readonly principalId: string
  readonly keyId?: string | undefined
  readonly requestId?: string | undefined
  readonly traceId?: string | undefined
}): Promise<string | undefined> {
  const rows = await tx.query<{ readonly id: string }>(
    `INSERT INTO knowledge_runs (tenant, id, space_id, kind, trigger, principal_id, key_id, request_id, trace_id)
     VALUES ($1, $2, $3, $4, 'manual', $5, $6, $7, $8)
     ON CONFLICT (tenant, space_id, kind) WHERE status IN ('queued', 'running') DO NOTHING
     RETURNING id`,
    [input.tenantId, newId("kr"), input.spaceId, input.kind, input.principalId, input.keyId ?? null, input.requestId ?? null, input.traceId ?? null],
  )
  return rows.rows[0]?.id
}

function newLeaseToken(): string {
  return randomBytes(16).toString("hex")
}

/**
 * Claims a runnable run: queued and due, or with an expired lease. Cross-tenant; tenants being deleted and blocked
 * accounts are skipped. Fair across tenants (fewest running first, then longest unserved), as dreaming.
 */
export async function claimKnowledgeRun(db: Db): Promise<LeasedKnowledgeRun | undefined> {
  const token = newLeaseToken()
  const claimed = await runAcrossAllTenants("knowledge-runs-claim", () => db.transaction(async (tx) => {
    await acquireAdvisoryXactLock(tx, ["queue-claim", "knowledge_runs"])
    return tx.query<KnowledgeRunRow>(
      `WITH next AS (
         SELECT run.tenant, run.id FROM knowledge_runs AS run
          WHERE run.status IN ('queued', 'running') AND run.next_run_at <= now()
            AND NOT EXISTS (
              SELECT 1 FROM tenant_lifecycle_state AS state
               WHERE state.tenant = run.tenant AND state.state <> 'active')
            AND NOT ${developerAccountBlockedSql("run.tenant")}
          ORDER BY
            (SELECT count(*) FROM knowledge_runs AS busy
              WHERE busy.tenant = run.tenant AND busy.id <> run.id
                AND busy.status = 'running' AND busy.lease_expires_at > now()),
            (SELECT max(served.started_at) FROM knowledge_runs AS served
              WHERE served.tenant = run.tenant AND served.id <> run.id) NULLS FIRST,
            run.next_run_at, run.id
          LIMIT 1
          FOR UPDATE OF run SKIP LOCKED
       )
       UPDATE knowledge_runs AS run
          SET status = 'running', lease_token = $1, attempts = run.attempts + 1,
              started_at = COALESCE(run.started_at, now()),
              lease_expires_at = now() + make_interval(secs => $2), next_run_at = now() + make_interval(secs => $2)
         FROM next
        WHERE run.tenant = next.tenant AND run.id = next.id
       RETURNING ${RUN_COLUMNS.split(",").map((column) => `run.${column.trim()}`).join(", ")}`,
      [token, KNOWLEDGE_LEASE_SECONDS],
    )
  }))
  const row = claimed.rows[0]
  return row === undefined ? undefined : { ...row, lease_token: token }
}

/** The lease is no longer held (taken over, or the run was deleted with its Space): the runner lets go. */
export class KnowledgeLeaseLost extends Error {
  override readonly name = "KnowledgeLeaseLost"
}

/** Locks the run row and checks the lease in a landing transaction. */
export async function lockLeasedKnowledgeRun(tx: Transaction, run: LeasedKnowledgeRun): Promise<KnowledgeRunRow> {
  const rows = await tx.query<KnowledgeRunRow>(
    `SELECT ${RUN_COLUMNS} FROM knowledge_runs WHERE tenant = $1 AND id = $2 FOR UPDATE`,
    [run.tenant, run.id],
  )
  const row = rows.rows[0]
  if (row?.status !== "running" || row.lease_token !== run.lease_token) throw new KnowledgeLeaseLost()
  return row
}

/** Renews the lease with one statement on the run row. False when it is no longer held. */
export async function renewKnowledgeLease(db: Queryable, run: LeasedKnowledgeRun): Promise<boolean> {
  const rows = await db.query(
    `UPDATE knowledge_runs
        SET lease_expires_at = now() + make_interval(secs => $3), next_run_at = now() + make_interval(secs => $3)
      WHERE tenant = $1 AND id = $2 AND lease_token = $4 AND status = 'running'
      RETURNING id`,
    [run.tenant, run.id, KNOWLEDGE_LEASE_SECONDS, run.lease_token],
  )
  return rows.rows.length > 0
}

/**
 * Records progress in the landing transaction: phase, checkpoint, counts, the change-feed position read at the start,
 * the sources still waiting for an embedding. Progress resets the failure count and renews the lease.
 */
export async function advanceKnowledgeRun(tx: Transaction, run: LeasedKnowledgeRun, progress: {
  readonly phase: string
  readonly cursor: string | null
  readonly counts: KnowledgeRunCounts
  readonly changeSeq?: string | null
  readonly pendingUnits?: number
}): Promise<void> {
  await tx.query(
    `UPDATE knowledge_runs AS run
        SET phase = $3, cursor = $4, counts = $5::jsonb, attempts = 0,
            change_seq = COALESCE(run.change_seq, $6::bigint), pending_units = COALESCE($7, run.pending_units),
            lease_expires_at = now() + make_interval(secs => $8), next_run_at = now() + make_interval(secs => $8)
      WHERE run.tenant = $1 AND run.id = $2 AND run.lease_token = $9`,
    [
      run.tenant, run.id, progress.phase, progress.cursor, JSON.stringify(progress.counts), progress.changeSeq ?? null,
      progress.pendingUnits ?? null, KNOWLEDGE_LEASE_SECONDS, run.lease_token,
    ],
  )
}

export type KnowledgeOutcome =
  | { readonly status: "succeeded"; readonly counts: KnowledgeRunCounts; readonly changeSeq?: string | null; readonly pendingUnits?: number }
  | { readonly status: "failed"; readonly code: string; readonly field?: string | undefined }

/**
 * Writes the terminal state and releases the lease, only while the lease is held. Success is written in the same
 * transaction as the last landing; failure separately, keeping the counts of committed landings.
 */
export async function finishKnowledgeRun(db: Queryable, run: LeasedKnowledgeRun, outcome: KnowledgeOutcome): Promise<boolean> {
  const succeeded = outcome.status === "succeeded"
  const rows = await db.query(
    `UPDATE knowledge_runs AS run
        SET status = $3, phase = NULL, cursor = NULL, lease_token = NULL, lease_expires_at = NULL,
            counts = COALESCE($4::jsonb, run.counts),
            change_seq = COALESCE(run.change_seq, $5::bigint), pending_units = COALESCE($6, run.pending_units),
            error_code = $7, error_field = $8, finished_at = now(),
            attempts = CASE WHEN $3 = 'succeeded' THEN 0 ELSE run.attempts END
      WHERE run.tenant = $1 AND run.id = $2 AND run.lease_token = $9 AND run.status = 'running'
      RETURNING run.id`,
    [
      run.tenant, run.id, outcome.status, succeeded ? JSON.stringify(outcome.counts) : null,
      succeeded ? outcome.changeSeq ?? null : null, succeeded ? outcome.pendingUnits ?? null : null,
      succeeded ? null : outcome.code.slice(0, 64), succeeded ? null : outcome.field?.slice(0, 256) ?? null, run.lease_token,
    ],
  )
  return rows.rows.length > 0
}

/** Returns the run to the queue, checkpoint untouched. `refund`: this claim does not count as a failure. */
export async function requeueKnowledgeRun(db: Queryable, run: LeasedKnowledgeRun, input: { readonly delaySeconds?: number; readonly refund: boolean }): Promise<void> {
  await db.query(
    `UPDATE knowledge_runs
        SET status = 'queued', lease_token = NULL, lease_expires_at = NULL,
            attempts = CASE WHEN $5 THEN GREATEST(attempts - 1, 0) ELSE attempts END,
            next_run_at = now() + make_interval(secs => $3)
      WHERE tenant = $1 AND id = $2 AND lease_token = $4 AND status = 'running'`,
    [run.tenant, run.id, input.delaySeconds ?? KNOWLEDGE_BACKOFF_SECONDS, run.lease_token, input.refund],
  )
}

export function knowledgeAttemptsExhausted(run: Pick<KnowledgeRunRow, "attempts">): boolean {
  return run.attempts > KNOWLEDGE_MAX_ATTEMPTS
}

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Retention: deletes runs 90 days after their terminal state (snapshots cascade), and deletes the snapshots of runs
 * whose undo window has passed (they hold generated text). Tenants being deleted are skipped. One transaction per batch.
 */
export async function sweepKnowledgeRuns(db: Db, input: { readonly signal?: AbortSignal } = {}): Promise<number> {
  const statements = [
    `WITH expired AS (
       SELECT run.tenant, run.id FROM knowledge_runs AS run
        WHERE run.finished_at < now() - make_interval(days => ${String(KNOWLEDGE_RUN_RETENTION_DAYS)})
          AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = run.tenant AND state.state <> 'active')
        ORDER BY run.finished_at
        LIMIT $1
        FOR UPDATE OF run SKIP LOCKED
     )
     DELETE FROM knowledge_runs AS run USING expired WHERE run.tenant = expired.tenant AND run.id = expired.id
     RETURNING 1`,
    `DELETE FROM knowledge_topic_snapshots AS snap
      WHERE (snap.tenant, snap.run_id, snap.topic_id) IN (
        SELECT stale.tenant, stale.run_id, stale.topic_id FROM knowledge_topic_snapshots AS stale
          JOIN knowledge_runs AS run ON run.tenant = stale.tenant AND run.id = stale.run_id
         WHERE run.finished_at < now() - make_interval(days => ${String(KNOWLEDGE_UNDO_WINDOW_DAYS)})
           AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = stale.tenant AND state.state <> 'active')
         LIMIT $1 FOR UPDATE OF stale SKIP LOCKED)
     RETURNING 1`,
  ]
  let deleted = 0
  for (const sql of statements) {
    for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
      if (input.signal?.aborted === true) return deleted
      const removed = await runAcrossAllTenants("knowledge-runs-retention", () =>
        db.transaction(async (tx) => (await tx.query(sql, [RETENTION_BATCH])).rows.length))
      deleted += removed
      if (removed < RETENTION_BATCH) break
    }
  }
  return deleted
}
