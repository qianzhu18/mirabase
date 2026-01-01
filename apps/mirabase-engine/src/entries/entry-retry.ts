import type { Queryable, Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { assertEmbedderReadyForEntry } from "./embedding-gate.js"
import { enqueueJob } from "../ingest/enqueue.js"
import type { JobStage } from "../jobs/types.js"
import { MAIN_CHAIN_STAGES, STAGE_ENTRY_STATUS, type MainChainStage } from "../jobs/main-chain.js"

export type EntryRetryReceipt = {
  readonly entry_id: string
  readonly version_id: string
  readonly job_id: string
  readonly status: "accepted"
}

/** The caller owns the lock order. All writes and the wake-up use the same transaction handle. */
async function queueVersionRetry(
  tx: Transaction,
  job: { readonly tenant: string; readonly entryId: string; readonly versionId: string; readonly stage: MainChainStage },
  retire: "all" | "main_chain",
): Promise<void> {
  await tx.query("UPDATE versions SET status = $1, error = NULL, updated_at = now() WHERE id = $2", [
    STAGE_ENTRY_STATUS[job.stage], job.versionId,
  ])
  // A not_configured job still occupies the unique index of active jobs. It must be retired first or the enqueue would
  // be dropped.
  const stages = retire === "main_chain" ? " AND stage = ANY($2::text[])" : ""
  await tx.query(
    `UPDATE jobs SET status = 'dead', updated_at = now()
      WHERE version_id = $1${stages} AND status IN ('failed', 'not_configured')`,
    retire === "main_chain" ? [job.versionId, [...MAIN_CHAIN_STAGES]] : [job.versionId],
  )
  await enqueueJob(tx, job)
}

export async function retryEntry(engine: Engine, entryId: string): Promise<"queued" | "not_failed"> {
  const entry = await engine.db.query<{ readonly latest_version_id: string | null }>(
    "SELECT latest_version_id FROM entries WHERE id = $1 AND tenant = $2 AND deleted = FALSE",
    [entryId, engine.tenant],
  )
  const versionId = entry.rows[0]?.latest_version_id ?? null
  if (versionId === null) throw new EngineError("not_found", 404, "entry not found")
  const version = await engine.db.query<{ readonly status: string }>(
    "SELECT status FROM versions WHERE id = $1",
    [versionId],
  )
  // Only a failure is worth rerunning. "No retrievable content" is a normal terminal state and takes this not_failed
  // path. This unlocked read only decides whether to proceed; it is repeated under a lock inside the transaction.
  if (version.rows[0]?.status !== "failed") return "not_failed"
  // A rerun reaches the index stage, so without an embedder it fails here with a 503 instead of enqueueing. The check
  // queries the database and stays outside the transaction.
  await assertEmbedderReadyForEntry(engine, entryId)
  // The status reset, the retirement of old jobs and the enqueue must share one transaction. Otherwise a crash leaves a
  // version in 'accepted' without a job: reclaim scans only running jobs, and another retry gets 409 because the status
  // is no longer failed.
  return engine.db.transaction(async (tx) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    // Rechecked under FOR UPDATE: two concurrent retries would otherwise both read failed and each enqueue a parse job.
    const fenced = await tx.query<{ readonly status: string }>(
      "SELECT status FROM versions WHERE id = $1 FOR UPDATE",
      [versionId],
    )
    if (fenced.rows[0]?.status !== "failed") return "not_failed"
    await queueVersionRetry(tx, { tenant: engine.tenant, entryId, versionId, stage: "parse" }, "all")
    return "queued"
  })
}

export type ActiveJob = { readonly id: string; readonly stage: string }

/**
 * Finds a job that is queued or already claimed by a worker, so the caller can reject.
 *
 * `not_configured` does not count as active: it is a terminal state for a missing capability (`blockLeasedJob` set the
 * version to failed in the same transaction) and no worker touches it again. Counting it would make retry and reprocess
 * return 409 forever. It still occupies `jobs_active_stage_uq` (migration 0003), but `retryFailedStage` marks it dead
 * before enqueueing, and reprocess creates a new version whose key (version_id, stage) does not collide.
 */
export async function findActiveJob(
  queryable: Queryable,
  tenant: string,
  entryId: string,
): Promise<ActiveJob | undefined> {
  const result = await queryable.query<ActiveJob>(
    `SELECT id, stage FROM jobs
      WHERE tenant = $1 AND entry_id = $2
        AND stage = ANY($3::text[])
        AND status IN ('queued', 'running')
      ORDER BY created_at ASC, id ASC
      LIMIT 1`,
    [tenant, entryId, [...MAIN_CHAIN_STAGES]],
  )
  return result.rows[0]
}

export async function queuedJobId(
  queryable: Queryable,
  tenant: string,
  versionId: string,
  stage: JobStage,
): Promise<string> {
  const result = await queryable.query<{ readonly id: string }>(
    `SELECT id FROM jobs
      WHERE tenant = $1 AND version_id = $2 AND stage = $3
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [tenant, versionId, stage],
  )
  const id = result.rows[0]?.id
  if (id === undefined) throw new EngineError("internal_error", 500, "re-enqueued job vanished")
  return id
}

type FailedVersion = {
  readonly versionId: string
  readonly stage: MainChainStage
}

/**
 * Finds the stage at which the latest version failed.
 *
 * The failed state lives in `versions.status`; the stage is known only from the most recent job row of that version, as
 * in `failedStage()`. `dead` jobs (retired by reclaim) and `not_configured` jobs (missing capability) both count.
 */
async function findFailedStage(
  queryable: Queryable,
  tenant: string,
  versionId: string,
): Promise<FailedVersion | undefined> {
  // Lock order matches cancellation: this version's jobs first, then the version (`processing/cancel-processing.ts`).
  // The reverse order would deadlock with a concurrent cancel.
  //
  // Only main-chain jobs (parse, index, publish) are locked, with NOWAIT. The caller holds the entry lock, and a
  // side-stage job locks its own row and then waits for the entry lock, so waiting on it would deadlock. Main-chain
  // jobs are terminal once the version is failed; on contention with a concurrent cancel a retryable 409 is returned.
  try {
    await queryable.query(
      `SELECT id FROM jobs
        WHERE tenant = $1 AND version_id = $2 AND stage = ANY($3::text[])
        ORDER BY id FOR UPDATE NOWAIT`,
      [tenant, versionId, [...MAIN_CHAIN_STAGES]],
    )
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "55P03") {
      throw new EngineError("conflict", 409, "Entry's processing is busy; retry shortly", "entry_id", true)
    }
    throw error
  }
  const version = await queryable.query<{ readonly status: string }>(
    "SELECT status FROM versions WHERE id = $1 FOR UPDATE",
    [versionId],
  )
  if (version.rows[0]?.status !== "failed") return undefined
  const job = await queryable.query<{ readonly stage: string }>(
    `SELECT stage FROM jobs
      WHERE tenant = $1 AND version_id = $2
        AND stage = ANY($3::text[])
        AND status IN ('failed', 'dead', 'not_configured')
      ORDER BY updated_at DESC, id DESC
      LIMIT 1`,
    [tenant, versionId, [...MAIN_CHAIN_STAGES]],
  )
  const stage = MAIN_CHAIN_STAGES.find((candidate) => candidate === job.rows[0]?.stage)
  return { versionId, stage: stage ?? "parse" }
}

/**
 * `retry_failed`: requeues the failed stage.
 *
 * The status reset, the retirement of old jobs and the enqueue share one transaction (the route already runs inside
 * it). Otherwise a crash leaves a version without a job that neither reclaim nor another retry can recover.
 */
/** Internal transaction helper; callers must first lock and authorize the live Entry/Space. */
export async function retryFailedStage(
  tx: Transaction,
  tenant: string,
  entryId: string,
  latestVersionId: string,
): Promise<EntryRetryReceipt> {
  const failed = await findFailedStage(tx, tenant, latestVersionId)
  if (failed === undefined) {
    throw new EngineError("conflict", 409, "Entry's latest Version is not failed", "reason")
  }
  await queueVersionRetry(tx, { tenant, entryId, versionId: failed.versionId, stage: failed.stage }, "main_chain")
  return {
    entry_id: entryId,
    version_id: failed.versionId,
    job_id: await queuedJobId(tx, tenant, failed.versionId, failed.stage),
    status: "accepted",
  }
}

