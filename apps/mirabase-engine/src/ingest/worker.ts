import { runInTenantScope } from "@mirabase/database"
import { embedderDimensions } from "../adapters/embedding.js"
import type { Engine } from "../engine.js"
import {
  blockLeasedJob,
  cancelLeasedJob,
  type ClaimOptions,
  claimNextJob,
  createWorkerId,
  failLeasedJob,
  HEARTBEAT_INTERVAL_MS,
} from "../jobs/fencing.js"
import { startLeaseHeartbeat } from "../jobs/heartbeat.js"
import { registerInFlight } from "../jobs/in-flight.js"
import { runWithJobSignal } from "../jobs/job-signal.js"
import { providerErrorKindOf, queueStats, type JobOutcome } from "../jobs/queue-stats.js"
import {
  JobCancellationError,
  JobLeaseLostError,
  JobNotConfiguredError,
  type WorkerId,
} from "../jobs/types.js"
import { newSpanId, newTraceId, runWithContext } from "../observability/context.js"
import { runWithRequestAttribution } from "../observability/provider-calls.js"
import { log } from "../observability/logger.js"
import { jobCompleted, jobDuration } from "../observability/metric-defs.js"
import type { ProcessingRunId } from "../processing-contracts.js"
import { hashParts } from "../processing/lineage-hash.js"
import { beginStageRun } from "../processing/lineage-stage.js"
import { failRun } from "../processing/lineage.js"
import type { ProcessorIdentity } from "../processing/lineage-types.js"
import { applyProjectionJob } from "../search-projection/worker.js"
import type { JobRow } from "./job-row.js"
import { runClassify } from "./stage-classify.js"
import { runCue } from "./stage-cue.js"
import { runCleanup, runPurge } from "./stage-deletion.js"
import { distillConcurrency, runDistill } from "./stage-distill.js"
import { runIndex } from "./stage-index.js"
import { runParse } from "./stage-parse.js"
import { runPublish } from "./stage-publish.js"
import { runRelate } from "./stage-relate.js"
import { runSnapshot } from "./stage-snapshot.js"
import { runSummarize } from "./stage-summarize.js"

// Claims one job, dispatches by stage, and finishes it (terminal write, cancel, lease loss, metrics and logs). The
// worker loop, pooling and lease reclaim live in ../jobs/worker-pool.ts. The dependency runs one way, from worker-pool
// to this file; do not import it back here.

/**
 * Claim preference a worker pool gives each worker (`jobs/worker-pool.ts`): which job classes come first and the
 * per-tenant running cap. The default is foreground first, no cap.
 */
export type ClaimPreference = Pick<ClaimOptions, "classes" | "tenantRunningCap" | "freePlanRunningCap" | "freePlanPaidTier">

async function claimJob(engine: Engine, workerId: WorkerId, preference: ClaimPreference): Promise<JobRow | undefined> {
  // The global distill concurrency limit is enforced at claim time (`jobs/fencing.ts`).
  const lease = await claimNextJob(engine.db, workerId, { ...preference, distillConcurrency: distillConcurrency(engine.env) })
  if (lease === undefined) return undefined
  return {
    ...lease,
    entry_id: lease.entryId,
    version_id: lease.versionId,
  }
}

type LineageStageExecution = {
  readonly operation: "index" | "normalize" | "publish" | "snapshot"
  readonly processor: ProcessorIdentity
  readonly execute: (runId: ProcessingRunId) => Promise<void>
}

async function runLineageStage(engine: Engine, job: JobRow, stage: LineageStageExecution): Promise<void> {
  const runId = await beginStageRun(engine.db, {
    tenant: job.tenant,
    job: {
      id: job.id,
      entryId: job.entry_id,
      versionId: job.version_id,
      stage: job.stage,
      attempt: job.claimSequence,
    },
    operation: stage.operation,
    processor: stage.processor,
  })
  try {
    await stage.execute(runId)
  } catch (error) {
    if (error instanceof JobLeaseLostError) throw error
    if (error instanceof JobCancellationError) {
      await engine.db.query(
        `UPDATE processing_runs
            SET status = 'cancelled', error_code = 'JOB_CANCELLED', finished_at = now()
          WHERE id = $1 AND status = 'running'`,
        [runId],
      )
      throw error
    }
    if (error instanceof JobNotConfiguredError) {
      await engine.db.query(
        `UPDATE processing_runs
            SET status = 'not_configured', error_code = $2, finished_at = now()
          WHERE id = $1 AND status = 'running'`,
        [runId, `NOT_CONFIGURED:${error.slot}`],
      )
      throw error
    }
    await failRun(engine.db, runId, error instanceof Error ? error.name : "UnknownProcessingError")
    throw error
  }
}

async function runStage(engine: Engine, job: JobRow): Promise<void> {
  if (job.stage !== "cleanup" && job.stage !== "purge") {
    const version = (await engine.db.query<{ index_state: string }>(
      "SELECT index_state FROM versions WHERE id = $1 AND entry_id = $2", [job.version_id, job.entry_id],
    )).rows[0]
    if (version?.index_state === "held") throw new JobCancellationError(job.id)
  }
  switch (job.stage) {
    case "parse":
      return runLineageStage(engine, job, {
        operation: "normalize",
        processor: { name: "mirabase-parser", version: "1", configHash: hashParts(["parser-contract-v1"]) },
        execute: (runId) => runParse(engine, job, runId),
      })
    case "index":
      return runLineageStage(engine, job, {
        operation: "index",
        processor: {
          name: "mirabase-embedder",
          version: "1",
          modelId: engine.embedder.model,
          configHash: hashParts(["embedding-contract-v1", embedderDimensions(engine.embedder)]),
        },
        execute: (runId) => runIndex(engine, job, runId),
      })
    case "publish":
      return runLineageStage(engine, job, {
        operation: "publish",
        processor: { name: "mirabase-publisher", version: "1", configHash: hashParts(["publication-contract-v1"]) },
        execute: (runId) => runPublish(engine, job, runId),
      })
    case "projection":
      return applyProjectionJob(engine, job)
    case "relate":
      return runRelate(engine, job)
    // Classify does not go through lineage (`runLineageStage`): like relate it produces no artifact and does not
    // advance content status. Failures retry with backoff and never touch the version (jobs/transitions.ts).
    case "classify":
      return runClassify(engine, job)
    case "summarize":
      return runSummarize(engine, job)
    case "distill":
      return runDistill(engine, job)
    case "cue":
      return runCue(engine, job)
    case "cleanup":
      return runCleanup(engine, job)
    case "purge":
      return runPurge(engine, job)
    case "snapshot":
      return runLineageStage(engine, job, {
        operation: "snapshot",
        processor: { name: "mirabase-snapshotter", version: "1", configHash: hashParts(["snapshot-contract-v1"]) },
        execute: (runId) => runSnapshot(engine, job, runId),
      })
  }
}

export async function processOneJob(
  engine: Engine,
  workerId: WorkerId = createWorkerId(),
  preference: ClaimPreference = {},
): Promise<boolean> {
  const job = await claimJob(engine, workerId, preference)
  if (job === undefined) return false
  // A job is a new hop on the trace: `trace_id` is inherited from the request that enqueued it (stored on the job row,
  // migration 0023) and `span_id` is new, so every log of the job, including the next stage it enqueues, links back to
  // that request. A job without `trace_id` starts a new trace.
  //
  // The tenant scope also comes from the job row: the engine's own tenant is wrong in a multi-tenant process. The scope
  // wraps the whole stage, so RLS confines every statement to this tenant.
  return runInTenantScope(job.tenant, () =>
    runWithContext(
      {
        trace_id: job.traceId ?? newTraceId(),
        span_id: newSpanId(),
        tenant: job.tenant,
        job_id: job.id,
        stage: job.stage,
        ...(job.requestId === undefined ? {} : { request_id: job.requestId }),
      },
      // Cost attribution: model calls made in this job are charged to the key, principal and route of the enqueueing
      // request (migration 0119).
      () => runWithRequestAttribution(
        {
          tenant: job.tenant,
          ...(job.apiKeyId === undefined ? {} : { apiKeyId: job.apiKeyId }),
          ...(job.principalId === undefined ? {} : { principalId: job.principalId }),
          ...(job.route === undefined ? {} : { route: job.route }),
          // For prepaid token usage: a job carries no Space, so the ledger finds it through the entry (see
          // `noteBillingSpace`).
          entryId: job.entry_id,
        },
        () => runClaimedJob(engine, job),
      ),
    ),
  )
}

async function runClaimedJob(engine: Engine, job: JobRow): Promise<boolean> {
  const started = Date.now()
  // debug, not info: a bulk import is tens of thousands of jobs times four stages, and `job.finished` already carries
  // `duration_ms`.
  log.debug("job.started", {
    entry_id: job.entry_id,
    version_id: job.version_id,
    attempts: job.attempts,
    claim_sequence: job.claimSequence,
    worker_id: job.workerId,
  })
  let outcome: JobOutcome = "succeeded"
  const finishStats = queueStats.started(job.stage)
  // The heartbeat aborts this signal on a cancel request or a lost or expired lease, stopping running external
  // commands. Otherwise a stage would run until the fence stops it at commit, with the job `running` and the provider
  // billing meanwhile.
  const abort = new AbortController()
  const heartbeat = startLeaseHeartbeat(engine.db, job, HEARTBEAT_INTERVAL_MS, {
    onStopped: (reason) => abort.abort(reason),
  })
  // On drain (SIGTERM, `drain` in `jobs/worker-pool.ts`) the pool returns unfinished jobs to the queue without
  // consuming an attempt.
  const unregister = registerInFlight(job, abort)
  try {
    await runWithJobSignal(abort.signal, () => runStage(engine, job))
  } catch (error) {
    if (error instanceof JobCancellationError || abort.signal.reason === "cancel_requested") {
      outcome = "cancelled"
      await cancelLeasedJob(engine.db, job)
    } else if (error instanceof JobLeaseLostError) {
      // The current lease owner or startup reclaim owns the terminal write.
      outcome = "lease_lost"
    } else if (error instanceof JobNotConfiguredError) {
      outcome = "not_configured"
      await blockLeasedJob(engine.db, job, error.slot)
    } else {
      outcome = "failed"
      const jobError = error instanceof Error ? error : new TypeError("non-Error job failure")
      const providerError = providerErrorKindOf(jobError)
      if (providerError !== undefined) queueStats.providerError(job.stage, providerError)
      // The only failure record on the write path that carries the originating request.
      log.error("job.failed", { entry_id: job.entry_id, version_id: job.version_id, attempts: job.attempts }, jobError)
      try {
        await failLeasedJob(engine.db, job, jobError)
      } catch (fenceError) {
        if (fenceError instanceof JobCancellationError) {
          outcome = "cancelled"
          await cancelLeasedJob(engine.db, job)
        } else if (!(fenceError instanceof JobLeaseLostError)) {
          throw fenceError
        } else {
          outcome = "lease_lost"
        }
      }
    }
  } finally {
    unregister()
    await heartbeat.stop()
    finishStats(outcome)
    const durationMs = Date.now() - started
    jobCompleted.inc({ stage: job.stage, outcome })
    jobDuration.observe({ stage: job.stage }, durationMs / 1000)
    log.info("job.finished", { entry_id: job.entry_id, outcome, duration_ms: durationMs })
  }
  return true
}

// Drain everything runnable right now (retries scheduled in the future are
// not waited on). Used by tests and the smoke script.
export async function processUntilIdle(engine: Engine, maxJobs = 200): Promise<number> {
  let processed = 0
  while (processed < maxJobs) {
    if (!(await processOneJob(engine))) break
    processed += 1
  }
  return processed
}
