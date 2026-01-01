import { randomBytes } from "node:crypto"

import type { Db, Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import { z } from "zod"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"

/**
 * All reads and writes of `tree_jobs` (migration 0099): create, claim, lease fencing, cursor advance, terminal states
 * and retention.
 *
 * Time is compared and computed only in SQL: leases, `next_run_at` and retention use the database's `now()` and never a
 * JS Date.
 */
export const TREE_JOB_KINDS = ["move", "delete", "restore", "copy", "merge", "export", "import"] as const
export type TreeJobKind = (typeof TREE_JOB_KINDS)[number]

/** Maximum unfinished jobs per Space. */
export const MAX_ACTIVE_TREE_JOBS = 4
/**
 * Lease length in seconds. The lease is renewed when each chunk commits, so only a single chunk has to finish within
 * it.
 */
export const TREE_JOB_LEASE_SECONDS = 60
/**
 * Lease renewal interval during preparation: a third of the lease, so missing one or two renewals does not let it
 * expire.
 */
export const TREE_JOB_HEARTBEAT_MS = (TREE_JOB_LEASE_SECONDS * 1000) / 3
/**
 * Backoff before a job is claimed again after an error that clears up after a wait, such as `space_busy` or
 * `ingest_backlog`.
 */
export const TREE_JOB_BACKOFF_SECONDS = 30
/** How long a job row is kept after its terminal state. */
export const TREE_JOB_RETENTION_DAYS = 7
/**
 * After this many claims in a row without progress (failures of unknown cause, or an executor that died before
 * recording a failure) the job fails with `internal_error`. `attempts` counts claims since the last progress: it is
 * reset when a chunk commits, and backoff and shutdown requeues do not count (`requeueJob` refunds them).
 */
export const TREE_JOB_MAX_ATTEMPTS = 5

export const MoveRequestSchema = z.object({ op: z.literal("move"), from: z.string(), to: z.string() }).strict()
export const DeleteRequestSchema = z.object({ op: z.literal("delete"), path: z.string() }).strict()
export const RestoreRequestSchema = z.object({ op: z.literal("restore"), delete_batch_id: z.string() }).strict()
export const CopyRequestSchema = z.object({ op: z.literal("copy"), from: z.string(), to: z.string() }).strict()
export const MergeJobRequestSchema = z.object({
  message: z.string(),
  paths: z.array(z.string()).optional(),
  on_conflict: z.enum(["abort", "keep_main", "keep_branch"]),
  proposal: z.boolean(),
}).strict()

/** Export: the snapshot is resolved to an id when the job is created; `path` is the subtree. */
export const ExportRequestSchema = z.object({
  op: z.literal("export"),
  snapshot_id: z.string().optional(),
  path: z.string().optional(),
}).strict()
/**
 * Import: the source version is pinned when the job is created, so a new executor streaming from the start reads the
 * same bytes and member indexes line up.
 */
export const ImportRequestSchema = z.object({
  op: z.literal("import"),
  source_entry_id: z.string(),
  source_version_id: z.string(),
  path: z.string(),
  on_conflict: z.enum(["skip", "overwrite"]),
}).strict()

export type TreeJobRequest =
  | z.infer<typeof MoveRequestSchema>
  | z.infer<typeof DeleteRequestSchema>
  | z.infer<typeof RestoreRequestSchema>
  | z.infer<typeof CopyRequestSchema>
  | z.infer<typeof ExportRequestSchema>
  | z.infer<typeof ImportRequestSchema>
export type MergeJobRequest = z.infer<typeof MergeJobRequestSchema>

const ConflictSchema = z.object({
  path: z.string(),
  base_version_id: z.string().nullable(),
  main_version_id: z.string().nullable(),
  branch_version_id: z.string().nullable(),
}).strict()

/**
 * The public `result`: only counts and ids. Merge conflicts list the first 100 (paths, kept until the row is deleted).
 */
export const TreeJobResultSchema = z.object({
  delete_batch_id: z.string().optional(),
  copies: z.number().int().nonnegative().optional(),
  restored: z.number().int().nonnegative().optional(),
  merged: z.number().int().nonnegative().optional(),
  proposed: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  conflicts: z.array(ConflictSchema).optional(),
  /** Export: the number of files in the archive and their total bytes. */
  files: z.number().int().nonnegative().optional(),
  bytes: z.number().int().nonnegative().optional(),
  /**
   * Import: counts of created, updated and failed files. The first 100 failures carry only the member index and error
   * code, never the path.
   */
  created: z.number().int().nonnegative().optional(),
  updated: z.number().int().nonnegative().optional(),
  failed: z.number().int().nonnegative().optional(),
  failures: z.array(z.object({ index: z.number().int().nonnegative(), code: z.string() }).strict()).optional(),
}).strict()

export type TreeJobResult = z.infer<typeof TreeJobResultSchema>

export const MAX_REPORTED_CONFLICTS = 100
export const MAX_REPORTED_FAILURES = 100

export type TreeJobRow = {
  readonly tenant: string
  readonly id: string
  readonly space_id: string
  readonly kind: TreeJobKind
  readonly status: "queued" | "running" | "succeeded" | "failed"
  readonly principal_id: string
  readonly key_id: string | null
  readonly branch_id: string | null
  readonly request: unknown
  /** The request that created the job came through MCP (see `jobColumns`). */
  readonly via_mcp: boolean
  readonly phase: string | null
  readonly cursor: string | null
  readonly done_count: number
  readonly total_count: number | null
  readonly result: unknown
  readonly attempts: number
  readonly lease_token: string | null
}

/**
 * The row's columns, `request` without the stored `via_mcp` marker: whether
 * the request that created the job came through an MCP tool call or an MCP OAuth connection. It rides in `request`
 * (no migration) and is read back as its own column, so the strict request schemas of the drivers never see it; the
 * runner restores it as the attribution slot's client (`runner.ts`), which `documentReview` reads.
 */
function jobColumns(alias?: string): string {
  const q = (column: string) => alias === undefined ? column : `${alias}.${column}`
  return [
    "tenant", "id", "space_id", "kind", "status", "principal_id", "key_id", "branch_id",
  ].map(q).join(", ")
    + `, ${q("request")} - 'via_mcp' AS request, COALESCE((${q("request")} ->> 'via_mcp') = 'true', FALSE) AS via_mcp, `
    + ["phase", "cursor", "done_count", "total_count", "result", "attempts", "lease_token"].map(q).join(", ")
}

/** A claimed job. `lease_token` is the lease of this claim and is checked when each chunk commits. */
export type LeasedTreeJob = TreeJobRow & { readonly lease_token: string }

export type NewTreeJob = {
  readonly tenantId: string
  readonly spaceId: string
  readonly kind: TreeJobKind
  readonly principalId: string
  readonly keyId: string | undefined
  readonly branchId?: string
  readonly request: TreeJobRequest | MergeJobRequest
  readonly totalCount: number | undefined
  readonly result?: TreeJobResult
  /**
   * Cursor fixed when the job is created, such as the root node id of a delete: each chunk finds the subtree by id, not
   * by path.
   */
  readonly cursor?: string
  readonly requestId?: string
  readonly traceId?: string
  /** The creating request came through an MCP tool call or an MCP OAuth connection (`requestViaMcp`). */
  readonly viaMcp?: boolean
}

export function tooManyJobs(): EngineError {
  return new EngineError("too_many_jobs", 429, `a Space runs at most ${String(MAX_ACTIVE_TREE_JOBS)} exports and ${String(MAX_ACTIVE_TREE_JOBS)} other jobs at a time`, undefined, true)
}

export function mergeInProgress(): EngineError {
  return new EngineError("merge_in_progress", 409, "this branch already has a merge job running", "branch_id")
}

/**
 * Creates a job inside the request transaction, after the Space lock: counting and inserting are serialized per Space,
 * so concurrent requests cannot exceed the limit. Merge jobs are also guarded by a partial unique index.
 */
export async function insertTreeJob(tx: Transaction, job: NewTreeJob): Promise<string> {
  // Exports need only read access and are counted separately from jobs that write the tree (import writes too):
  // read-only members filling the export limit must not block the owner from changing the tree.
  const active = await tx.query<{ readonly count: number }>(
    `SELECT count(*)::int AS count FROM tree_jobs
      WHERE tenant = $1 AND space_id = $2 AND status IN ('queued', 'running')
        AND (kind = 'export') = $3`,
    [job.tenantId, job.spaceId, job.kind === "export"],
  )
  if ((active.rows[0]?.count ?? 0) >= MAX_ACTIVE_TREE_JOBS) throw tooManyJobs()
  if (job.branchId !== undefined) await assertNoMergeInProgress(tx, job.tenantId, job.branchId)
  const id = newId("tjb")
  await tx.query(
    `INSERT INTO tree_jobs (tenant, id, space_id, kind, principal_id, key_id, branch_id, request, total_count, result, request_id, trace_id, cursor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12, $13)`,
    [
      job.tenantId, id, job.spaceId, job.kind, job.principalId, job.keyId ?? null, job.branchId ?? null,
      JSON.stringify(job.viaMcp === true ? { ...job.request, via_mcp: true } : job.request), job.totalCount ?? null, job.result === undefined ? null : JSON.stringify(job.result),
      job.requestId ?? null, job.traceId ?? null, job.cursor ?? null,
    ],
  )
  return id
}

/**
 * Allows one merge per branch at a time: an async merge runs in chunks, and another merge (sync or async) started
 * meanwhile would interleave with it.
 */
export async function assertNoMergeInProgress(db: Queryable, tenantId: string, branchId: string): Promise<void> {
  const rows = await db.query(
    `SELECT 1 FROM tree_jobs WHERE tenant = $1 AND branch_id = $2 AND kind = 'merge' AND status IN ('queued', 'running') LIMIT 1`,
    [tenantId, branchId],
  )
  if (rows.rows.length > 0) throw mergeInProgress()
}

function newLeaseToken(): string {
  return randomBytes(16).toString("hex")
}

/**
 * Claims a runnable job: a queued job that is due, or one whose lease expired (the executor died). Runs across tenants
 * (`runAcrossAllTenants`) because the owner is unknown before the claim, as with queue claims. `SKIP LOCKED`: when two
 * executors race for a row only one gets it. Tenants being deleted are skipped: their rows are behind the lifecycle
 * write fence, and touching them would roll back the whole round.
 *
 * Fair across tenants: first the tenant with the fewest running jobs, then the tenant served least recently
 * (never-served first), then by due time. However many jobs one tenant queues, other tenants do not wait longer. The
 * two subqueries run once per due row on the tenant primary key prefix; finished jobs are swept, so the table stays
 * small.
 */
export async function claimTreeJob(db: Db): Promise<LeasedTreeJob | undefined> {
  const token = newLeaseToken()
  // Claims are serialized under a queue-level transaction lock. The ordering reads how many lanes each tenant holds
  // from a statement snapshot, so concurrent claims cannot see each other and would all pick the same tenant;
  // serialized, each claim sees the previous one. The lock covers only this statement and the job itself runs outside
  // it.
  const claimed = await runAcrossAllTenants("tree-jobs-claim", () => db.transaction(async (tx) => {
    await acquireAdvisoryXactLock(tx, ["queue-claim", "tree_jobs"])
    return tx.query<TreeJobRow>(
      `WITH next AS (
         SELECT job.tenant, job.id FROM tree_jobs AS job
          WHERE job.status IN ('queued', 'running') AND job.next_run_at <= now()
            AND NOT EXISTS (
              SELECT 1 FROM tenant_lifecycle_state AS state
               WHERE state.tenant = job.tenant AND state.state <> 'active')
          ORDER BY
            (SELECT count(*) FROM tree_jobs AS busy
              WHERE busy.tenant = job.tenant AND busy.id <> job.id
                AND busy.status = 'running' AND busy.lease_expires_at > now()),
            (SELECT max(served.updated_at) FROM tree_jobs AS served
              WHERE served.tenant = job.tenant AND served.id <> job.id AND served.status <> 'queued') NULLS FIRST,
            job.next_run_at, job.id
          LIMIT 1
          FOR UPDATE OF job SKIP LOCKED
       )
       UPDATE tree_jobs AS job
          SET status = 'running', lease_token = $1, attempts = job.attempts + 1,
              lease_expires_at = now() + make_interval(secs => $2), next_run_at = now() + make_interval(secs => $2),
              updated_at = now()
         FROM next
        WHERE job.tenant = next.tenant AND job.id = next.id
       RETURNING ${jobColumns("job")}`,
      [token, TREE_JOB_LEASE_SECONDS],
    )
  }))
  const row = claimed.rows[0]
  return row === undefined ? undefined : { ...row, lease_token: token }
}

/**
 * The lease is no longer held: another executor took over or the job was deleted. The chunk rolls back and the executor
 * lets go.
 */
export class TreeJobLeaseLost extends Error {
  override readonly name = "TreeJobLeaseLost"
}

/**
 * Locks the job row and checks the lease inside a chunk transaction, after the Space lock (Space, then job row).
 * Claiming takes no Space lock, so that is the only direction. An expired lease that nobody else claimed still counts
 * as held: fencing compares the token.
 */
export async function lockLeasedJob(tx: Transaction, job: LeasedTreeJob): Promise<TreeJobRow> {
  const rows = await tx.query<TreeJobRow>(
    `SELECT ${jobColumns()} FROM tree_jobs WHERE tenant = $1 AND id = $2 FOR UPDATE`,
    [job.tenant, job.id],
  )
  const row = rows.rows[0]
  if (row?.status !== "running" || row.lease_token !== job.lease_token) throw new TreeJobLeaseLost()
  return row
}

export type JobProgress = {
  readonly phase: string | null
  readonly cursor: string | null
  readonly done: number
  readonly total?: number
  readonly result?: TreeJobResult
}

/**
 * Advances the cursor and renews the lease in the same transaction as the chunk's writes. Progress resets the
 * consecutive-failure count.
 */
export async function advanceJob(tx: Transaction, job: LeasedTreeJob, progress: JobProgress): Promise<void> {
  await tx.query(
    `UPDATE tree_jobs
        SET phase = $3, cursor = $4, done_count = $5, total_count = COALESCE($6, total_count),
            result = COALESCE($7::jsonb, result), attempts = 0,
            lease_expires_at = now() + make_interval(secs => $8), next_run_at = now() + make_interval(secs => $8),
            updated_at = now()
      WHERE tenant = $1 AND id = $2 AND lease_token = $9`,
    [
      job.tenant, job.id, progress.phase, progress.cursor, progress.done, progress.total ?? null,
      progress.result === undefined ? null : JSON.stringify(progress.result), TREE_JOB_LEASE_SECONDS, job.lease_token,
    ],
  )
}

export type JobOutcome =
  | { readonly status: "succeeded"; readonly result?: TreeJobResult; readonly done?: number }
  | { readonly status: "failed"; readonly code: string; readonly field?: string; readonly result?: TreeJobResult; readonly done?: number }

/**
 * Writes the terminal state: sets `request` to NULL (it holds paths and is useless once the job ends) and releases the
 * lease. Writes only while the lease is still held and returns whether it did. A succeeded state is written in the
 * transaction of the last chunk (pass the transaction handle); a failed state is written separately after that chunk
 * rolls back.
 */
export async function finishJob(db: Queryable, job: LeasedTreeJob, outcome: JobOutcome): Promise<boolean> {
  const failed = outcome.status === "failed"
  const rows = await db.query(
    `UPDATE tree_jobs
        SET status = $3, request = NULL,
            -- A failed export keeps its checkpoint: it holds the multipart uploads not yet completed, which the retention sweep aborts.
            cursor = CASE WHEN $3 = 'failed' AND kind = 'export' THEN cursor END,
            lease_token = NULL, lease_expires_at = NULL,
            result = COALESCE($4::jsonb, result), error_code = $5, error_field = $6, done_count = COALESCE($8, done_count),
            finished_at = now(), updated_at = now()
      WHERE tenant = $1 AND id = $2 AND lease_token = $7 AND status = 'running'
      RETURNING id`,
    [
      job.tenant, job.id, outcome.status, outcome.result === undefined ? null : JSON.stringify(outcome.result),
      failed ? outcome.code.slice(0, 64) : null, failed ? outcome.field?.slice(0, 256) ?? null : null, job.lease_token,
      outcome.done ?? null,
    ],
  )
  return rows.rows.length > 0
}

/**
 * Puts the job back on the queue to be claimed after `delaySeconds`. The cursor is unchanged. `refund`: this claim does
 * not count as a failure (backoff, shutdown), so the attempt added at claim time is given back; otherwise, after a few
 * backoffs in a busy Space, one stray connection error would fail the job.
 */
export async function requeueJob(
  db: Queryable,
  job: LeasedTreeJob,
  input: { readonly delaySeconds?: number; readonly refund: boolean },
): Promise<void> {
  await db.query(
    `UPDATE tree_jobs
        SET status = 'queued', lease_token = NULL, lease_expires_at = NULL,
            attempts = CASE WHEN $5 THEN GREATEST(attempts - 1, 0) ELSE attempts END,
            next_run_at = now() + make_interval(secs => $3), updated_at = now()
      WHERE tenant = $1 AND id = $2 AND lease_token = $4 AND status = 'running'`,
    [job.tenant, job.id, input.delaySeconds ?? TREE_JOB_BACKOFF_SECONDS, job.lease_token, input.refund],
  )
}

/**
 * Renews the lease; called while preparing bytes or cancelling cleanup jobs outside a transaction. Claiming looks only
 * at `next_run_at`, so when preparation outlasts the lease another executor would take over the same chunk; renewal
 * pushes that time back. Throws `TreeJobLeaseLost` when the lease is no longer held, and the caller must stop.
 */
export async function renewLease(db: Queryable, job: LeasedTreeJob): Promise<void> {
  const rows = await db.query(
    `UPDATE tree_jobs
        SET lease_expires_at = now() + make_interval(secs => $3), next_run_at = now() + make_interval(secs => $3), updated_at = now()
      WHERE tenant = $1 AND id = $2 AND lease_token = $4 AND status = 'running'
      RETURNING id`,
    [job.tenant, job.id, TREE_JOB_LEASE_SECONDS, job.lease_token],
  )
  if (rows.rows.length === 0) throw new TreeJobLeaseLost()
}

/**
 * Renews the lease periodically during preparation outside a transaction. If the lease is lost by the end it throws
 * `TreeJobLeaseLost` and the prepared result is not used: the executor that took over redoes the chunk, and `discard`
 * cleans up what was prepared. A failed renewal does not interrupt preparation; it is reported at the end.
 */
export async function withLeaseHeartbeat<T>(
  db: Queryable,
  job: LeasedTreeJob,
  work: () => Promise<T>,
  discard?: (result: T) => Promise<void>,
): Promise<T> {
  await renewLease(db, job)
  let lost = false
  let pending: Promise<void> = Promise.resolve()
  const timer = setInterval(() => {
    pending = pending.then(() => renewLease(db, job)).catch((error: unknown) => {
      if (error instanceof TreeJobLeaseLost) lost = true
    })
  }, TREE_JOB_HEARTBEAT_MS)
  let result: T
  try {
    result = await work()
  } finally {
    clearInterval(timer)
    await pending
  }
  if (lost) {
    await discard?.(result)
    throw new TreeJobLeaseLost()
  }
  return result
}


/**
 * Confirms before compensating that no other executor took over: a lease still held is renewed (so nobody else can
 * claim), and a deleted job row also counts (nobody will run the chunk again). Returns false when another executor took
 * over: it is cancelling the same cleanup jobs and restoring the same entries, and requeueing the cleanup jobs now
 * would let them delete derived data of restored entries after it commits (see the comment on `restoreOne`).
 */
export async function mayCompensate(db: Queryable, job: LeasedTreeJob): Promise<boolean> {
  try {
    await renewLease(db, job)
    return true
  } catch (error) {
    if (!(error instanceof TreeJobLeaseLost)) throw error
  }
  const rows = await db.query("SELECT 1 FROM tree_jobs WHERE tenant = $1 AND id = $2", [job.tenant, job.id])
  return rows.rows.length === 0
}

/**
 * Returns whether consecutive failures reached the limit. Checked at claim time, so an executor that died before
 * failure handling counts too.
 */
export function attemptsExhausted(job: Pick<TreeJobRow, "attempts">): boolean {
  return job.attempts > TREE_JOB_MAX_ATTEMPTS
}

/**
 * A step of purge: `result.conflicts` of a failed merge contains paths; entries that reference a version (mainline or
 * base) of the purged entry are removed. Paths are user text, and a purge must not leave them in the job record for the
 * 7-day retention. Runs in the same transaction as `erasePathsOfEntry`, also after the Space lock (Space, then job
 * row).
 */
export async function eraseMergeConflictsOfEntry(tx: Transaction, tenantId: string, entryId: string): Promise<void> {
  await tx.query(
    `WITH purged AS (SELECT id FROM versions WHERE entry_id = $2)
     UPDATE tree_jobs AS job
        SET result = jsonb_set(job.result, '{conflicts}', COALESCE((
              SELECT jsonb_agg(conflict ORDER BY ordinal)
                FROM jsonb_array_elements(job.result -> 'conflicts') WITH ORDINALITY AS item(conflict, ordinal)
               WHERE NOT (conflict ->> 'main_version_id' IN (SELECT id FROM purged)
                       OR conflict ->> 'base_version_id' IN (SELECT id FROM purged))), '[]'::jsonb)),
            updated_at = now()
      WHERE job.tenant = $1 AND job.kind = 'merge' AND jsonb_typeof(job.result -> 'conflicts') = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(job.result -> 'conflicts') AS item(conflict)
           WHERE conflict ->> 'main_version_id' IN (SELECT id FROM purged)
              OR conflict ->> 'base_version_id' IN (SELECT id FROM purged))`,
    [tenantId, entryId],
  )
}

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes job rows 7 days after their terminal state. An export waits until its artifact object is deleted. Tenants
 * being deleted are skipped; tenant deletion collects theirs. One batch per transaction; `SKIP LOCKED` lets replicas
 * each delete their own batch.
 */
export async function sweepFinishedTreeJobs(db: Db, input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {}): Promise<number> {
  const days = input.retentionDays ?? TREE_JOB_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("tree-jobs-retention", () =>
      db.transaction(async (tx) => {
        const result = await tx.query(
          `WITH expired AS (
             SELECT job.tenant, job.id FROM tree_jobs AS job
              WHERE job.finished_at < now() - make_interval(days => $1)
                -- sweepExportArtifacts deletes the objects and pending multipart uploads of the export and clears the columns before the row goes.
                AND job.artifact_object_ref IS NULL AND (job.kind <> 'export' OR job.cursor IS NULL)
                AND NOT EXISTS (
                  SELECT 1 FROM tenant_lifecycle_state AS state
                   WHERE state.tenant = job.tenant AND state.state <> 'active')
              ORDER BY job.finished_at
              LIMIT $2
              FOR UPDATE OF job SKIP LOCKED
           )
           DELETE FROM tree_jobs AS job USING expired
            WHERE job.tenant = expired.tenant AND job.id = expired.id
           RETURNING job.id`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}
