import { newId } from "../ids.js"
import type { JobStage } from "../jobs/types.js"
import { signalJobReadyOnce } from "../jobs/wakeup.js"
import { currentContext } from "../observability/context.js"
import { jobAttributionColumns } from "../observability/provider-calls.js"
import type { LineageDb } from "../processing/lineage-types.js"

export async function insertJob(
  db: LineageDb,
  job: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly stage: JobStage
    /**
     * The next main chain step (parse → index → publish → projection) passes the previous step's job id to inherit its
     * rank and flow (migration 0126), so a file that has started processing runs through to searchable instead of
     * queueing behind the remaining parses of its Space. Other enqueues omit it and are ranked per flow by the trigger.
     */
    readonly after?: string
  },
): Promise<void> {
  // The correlation identity comes from the current async context (migration 0023): the trace of the request that
  // enqueued must stay with the job until a worker runs it, after the request has returned. Stage transitions enqueue
  // inside a worker, where the context holds the trace_id inherited from the previous job, so the whole write path
  // shares one trace. Without a context, NULL is written.
  const originated = currentContext()
  await db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, trace_id, request_id, api_key_id, principal_id, route, fair_rank, fair_flow)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
            -- The previous step was on the fast lane (text parsing, embedding, publish): same class, inherited as is. The previous step was recognition (class 2 of migration 0126): the ranks of the two classes
            -- are not on one sequence, so it goes to the serving front of the fast lane, the head of the queue. No previous step: the trigger orders it by flow.
            CASE WHEN previous.fair_class = 0 THEN previous.fair_rank
                 WHEN previous.id IS NOT NULL THEN (SELECT frontier.fair_rank FROM job_fair_frontier AS frontier WHERE frontier.fair_class = 0)
            END,
            COALESCE(previous.fair_flow, '')
       FROM (SELECT 1) AS one
       LEFT JOIN jobs AS previous ON previous.id = $11::text AND previous.tenant = $2
     ON CONFLICT DO NOTHING`,
    [
      newId("job"),
      job.tenant,
      job.entryId,
      job.versionId,
      job.stage,
      originated?.trace_id ?? null,
      originated?.request_id ?? null,
      // Cost attribution (migration 0119): model calls made by this job are charged to the key, principal and route of
      // the enqueueing request.
      ...jobAttributionColumns(),
      job.after ?? null,
    ],
  )
  // Every enqueue goes through here, including stage transitions inside a transaction, so this is the only place that
  // wakes workers.
  //
  // The signal is sent once per transaction: PostgreSQL already merges identical notifications within a transaction, so
  // sending more only adds round trips. The dedup key is the transaction handle; see `signalJobReadyOnce`.
  //
  // The signal goes through `db` rather than waking only this process: the receiver and the processor can be separate
  // processes (`MIRABASE_ROLE`), and the cross-process half must go through the database channel (see
  // jobs/wakeup-channel.ts). Sent on the same handle as the insert, the notification is in the job row's transaction
  // and PostgreSQL delivers it only at COMMIT, so a notified worker always sees the job. The in-process half may fire
  // before commit; the worker then finds nothing, resets its backoff and sees the job on the next look.
  await signalJobReadyOnce(db)
}

/**
 * Enqueues a batch for one stage in a single statement. Row-by-row inserts would cost thousands of round trips inside
 * the Space lock when a directory is moved.
 */
export async function insertJobs(
  db: LineageDb,
  input: {
    readonly tenant: string
    readonly stage: JobStage
    readonly jobs: readonly { readonly entryId: string; readonly versionId: string }[]
  },
): Promise<void> {
  if (input.jobs.length === 0) return
  const originated = currentContext()
  await db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, trace_id, request_id, api_key_id, principal_id, route)
     SELECT item.id, $1, item.entry_id, item.version_id, $2, $3, $4, $8, $9, $10
       FROM unnest($5::text[], $6::text[], $7::text[]) AS item(id, entry_id, version_id)
     ON CONFLICT DO NOTHING`,
    [
      input.tenant,
      input.stage,
      originated?.trace_id ?? null,
      originated?.request_id ?? null,
      input.jobs.map(() => newId("job")),
      input.jobs.map((job) => job.entryId),
      input.jobs.map((job) => job.versionId),
      ...jobAttributionColumns(),
    ],
  )
  await signalJobReadyOnce(db)
}

// Takes a `LineageDb` rather than an `Engine` so the enqueue can join the transaction that writes the version.
// Otherwise a crash after commit and before enqueue leaves a version stuck at accepted with no job:
// `reclaimExpiredJobs` scans only running jobs and `retryEntry` requires failed, so nothing recovers it.
//
// Takes a named object rather than positional parameters: tenant, entryId and versionId are all strings, and swapping
// two would attach the job to another tenant without a compile error.
export async function enqueueJob(
  db: LineageDb,
  job: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly stage: JobStage
  },
): Promise<void> {
  // ON CONFLICT DO NOTHING absorbs concurrent duplicate enqueues. The constraint is jobs_active_stage_uq (migration
  // 0003): (version_id, stage) is unique across the active states queued / running / not_configured, for every stage.
  await insertJob(db, job)
}
