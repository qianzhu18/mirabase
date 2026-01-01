import type { Transaction } from "@mirabase/database"

import { resolveDeveloperLimits, type DeveloperApiLimits } from "../../developer-api/config.js"
import { withEngineTenant, type Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { beginEntryWriteAuthority, type EntryWritePolicy } from "../../entries/entry-write-authority.js"
import { runClaimLanes } from "../../jobs/claim-lanes.js"
import { log } from "../../observability/logger.js"
import { runWithRequestAttribution } from "../../observability/provider-calls.js"
import { openPathWriter, type PathWriter } from "../../paths/store.js"
import { entryWriteActor } from "../../entries/authorized-entry-writes.js"
import { AuthBoundaryError, type AuthContext } from "../../access/auth/index.js"
import { spaceWriteTransaction } from "../space-write-transaction.js"
import { jobAuth } from "./auth.js"
import {
  attemptsExhausted, claimTreeJob, finishJob, lockLeasedJob, requeueJob, TREE_JOB_MAX_ATTEMPTS, TreeJobLeaseLost,
  type LeasedTreeJob, type TreeJobKind, type TreeJobRow,
} from "../../tree-jobs/store.js"

/**
 * Executor of async subtree jobs. Each chunk is one transaction: lock the Space, re-authorize, do the work, advance the
 * cursor. The cursor commits with the writes, so wherever the process dies another executor resumes from the cursor
 * after the lease expires and no chunk runs twice.
 *
 * Lock order: write authority (principal and key `FOR SHARE`), then Space `FOR UPDATE` (ACL), then job row `FOR UPDATE`
 * (lease check). Claiming takes no Space lock, so Space before job row is the only direction.
 */
export type ChunkStep = "continue" | "done"

export type ChunkContext = {
  readonly tx: Transaction
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly policy: EntryWritePolicy
  readonly writer: PathWriter
  readonly row: TreeJobRow
}

export type JobDriver = (engine: Engine, job: LeasedTreeJob, limits: DeveloperApiLimits, hooks?: TreeJobHooks) => Promise<ChunkStep>

/**
 * Transaction of one chunk. Merge has its own (`branches/merge-job.ts`): its branch row lock comes after the Space and
 * before the job row.
 */
export async function chunkTransaction<T>(
  engine: Engine,
  job: LeasedTreeJob,
  access: "write" | "trash",
  work: (context: ChunkContext) => Promise<T>,
): Promise<T> {
  const scoped = withEngineTenant(engine, job.tenant)
  return spaceWriteTransaction(scoped, async (tx) => {
    const auth = await jobAuth(tx, job)
    const policy = await beginEntryWriteAuthority(tx, scoped, entryWriteActor(auth), access)
    const writer = await openPathWriter(policy, job.space_id)
    const row = await lockLeasedJob(tx, job)
    return work({ tx, scoped, auth, policy, writer, row })
  })
}

/**
 * Parses the cursor, which is opaque text owned by the driver, into an object. An unreadable cursor (only an empty one)
 * starts from the beginning.
 */
export function cursorOf(row: Pick<TreeJobRow, "cursor">): Readonly<Record<string, unknown>> {
  if (row.cursor === null) return {}
  const parsed: unknown = JSON.parse(row.cursor)
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Readonly<Record<string, unknown>> : {}
}

export type TreeJobHooks = {
  /**
   * Called after each chunk commits. Tests use it to change permissions or scope between chunks, or to throw and
   * simulate a crash here: the error propagates out of `runTreeJobs` unchanged, and the job row and lease stay as they
   * are, as in a real crash.
   */
  readonly afterChunk?: (info: { readonly jobId: string; readonly kind: TreeJobKind; readonly chunk: number }) => void | Promise<void>
  /**
   * Called after preparation outside the transaction (restore cancelling cleanup jobs, merge preparing bytes) and
   * before the second-pass transaction. Tests use it to let another executor take over the same chunk.
   */
  readonly afterPrepare?: (info: { readonly jobId: string; readonly kind: TreeJobKind }) => void | Promise<void>
}

/** Errors that clear up after a wait: the job goes back to the queue with a backoff and does not count as failed. */
const BACKOFF_CODES: ReadonlySet<string> = new Set(["space_busy", "ingest_backlog"])

/**
 * `attempts` is the stored count at this claim (claims since the last progress). If this run already advanced, the
 * stored count was reset, so this is the first attempt since that progress.
 */
async function handleFailure(engine: Engine, job: LeasedTreeJob, error: unknown, attempts: number): Promise<void> {
  if (error instanceof TreeJobLeaseLost) return
  const db = withEngineTenant(engine, job.tenant).db
  if (error instanceof EngineError || error instanceof AuthBoundaryError) {
    if (BACKOFF_CODES.has(error.code)) {
      await requeueJob(db, job, { refund: true })
      return
    }
    await finishJob(db, job, { status: "failed", code: error.code, ...(error.field === undefined ? {} : { field: error.field }) })
    log.info("tree_job.failed", { job_id: job.id, kind: job.kind, error_code: error.code })
    return
  }
  log.error("tree_job.chunk_error", { job_id: job.id, kind: job.kind, attempts }, error)
  if (attempts >= TREE_JOB_MAX_ATTEMPTS) await finishJob(db, job, { status: "failed", code: "internal_error" })
  else await requeueJob(db, job, { refund: false })
}

/**
 * State that spans chunks within one claim (an export's multipart upload, an import's tar stream) hangs off the claimed
 * job object; the runner calls the release once when the claim ends (success, failure, shutdown or a simulated crash).
 * The release closes only in-process resources and does not abort the upload in the object store: the cursor records it
 * and the next executor or the retention sweep cleans it up, as when the process really dies.
 */
const releases = new WeakMap<LeasedTreeJob, () => Promise<void>>()

export function onJobRelease(job: LeasedTreeJob, release: () => Promise<void>): void {
  releases.set(job, release)
}

async function releaseJob(job: LeasedTreeJob): Promise<void> {
  const release = releases.get(job)
  releases.delete(job)
  if (release === undefined) return
  try {
    await release()
  } catch (error) {
    log.warn("tree_job.release_failed", { job_id: job.id, kind: job.kind }, error)
  }
}

async function runJob(
  engine: Engine,
  job: LeasedTreeJob,
  input: { readonly drivers: Readonly<Record<TreeJobKind, JobDriver>>; readonly limits: DeveloperApiLimits; readonly hooks: TreeJobHooks | undefined; readonly signal: AbortSignal | undefined },
): Promise<void> {
  try {
    // The key and principal that started the job: every chunk's charges (prepaid tokens, key limits), its
    // model calls and the ingest jobs it enqueues are theirs, as if the request had done the work itself.
    await runWithRequestAttribution(
      {
        tenant: job.tenant,
        principalId: job.principal_id,
        ...(job.key_id === null ? {} : { apiKeyId: job.key_id }),
        spaceId: job.space_id,
        // A job started through MCP keeps that fact: `documentReview` makes its documents candidates,
        // as the synchronous request would have.
        ...(job.via_mcp ? { client: "mcp" } : {}),
      },
      () => runJobChunks(engine, job, input),
    )
  } finally {
    await releaseJob(job)
  }
}

async function runJobChunks(
  engine: Engine,
  job: LeasedTreeJob,
  input: { readonly drivers: Readonly<Record<TreeJobKind, JobDriver>>; readonly limits: DeveloperApiLimits; readonly hooks: TreeJobHooks | undefined; readonly signal: AbortSignal | undefined },
): Promise<void> {
  const driver = input.drivers[job.kind]
  if (attemptsExhausted(job)) {
    // This many claims in a row made no progress and the last one never reached failure handling (the executor died or
    // was killed). Stop running it; otherwise a job whose chunk always crashes would be claimed every 60 seconds and
    // hold a Space slot forever.
    await finishJob(withEngineTenant(engine, job.tenant).db, job, { status: "failed", code: "internal_error" })
    log.error("tree_job.attempts_exhausted", { job_id: job.id, kind: job.kind, attempts: job.attempts })
    return
  }
  let progressed = false
  for (let chunk = 1; ; chunk += 1) {
    if (input.signal?.aborted === true) {
      // Shutdown: put the job back on the queue so another executor need not wait for the lease to expire. Not counted
      // as a failure.
      await requeueJob(withEngineTenant(engine, job.tenant).db, job, { delaySeconds: 0, refund: true })
      return
    }
    let step: ChunkStep
    try {
      step = await driver(engine, job, input.limits, input.hooks)
    } catch (error) {
      await handleFailure(engine, job, error, progressed ? 1 : job.attempts)
      return
    }
    progressed = true
    await input.hooks?.afterChunk?.({ jobId: job.id, kind: job.kind, chunk })
    if (step === "done") return
  }
}

export type RunTreeJobsOptions = {
  readonly signal?: AbortSignal
  readonly hooks?: TreeJobHooks
  /** Maximum jobs to run this round. By default runs until nothing can be claimed. */
  readonly maxJobs?: number
  /** Number of concurrent lanes. Default 1; the worker pool passes `TREE_JOB_CONCURRENCY`. */
  readonly concurrency?: number
}

/**
 * Jobs each worker process runs at once. A multi-GiB export or import runs for a long time; with one lane every other
 * tenant's move, delete and merge would wait behind it while `respond-async` callers poll. Each lane holds one
 * connection per chunk, so the number stays small.
 */
export const TREE_JOB_CONCURRENCY = 3

/**
 * Claims and runs jobs until none can run. Does nothing unless the switch is on: only the developer API creates jobs.
 * Returns the number of jobs run.
 */
export async function runTreeJobsWith(
  engine: Engine,
  drivers: Readonly<Record<TreeJobKind, JobDriver>>,
  options: RunTreeJobsOptions = {},
): Promise<number> {
  if (!engine.changeFeed.enabled) return 0
  const limits = resolveDeveloperLimits(engine.env)
  return runClaimLanes({
    concurrency: options.concurrency ?? 1,
    ...(options.maxJobs === undefined ? {} : { budget: options.maxJobs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    claim: () => claimTreeJob(engine.db),
    run: (job) => runJob(engine, job, { drivers, limits, hooks: options.hooks, signal: options.signal }),
  })
}
