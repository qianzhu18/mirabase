import { randomUUID } from "node:crypto"

import { z } from "zod"

import type { Transaction } from "@mirabase/database"
import type { Db } from "../db/db.js"
import { runAcrossAllTenants } from "@mirabase/database"
import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { guardTenantLifecycleWrite, isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { planPolicy } from "../hosted-seam/plan-policy.js"
import type { JobClass } from "./job-class.js"
import { noteProcessingStepFinished } from "../change-feed/feed.js"
import { assertActiveLease, finishLeaseRun } from "./lease-guard.js"
import { lockActiveJobTenants } from "./tenant-fences.js"
import {
  JobStageSchema,
  type JobLease,
  LeaseTokenSchema,
  type WorkerId,
  WorkerIdSchema,
} from "./types.js"

export const HEARTBEAT_INTERVAL_MS = 15_000
export const LEASE_DURATION_SECONDS = 60
export const MAX_JOB_ATTEMPTS = 3
export const MAX_EDIT_JOB_ATTEMPTS = 2

// Rate-limited failures do not spend attempts (see `transitions.ts`), so they are bounded by `claim_sequence`, which
// increases on every claim. 30 rounds of 65 seconds is about half an hour. Past the limit the job follows the ordinary
// failure path. Outages of the vector index or the object store share this bound (about two hours at their delays).
export const MAX_RATE_LIMITED_CLAIMS = 30

export type HeartbeatResult =
  | { readonly kind: "extended" }
  | { readonly kind: "cancel_requested" }
  | { readonly kind: "lost" }

export type FailureResult =
  | { readonly kind: "retried"; readonly attempts: number }
  | { readonly kind: "failed"; readonly attempts: number }
  | { readonly kind: "lost" }

export type CancellationRequestResult =
  | { readonly kind: "cancelled" }
  | { readonly kind: "requested" }
  | { readonly kind: "already_terminal" }
  | { readonly kind: "not_found" }

export type ReclaimResult = {
  readonly abandoned: number
  readonly requeued: number
  readonly failed: number
  readonly cancelled: number
}

const ClaimedJobSchema = z
  .object({
    id: z.string().min(1),
    tenant: z.string().min(1),
    // May be absent (see `traceId` in `jobs/types.ts`), hence nullable.
    trace_id: z.string().min(1).nullable(),
    request_id: z.string().min(1).nullable(),
    api_key_id: z.string().min(1).nullable(),
    principal_id: z.string().min(1).nullable(),
    route: z.string().min(1).nullable(),
    entry_id: z.string().min(1),
    version_id: z.string().min(1),
    stage: JobStageSchema,
    attempts: z.number().int().min(0),
    claim_sequence: z.number().int().positive(),
    lease_token: LeaseTokenSchema,
    worker_id: WorkerIdSchema,
  })
  .strict()

export function createWorkerId(): WorkerId {
  return WorkerIdSchema.parse(randomUUID())
}

function createLeaseToken(): ReturnType<typeof LeaseTokenSchema.parse> {
  return LeaseTokenSchema.parse(randomUUID())
}

/**
 * Options for claiming the next job.
 *
 * Jobs are ordered by `fair_class` first (migration 0126: 0 is foreground work that makes content searchable or deletes
 * it, 1 is model work after publish), then by `fair_rank`, which is fair per stream (tenant + Space). See migrations
 * 0024 and 0126.
 *
 * `FOR UPDATE SKIP LOCKED` is what makes multiple workers correct, and any change to the ordering must keep it. That
 * rules out `DISTINCT ON (tenant)`, which PostgreSQL does not allow together with it.
 */
export type ClaimOptions = {
  /**
   * Global limit, across tenants, on `distill` jobs running at the same time. Unset means unlimited.
   *
   * This is a hard limit. The count inside the claim statement is only a first filter, because concurrent claims under
   * READ COMMITTED do not see each other. After claiming a distill job, the same transaction takes a global advisory
   * lock and counts the other running distill jobs again; the lock is held until the claim commits, so later claimers
   * see earlier ones. Over the limit, the claim rolls back to its savepoint and takes a non-distill job. At the limit
   * distill is only left unclaimed: other stages continue and no attempts are spent.
   */
  readonly distillConcurrency?: number
  /**
   * Which classes this lane claims, and in what order (`fair_class`, migration 0126). Default: all three, the fast
   * class first. The worker pool assigns classes per lane (`jobs/worker-pool.ts`).
   */
  readonly classes?: readonly JobClass[]
  /**
   * Limit on running jobs per tenant (global, across processes). It applies only while another tenant has a due job of
   * this class queued: tenants at the limit are then excluded. When only tenants at the limit have work, they are
   * claimed as usual so workers do not idle. Unset means unlimited.
   */
  readonly tenantRunningCap?: number
  /**
   * Hard limit on running jobs per free-tier tenant (`PlanPolicy.claimRunningCap`, global across processes), and the
   * switch that pauses new work of the free plan (`plan-pauses.ts`). Unlike `tenantRunningCap` these tenants are
   * excluded even when nobody else is waiting. Unset (other deployment modes, and the open build, whose plan policy has
   * no such rule) means no plan rule and no extra statement.
   */
  readonly freePlanRunningCap?: number
  /**
   * Prepaid tokens are on: a free account that holds purchased tokens is not held by the free-plan rules above
   *. Unset: the rules read no billing table.
   */
  readonly freePlanPaidTier?: boolean
}

/** Job classes, defined in `job-class.ts`. The database assigns the class at enqueue (trigger from migration 0126). */
export type { JobClass } from "./job-class.js"

export const ALL_JOB_CLASSES: readonly JobClass[] = [0, 2, 1]

export async function claimNextJob(
  db: Db,
  workerId: WorkerId,
  options: ClaimOptions = {},
): Promise<JobLease | undefined> {
  // Claiming is cross-tenant by nature: all tenants share one queue (fairness comes from `fair_rank`, migration 0024),
  // and the owner of the job is what the claim finds out. The declaration lives here and not at the call sites: a call
  // site that forgot it would serve one tenant only.
  //
  // Every step after the claim narrows back to `job.tenant` (`processOneJob` in `ingest.ts`).
  return runAcrossAllTenants("job-claim", () => claimNextJobScoped(db, workerId, options))
}

/**
 * Disables bitmap scans, sequential scans and JIT for the claim transaction (transaction-local settings). Every claim
 * statement should read a few rows along an index. The row-level security predicate makes the planner underestimate the
 * queued rows, so it otherwise prefers a bitmap scan plus sort, or a parallel sequential scan of `jobs`, and reads the
 * whole backlog on every claim. Sorting stays enabled: the claim by id sorts one page of candidates. Small tables
 * without a usable index are still scanned sequentially. JIT is off because these are short statements whose estimated
 * cost can exceed `jit_above_cost`, and compiling takes far longer than running them.
 */
export const CLAIM_PLANNER_SETTINGS_SQL =
  "SELECT set_config('enable_bitmapscan', 'off', true), set_config('enable_seqscan', 'off', true), set_config('jit', 'off', true)"

/**
 * Global mutex for the distill limit. It is taken only after a distill job is claimed, so claims of other stages do not
 * queue on it.
 */
const DISTILL_CLAIM_LOCK = ["jobs", "distill-concurrency"] as const

async function claimNextJobScoped(db: Db, workerId: WorkerId, options: ClaimOptions): Promise<JobLease | undefined> {
  return db.transaction(async (tx) => {
    const leaseToken = createLeaseToken()
    const limit = options.distillConcurrency ?? null
    await tx.query(CLAIM_PLANNER_SETTINGS_SQL)
    const { capped, held } = await tenantsAtCaps(tx, options)
    const classes = options.classes ?? ALL_JOB_CLASSES
    let claim: Record<string, unknown> | undefined
    for (const fairClass of classes) {
      if (fairClass === 1 && limit !== null) await tx.query("SAVEPOINT claim_before_distill_check")
      claim = await claimInClass(tx, workerId, leaseToken, { distillLimit: limit, fairClass }, capped, held)
      if (claim !== undefined && claim["stage"] === "distill" && limit !== null) {
        await acquireAdvisoryXactLock(tx, DISTILL_CLAIM_LOCK)
        const running = await tx.query<{ readonly running: number }>(
          `SELECT count(*)::int AS running FROM jobs
            WHERE stage = 'distill' AND status = 'running' AND id <> $1`,
          [claim["id"]],
        )
        if ((running.rows[0]?.running ?? 0) >= limit) {
          // No slot left: undo this claim, including its clearing of `cancel_requested_at` and `error`, and claim
          // another stage.
          await tx.query("ROLLBACK TO SAVEPOINT claim_before_distill_check")
          claim = await claimInClass(tx, workerId, leaseToken, { distillLimit: 0, fairClass }, capped, held)
        }
      }
      if (claim !== undefined) break
    }
    if (claim === undefined) return undefined
    const { fair_class: fairClass, ...claimed } = claim as Record<string, unknown> & { readonly fair_class: number }
    const row = ClaimedJobSchema.parse(claimed)
    await advanceFrontier(tx, fairClass)
    await tx.query(
      `INSERT INTO job_runs (
         id, job_id, attempt, lease_token, worker_id, status, lease_expires_at
       )
       VALUES ($1, $2, $3, $4, $5, 'running', now() + ($6 || ' seconds')::interval)`,
      [row.lease_token, row.id, row.claim_sequence, row.lease_token, row.worker_id, String(LEASE_DURATION_SECONDS)],
    )
    return {
      id: row.id,
      tenant: row.tenant,
      ...(row.trace_id === null ? {} : { traceId: row.trace_id }),
      ...(row.request_id === null ? {} : { requestId: row.request_id }),
      ...(row.api_key_id === null ? {} : { apiKeyId: row.api_key_id }),
      ...(row.principal_id === null ? {} : { principalId: row.principal_id }),
      ...(row.route === null ? {} : { route: row.route }),
      entryId: row.entry_id,
      versionId: row.version_id,
      stage: row.stage,
      attempts: row.attempts,
      claimSequence: row.claim_sequence,
      leaseToken: row.lease_token,
      workerId: row.worker_id,
    }
  })
}

/**
 * Advances the service frontier (migration 0126) to the smallest queued rank of this class when that is larger than the
 * stored value. The enqueue trigger runs in tenant scope and reads only this row; the claim runs cross-tenant and
 * computes the value over the whole queue. The frontier only increases: main-chain jobs that inherit a rank and retries
 * in backoff have smaller ranks and must not pull it back.
 *
 * Only jobs claimable now count. Jobs of tenants paused by the operator (migration 0123), jobs whose `run_after` is in
 * the future and parked jobs (`jobs.parked`, not in this index) are left out. Counting them would hold the frontier at
 * their old rank, and new streams would start there, ahead of the backlog being served.
 *
 * Uses `ORDER BY ... LIMIT 1` along `jobs_fair_claim_ix`, not `min()`: with the anti-join on paused tenants `min()`
 * cannot use the index and scans the whole queue on every claim.
 */
async function advanceFrontier(tx: Transaction, fairClass: number): Promise<void> {
  await tx.query(
    `UPDATE job_fair_frontier AS frontier
        SET fair_rank = queued.min_rank
       FROM (SELECT fair_rank AS min_rank FROM jobs
              WHERE status = 'queued' AND NOT parked AND fair_class = $1 AND run_after <= now()
                AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = jobs.tenant)
              ORDER BY fair_class, fair_rank LIMIT 1) AS queued
      WHERE frontier.fair_class = $1 AND frontier.fair_rank < queued.min_rank`,
    [fairClass],
  )
}

type ClaimQuery = {
  /** 0 means distill is not claimed; null means no limit. The hard check is in the caller (`claimNextJobScoped`). */
  readonly distillLimit: number | null
  readonly fairClass: JobClass
}

/**
 * Claims within one class and applies the per-tenant running limit. Tenants at the limit are found globally first. If
 * another tenant has a due job of this class, that job is claimed first; otherwise the tenants at the limit are claimed
 * as usual so workers do not idle.
 *
 * When few tenants are below the limit (at most `UNCAPPED_PROBE_TENANTS`), each is probed along `jobs_tenant_claim_ix`
 * for its first due jobs and the claim picks by rank among those, so the rows read do not depend on the backlog of a
 * tenant at the limit. With more tenants below the limit, their jobs are dense in the claim index and the scan excludes
 * the tenants at the limit page by page.
 */
async function claimInClass(
  tx: Transaction,
  workerId: WorkerId,
  leaseToken: string,
  query: ClaimQuery,
  capped: readonly string[],
  held: readonly string[] = [],
): Promise<Record<string, unknown> | undefined> {
  // `held` tenants (free plan at its hard limit, or the free plan paused) are never claimed; `capped` tenants only yield
  // to others.
  const excluded = held.length === 0 ? capped : [...new Set([...capped, ...held])]
  if (capped.length > 0) {
    const others = await uncappedCandidates(tx, query, excluded)
    const row = others.kind === "many"
      ? await claimQueuedJob(tx, workerId, leaseToken, query, excluded, EXCLUDED_PAGE_ROWS)
      : others.candidates.length === 0 ? undefined : await claimAmong(tx, workerId, leaseToken, query, others.candidates)
    if (row !== undefined) return row
  }
  return claimQueuedJob(tx, workerId, leaseToken, query, held, CLAIM_PAGE_ROWS)
}

/**
 * Returns the tenants at the per-tenant running limit (`capped`: global, across processes; only yield to other
 * tenants) and the tenants held back by a plan rule (`held`: never claimed). The first uses the partial index
 * `jobs_expired_lease_ix`: there are only as many running rows as worker lanes.
 */
async function tenantsAtCaps(tx: Transaction, options: ClaimOptions): Promise<{ readonly capped: readonly string[]; readonly held: readonly string[] }> {
  const capped = options.tenantRunningCap === undefined ? [] : (await tx.query<{ readonly tenant: string }>(
    "SELECT tenant FROM jobs WHERE status = 'running' GROUP BY tenant HAVING count(*) >= $1",
    [options.tenantRunningCap],
  )).rows.map((row) => row.tenant)
  // The plan rules of the claim are the build's plan policy's (`hosted-seam/plan-policy.ts`). The open build has none:
  // no statement is issued.
  const planRule = options.freePlanRunningCap === undefined ? undefined
    : planPolicy().claimExclusionSql({ prepaidBilling: options.freePlanPaidTier === true })
  const held = planRule === undefined ? [] : (await tx.query<{ readonly tenant: string }>(
    planRule, [options.freePlanRunningCap],
  )).rows.map((row) => row.tenant)
  return { capped, held }
}

const CLAIM_PAGE_ROWS = 128
const EXCLUDED_PAGE_ROWS = 8
const UNCAPPED_PROBE_TENANTS = 16
/**
 * Candidates taken per tenant when probing. Concurrent claimers each lock one row, so too few would leave later
 * claimers nothing to lock.
 */
const UNCAPPED_ROWS_PER_TENANT = 32

type Candidate = { readonly id: string; readonly tenant: string }

/**
 * Discovery statement (see `claimQueuedJob`). $1 attempt limit, $2 distill concurrency limit, $3–$5 cursor of the first
 * branch (rank, enqueue time, id), $6 class, $7 excluded tenants, $8 and $9 whether each branch still fetches, $10 and
 * $11 cursor of the second branch (due time, id), $12 page size. Exported for plan tests.
 */
export const CLAIM_DISCOVERY_SQL = `(SELECT id, tenant, fair_rank::text, created_at::text, NULL::text AS due_at FROM jobs
         WHERE $8::boolean AND status = 'queued' AND NOT parked AND fair_class = $6 AND run_after <= now() AND attempts < $1
           AND (stage <> 'distill' OR $2::int IS NULL
             OR (SELECT count(*) FROM jobs running
                   WHERE running.stage = 'distill' AND running.status = 'running') < $2::int)
           AND ($3::bigint IS NULL OR (fair_rank, created_at, id) > ($3::bigint, $4::timestamptz, $5::text))
           -- Tenants paused by an operator are excluded from the whole statement (migration 0123, jobs/queue-controls.ts): filtered only, ordering unchanged. Done at discovery rather than
           -- by filtering pages later, so a deep backlog of a paused tenant never makes a claim page through it.
           AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = jobs.tenant)
           -- Tenants whose running jobs are at their limit (see claimInClass): excluded from the whole statement when other tenants have due work.
           AND NOT (jobs.tenant = ANY($7::text[]))
         ORDER BY jobs.fair_rank, jobs.created_at, jobs.id LIMIT $12::int)
       UNION ALL
       (SELECT id, tenant, fair_rank::text, created_at::text, run_after::text AS due_at FROM jobs
         WHERE $9::boolean AND status = 'queued' AND parked AND fair_class = $6 AND run_after <= now() AND attempts < $1
           AND (stage <> 'distill' OR $2::int IS NULL
             OR (SELECT count(*) FROM jobs running
                   WHERE running.stage = 'distill' AND running.status = 'running') < $2::int)
           AND ($10::timestamptz IS NULL OR (run_after, id) > ($10::timestamptz, $11::text))
           AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = jobs.tenant)
           AND NOT (jobs.tenant = ANY($7::text[]))
         ORDER BY jobs.run_after, jobs.id LIMIT $12::int)`

/**
 * Per-tenant candidate statement (see `uncappedCandidates`). $1 tenants at the limit, $2 class, $3 attempt limit, $4
 * distill concurrency limit. Exported for plan tests.
 */
export const UNCAPPED_CANDIDATES_SQL = `WITH RECURSIVE tenants(tenant) AS (
       (SELECT tenant FROM jobs WHERE status = 'queued' ORDER BY tenant LIMIT 1)
       UNION ALL
       SELECT (SELECT next.tenant FROM jobs AS next WHERE next.status = 'queued' AND next.tenant > tenants.tenant
                ORDER BY next.tenant LIMIT 1)
         FROM tenants WHERE tenants.tenant IS NOT NULL
     ), uncapped AS MATERIALIZED (
       SELECT tenant FROM tenants
        WHERE tenant IS NOT NULL AND NOT (tenant = ANY($1::text[]))
          AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = tenants.tenant)
        LIMIT ${String(UNCAPPED_PROBE_TENANTS + 1)}
     )
     SELECT found.tenant, found.id FROM (
       (SELECT uncapped.tenant, due.id, due.fair_rank, due.created_at
          FROM uncapped
          LEFT JOIN LATERAL (
            SELECT id, fair_rank, created_at FROM jobs
             WHERE status = 'queued' AND tenant = uncapped.tenant AND fair_class = $2 AND parked = FALSE
               AND run_after <= now() AND attempts < $3
               AND (stage <> 'distill' OR $4::int IS NULL
                 OR (SELECT count(*) FROM jobs running
                       WHERE running.stage = 'distill' AND running.status = 'running') < $4::int)
             ORDER BY fair_rank, created_at, id LIMIT ${String(UNCAPPED_ROWS_PER_TENANT)}
          ) AS due ON TRUE)
       UNION ALL
       -- Parked jobs that are now due: across tenants, one page along the due time (the due range is contiguous in the index), with tenants at their limit and paused tenants filtered out.
       (SELECT parked.tenant, parked.id, parked.fair_rank, parked.created_at FROM jobs AS parked
         WHERE parked.status = 'queued' AND parked.parked AND parked.fair_class = $2 AND parked.run_after <= now()
           AND parked.attempts < $3
           AND (parked.stage <> 'distill' OR $4::int IS NULL
             OR (SELECT count(*) FROM jobs running
                   WHERE running.stage = 'distill' AND running.status = 'running') < $4::int)
           AND NOT (parked.tenant = ANY($1::text[]))
           AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = parked.tenant)
         ORDER BY parked.run_after, parked.id LIMIT ${String(CLAIM_PAGE_ROWS)})
     ) AS found
     ORDER BY found.fair_rank, found.created_at, found.id`

type UncappedCandidates =
  | { readonly kind: "few"; readonly candidates: readonly Candidate[] }
  /**
   * More than `UNCAPPED_PROBE_TENANTS` tenants are below the limit, not paused and have queued jobs: fall back to the
   * excluding scan.
   */
  | { readonly kind: "many" }

/**
 * Returns the first due jobs of each tenant that is below the limit and not paused, in claim order (rank, enqueue time,
 * id). It skip-scans the partial index `jobs_tenant_claim_ix` by tenant, reads each tenant's first rows by rank, and
 * adds one page of due parked jobs (`jobs_parked_due_ix`). Tenants are queried one by one, not with `tenant IN (...)`:
 * the row-level security predicate makes the planner underestimate the queued rows and choose a sequential scan for
 * `IN`.
 */
async function uncappedCandidates(tx: Transaction, query: ClaimQuery, capped: readonly string[]): Promise<UncappedCandidates> {
  const rows = (await tx.query<{ readonly tenant: string; readonly id: string | null }>(
    UNCAPPED_CANDIDATES_SQL,
    [capped, query.fairClass, MAX_JOB_ATTEMPTS, query.distillLimit],
  )).rows
  if (new Set(rows.map((row) => row.tenant)).size > UNCAPPED_PROBE_TENANTS) return { kind: "many" }
  const candidates: Candidate[] = []
  for (const row of rows) {
    if (row.id !== null && candidates.length < CLAIM_PAGE_ROWS) candidates.push({ id: row.id, tenant: row.tenant })
  }
  return { kind: "few", candidates }
}

/**
 * Claims one runnable job of class `fairClass` with `FOR UPDATE SKIP LOCKED`, skipping the tenants in `excluded`.
 *
 * Discovery has two branches in one statement: unparked jobs, one page by rank along `jobs_fair_claim_ix`, and parked
 * jobs that are now due (`jobs.parked`), one page by due time along `jobs_parked_due_ix`. Jobs scheduled far ahead are
 * not in the first index, so a claim does not read and discard them. The claim takes the lockable job with the smallest
 * rank from both pages. When more than one page of parked jobs is due, only the earliest page is considered.
 */
async function claimQueuedJob(
  tx: Transaction,
  workerId: WorkerId,
  leaseToken: string,
  query: ClaimQuery,
  excluded: readonly string[],
  pageRows: number,
): Promise<Record<string, unknown> | undefined> {
  // Discover before locking jobs. Continue in the original fair order past windows whose
  // tenants are deleting or jobs are locked. No page may hide later runnable tenants.
  type Discovered = Candidate & { readonly fair_rank: string; readonly created_at: string; readonly due_at: string | null }
  let ranked: Discovered | undefined
  let parked: Discovered | undefined
  let moreRanked = true
  let moreParked = true
  while (moreRanked || moreParked) {
    const candidates: readonly Discovered[] = (await tx.query<Discovered>(
      CLAIM_DISCOVERY_SQL,
      [
        MAX_JOB_ATTEMPTS, query.distillLimit, ranked?.fair_rank ?? null, ranked?.created_at ?? null, ranked?.id ?? null,
        query.fairClass, excluded, moreRanked, moreParked, parked?.due_at ?? null, parked?.id ?? null, pageRows,
      ],
    )).rows
    const rankedPage = candidates.filter((row) => row.due_at === null)
    const parkedPage = candidates.filter((row) => row.due_at !== null)
    moreRanked = rankedPage.length === pageRows
    moreParked = parkedPage.length === pageRows
    ranked = rankedPage.at(-1) ?? ranked
    parked = parkedPage.at(-1) ?? parked
    if (candidates.length === 0) return undefined
    const claimed = await claimAmong(tx, workerId, leaseToken, query, candidates)
    if (claimed !== undefined) return claimed
  }
  return undefined
}

/**
 * Claims the lockable job with the smallest rank from one page of candidates (`FOR UPDATE SKIP LOCKED`). It first locks
 * the lifecycle row of each candidate's tenant and skips tenants being deleted. If nothing is claimed, it releases the
 * lifecycle rows taken for this page.
 */
async function claimAmong(
  tx: Transaction,
  workerId: WorkerId,
  leaseToken: string,
  query: ClaimQuery,
  candidates: readonly Candidate[],
): Promise<Record<string, unknown> | undefined> {
  await tx.query("SAVEPOINT claim_candidate_window")
  const active = new Set(await lockActiveJobTenants(tx, candidates.map((row) => row.tenant)))
  const ids = candidates.filter((row) => active.has(row.tenant)).map((row) => row.id)
  if (ids.length > 0) {
    const result = await tx.query<Record<string, unknown>>(
      `UPDATE jobs
          SET status = 'running',
              claim_sequence = claim_sequence + 1,
              worker_id = $1,
              lease_token = $2,
              heartbeat_at = now(),
              lease_expires_at = now() + ($3 || ' seconds')::interval,
              cancel_requested_at = NULL,
              error = NULL,
              updated_at = now()
        WHERE id = (
          SELECT id
            FROM jobs
           WHERE status = 'queued'
             AND id = ANY($6::text[])
             AND run_after <= now()
             AND attempts < $4
             -- Global concurrency limit of distill (jobs_distill_running_ix from migration 0068 makes this count scan only
             -- the running rows). The subquery is uncorrelated and computed once per statement; other stages are not affected.
             AND (stage <> 'distill' OR $5::int IS NULL
               OR (SELECT count(*) FROM jobs running
                    WHERE running.stage = 'distill' AND running.status = 'running') < $5::int)
           ORDER BY fair_rank, created_at, id
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id, tenant, trace_id, request_id, api_key_id, principal_id, route, entry_id, version_id, stage, attempts,
                  claim_sequence, lease_token, worker_id, fair_class`,
      [workerId, leaseToken, String(LEASE_DURATION_SECONDS), MAX_JOB_ATTEMPTS, query.distillLimit, ids],
    )
    if (result.rows[0] !== undefined) {
      await tx.query("RELEASE SAVEPOINT claim_candidate_window")
      return result.rows[0]
    }
  }
  // Do not retain lifecycle reservations from a page which could not claim any job.
  await tx.query("ROLLBACK TO SAVEPOINT claim_candidate_window")
  await tx.query("RELEASE SAVEPOINT claim_candidate_window")
  return undefined
}

export async function heartbeatLease(db: Db, lease: JobLease): Promise<HeartbeatResult> {
  try {
    return await db.transaction(async (tx) => {
      // Take the tenant fence before UPDATE locks the job tuple. The row trigger is too late:
      // tenant.delete holds the opposite side of this fence while removing the same job.
      await guardTenantLifecycleWrite(tx, lease.tenant)
      const result = await tx.query<{ readonly id: string }>(
        `UPDATE jobs
            SET heartbeat_at = now(),
                lease_expires_at = now() + ($3 || ' seconds')::interval,
                updated_at = now()
          WHERE id = $1
            AND lease_token = $2
            AND status = 'running'
            AND cancel_requested_at IS NULL
            AND lease_expires_at > clock_timestamp()
          RETURNING id`,
        [lease.id, lease.leaseToken, String(LEASE_DURATION_SECONDS)],
      )
      if (result.rows[0] !== undefined) {
        await tx.query(
          `UPDATE job_runs
              SET heartbeat_at = now(),
                  lease_expires_at = now() + ($2 || ' seconds')::interval
            WHERE lease_token = $1 AND status = 'running'`,
          [lease.leaseToken, String(LEASE_DURATION_SECONDS)],
        )
        return { kind: "extended" }
      }
      const cancelled = await tx.query<{ readonly cancel_requested: boolean }>(
        `SELECT cancel_requested_at IS NOT NULL AS cancel_requested
           FROM jobs
          WHERE id = $1 AND lease_token = $2 AND status = 'running'`,
        [lease.id, lease.leaseToken],
      )
      return cancelled.rows[0]?.cancel_requested === true ? { kind: "cancel_requested" } : { kind: "lost" }
    })
  } catch (error) {
    if (isTenantLifecycleWriteRejected(error)) return { kind: "lost" }
    throw error
  }
}

export async function commitFencedJob<T>(
  db: Db,
  lease: JobLease,
  commit: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await assertActiveLease(tx, lease)
    const value = await commit(tx)
    const completed = await tx.query<{ readonly id: string }>(
      `UPDATE jobs
          SET status = 'done',
              worker_id = NULL,
              lease_token = NULL,
              heartbeat_at = NULL,
              lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1
          AND lease_token = $2
          AND status = 'running'
          AND cancel_requested_at IS NULL
          AND lease_expires_at > clock_timestamp()
        RETURNING id`,
      [lease.id, lease.leaseToken],
    )
    if (completed.rows[0] === undefined) {
      await assertActiveLease(tx, lease)
    }
    await finishLeaseRun(tx, lease, { status: "succeeded" })
    // Processing events (a no-op when disabled): before commit, checks whether this version is now fully `processed`.
    noteProcessingStepFinished(tx, lease)
    return value
  })
}

export {
  blockLeasedJob,
  cancelLeasedJob,
  failLeasedJob,
  reclaimExpiredJobs,
  reconcileNotConfiguredVersions,
  releaseLeasedJob,
  requestJobCancellation,
} from "./transitions.js"
