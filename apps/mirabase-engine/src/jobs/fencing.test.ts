import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { createParserAdaptersFromEnv } from "../adapters/parsers.js"
import { RECOGNITION_PERMANENT_FAILURE_EXIT_CODE } from "../recognition/dashscope.js"
import { captureLogs } from "../observability/logger.js"
import {
  PermanentProcessingError,
  ProviderRateLimitError,
  RATE_LIMIT_BACKOFF_SECONDS,
} from "../processing-contracts.js"
import {
  blockLeasedJob,
  cancelLeasedJob,
  claimNextJob,
  commitFencedJob,
  createWorkerId,
  failLeasedJob,
  HEARTBEAT_INTERVAL_MS,
  heartbeatLease,
  LEASE_DURATION_SECONDS,
  MAX_JOB_ATTEMPTS,
  MAX_RATE_LIMITED_CLAIMS,
  reclaimExpiredJobs,
  requestJobCancellation,
} from "./fencing.js"
import { JobCancellationError, JobLeaseLostError, type JobLease } from "./types.js"

class JobFixtureError extends Error {
  override readonly name = "JobFixtureError"
}

type JobState = {
  readonly status: string
  readonly attempts: number
}

type RunState = {
  readonly status: string
}

type CommitState = {
  readonly status: string
  readonly error: string | null
}

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

const FIXTURE_TENANT = "tenant_local"

async function seedJob(id: string): Promise<void> {
  await db.query(
    "INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, $2, $3, $4, 'parse')",
    [id, FIXTURE_TENANT, `entry_${id}`, `version_${id}`],
  )
}

function requiredLease(lease: JobLease | undefined): JobLease {
  if (lease === undefined) throw new JobFixtureError("expected a claimed lease")
  return lease
}

// Reads how far ahead the job is scheduled. Backoff is a timestamp in `run_after`, so no test sleeps.
async function scheduledDelaySeconds(jobId: string): Promise<number> {
  const result = await db.query<{ readonly delay: number }>(
    "SELECT extract(epoch from (run_after - now()))::double precision AS delay FROM jobs WHERE id = $1",
    [jobId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new JobFixtureError("expected a job row")
  return row.delay
}

// Backoff is an offset from now() and a few milliseconds pass between UPDATE and SELECT, so a range is asserted.
function expectDelayNear(actual: number, expected: number): void {
  expect(actual).toBeGreaterThan(expected - 1)
  expect(actual).toBeLessThanOrEqual(expected + 0.5)
}

test("claims one active job when two workers race", async () => {
  // Given: one queued job and two distinct workers.
  await seedJob("job_race")

  // When: both workers claim concurrently.
  const claims = await Promise.all([
    claimNextJob(db, createWorkerId()),
    claimNextJob(db, createWorkerId()),
  ])

  // Then: exactly one worker owns a fenced lease.
  expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1)
})

test("heartbeats use the fixed lease policy and reject an expired lease", async () => {
  // Given: a claimed job using the production heartbeat and lease constants.
  await seedJob("job_heartbeat")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))

  // When: the worker heartbeats, then database time makes the lease expired.
  const extended = await heartbeatLease(db, lease)
  await db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [lease.id])
  const expired = await heartbeatLease(db, lease)

  // Then: 15s/60s is exact and expiration loses the fence.
  expect(HEARTBEAT_INTERVAL_MS).toBe(15_000)
  expect(LEASE_DURATION_SECONDS).toBe(60)
  expect(extended).toEqual({ kind: "extended" })
  expect(expired).toEqual({ kind: "lost" })
})

test("reclaims an expired run and rejects its stale completion", async () => {
  // Given: worker A owns a lease that expires.
  await seedJob("job_stale")
  const staleLease = requiredLease(await claimNextJob(db, createWorkerId()))
  await db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [staleLease.id])

  // When: startup reclaim abandons A and worker B claims the requeued job.
  const reclaimed = await reclaimExpiredJobs(db)
  const currentLease = requiredLease(await claimNextJob(db, createWorkerId()))

  // Then: A cannot commit, B can, and history preserves both outcomes.
  await expect(commitFencedJob(db, staleLease, () => Promise.resolve())).rejects.toBeInstanceOf(
    JobLeaseLostError,
  )
  await commitFencedJob(db, currentLease, () => Promise.resolve())
  const runs = await db.query<RunState>("SELECT status FROM job_runs WHERE job_id = $1 ORDER BY started_at", [
    staleLease.id,
  ])
  expect(reclaimed).toEqual({ abandoned: 1, requeued: 1, failed: 0, cancelled: 0 })
  expect(runs.rows).toEqual([{ status: "abandoned" }, { status: "succeeded" }])
  await expect(
    db.query("UPDATE job_runs SET error_code = 'rewritten' WHERE status = 'abandoned'"),
  ).rejects.toThrow()
})

test("rolls back materialization when the lease expires inside the commit transaction", async () => {
  // Given: a lease that remains valid long enough to enter its commit transaction.
  await seedJob("job_mid_commit_expiry")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))
  await db.query(
    "UPDATE jobs SET lease_expires_at = clock_timestamp() + interval '500 milliseconds' WHERE id = $1",
    [lease.id],
  )
  let materializationStarted = false

  // When: materialization holds the transaction open beyond the lease deadline.
  const completion = commitFencedJob(db, lease, async (tx) => {
    materializationStarted = true
    await tx.query("UPDATE jobs SET error = 'materialized' WHERE id = $1", [lease.id])
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 750))
  })

  // Then: the final wall-clock fence rejects the commit and rolls back its writes.
  await expect(completion).rejects.toBeInstanceOf(JobLeaseLostError)
  const job = await db.query<CommitState>("SELECT status, error FROM jobs WHERE id = $1", [lease.id])
  expect(materializationStarted).toBe(true)
  expect(job.rows).toEqual([{ status: "running", error: null }])
})

test("cancels queued and running jobs without allowing precommit", async () => {
  // Given: one queued job and one running job.
  await seedJob("job_cancel_running")
  const runningLease = requiredLease(await claimNextJob(db, createWorkerId()))
  await seedJob("job_cancel_queued")

  // When: cancellation targets both jobs before either can commit.
  const queued = await requestJobCancellation(db, "job_cancel_queued")
  const running = await requestJobCancellation(db, runningLease.id)

  // Then: queued is terminal; running sees cancellation at its commit fence.
  expect(queued).toEqual({ kind: "cancelled" })
  expect(running).toEqual({ kind: "requested" })
  await expect(commitFencedJob(db, runningLease, () => Promise.resolve())).rejects.toBeInstanceOf(
    JobCancellationError,
  )
  expect(await cancelLeasedJob(db, runningLease)).toBe(true)
  expect(await claimNextJob(db, createWorkerId())).toBeUndefined()
})

test("fails at the max attempt boundary", async () => {
  // Given: a job that fails every claimed execution.
  await seedJob("job_attempts")
  const outcomes: string[] = []

  // When: the worker consumes all permitted attempts.
  for (let attempt = 0; attempt < MAX_JOB_ATTEMPTS; attempt += 1) {
    const lease = requiredLease(await claimNextJob(db, createWorkerId()))
    const outcome = await failLeasedJob(db, lease, new JobFixtureError("provider failure"))
    outcomes.push(outcome.kind)
    await db.query("UPDATE jobs SET run_after = now() WHERE id = $1", [lease.id])
  }

  // Then: retries stop exactly at the configured maximum.
  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = 'job_attempts'")
  expect(outcomes).toEqual(["retried", "retried", "failed"])
  expect(job.rows).toEqual([{ status: "failed", attempts: MAX_JOB_ATTEMPTS }])
})

test("keeps ordinary transient failures on the existing seconds-scale backoff", async () => {
  await seedJob("job_backoff_plain")

  // When: it fails twice in a row.
  const first = requiredLease(await claimNextJob(db, createWorkerId()))
  await failLeasedJob(db, first, new JobFixtureError("provider failure"))
  const afterFirst = await scheduledDelaySeconds("job_backoff_plain")
  await db.query("UPDATE jobs SET run_after = now() WHERE id = 'job_backoff_plain'")
  const second = requiredLease(await claimNextJob(db, createWorkerId()))
  await failLeasedJob(db, second, new JobFixtureError("provider failure"))
  const afterSecond = await scheduledDelaySeconds("job_backoff_plain")

  expectDelayNear(afterFirst, 2)
  expectDelayNear(afterSecond, 4)
})

test("pushes a rate-limited retry past a full quota window", async () => {
  // Given: a job that failed because the provider reported HTTP 429 with no headers.
  await seedJob("job_backoff_rate_limited")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))

  // When: the rate limit surfaces as a typed error rather than a message match.
  await failLeasedJob(db, lease, new ProviderRateLimitError("dashscope embed failed (429)", undefined))

  const delay = await scheduledDelaySeconds("job_backoff_rate_limited")
  expect(delay).toBeGreaterThan(60)
  expectDelayNear(delay, RATE_LIMIT_BACKOFF_SECONDS)
})

test("honours a reported recovery delay longer than the constant", async () => {
  // Given: a gateway whose window is five minutes, well past our constant.
  await seedJob("job_backoff_reported_long")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))

  // When: that value rides along on the typed error.
  await failLeasedJob(db, lease, new ProviderRateLimitError("gateway rate limited", 300))

  expectDelayNear(await scheduledDelaySeconds("job_backoff_reported_long"), 300)
})

test("never lets a reported delay retry sooner than the constant", async () => {
  await seedJob("job_backoff_reported_short")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))
  const logged = captureLogs()

  // When: the job fails with that value.
  await failLeasedJob(db, lease, new ProviderRateLimitError("gateway rate limited", 1))
  const complaints = logged.lines().length
  logged.restore()

  // The constant is a lower bound; the upstream value can only raise it. This is normal input, so nothing is logged.
  const delay = await scheduledDelaySeconds("job_backoff_reported_short")
  expect(delay).toBeGreaterThan(60)
  expectDelayNear(delay, RATE_LIMIT_BACKOFF_SECONDS)
  expect(complaints).toBe(0)
})

test("floors a non-positive reported delay without complaining", async () => {
  // The HTTP-date form of Retry-After can yield a deadline that has just passed (a negative delay). That is normal
  // input.
  await seedJob("job_backoff_reported_past")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))
  const logged = captureLogs()

  // When: the job fails with that value.
  await failLeasedJob(db, lease, new ProviderRateLimitError("gateway rate limited", -0.4))
  const complaints = logged.lines().length
  logged.restore()

  expectDelayNear(await scheduledDelaySeconds("job_backoff_reported_past"), RATE_LIMIT_BACKOFF_SECONDS)
  expect(complaints).toBe(0)
})

test("clamps a reported delay above the ceiling to the ceiling", async () => {
  // Given: an upstream reporting a full day of backoff.
  await seedJob("job_backoff_absurd")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))
  const logged = captureLogs()

  // When: the job fails with that untrusted value.
  await failLeasedJob(db, lease, new ProviderRateLimitError("upstream rate limited", 86_400))
  // `mockRestore` clears the call records, so the count is read first.
  const complaints = logged.lines().length
  logged.restore()

  // Clamped to the 900-second ceiling and logged once; otherwise a misbehaving upstream could pin the job for a day.
  expectDelayNear(await scheduledDelaySeconds("job_backoff_absurd"), 900)
  expect(complaints).toBe(1)
})

test("rate limiting does not consume the retry budget", async () => {
  await seedJob("job_rate_limit_budget")
  const outcomes: string[] = []

  // `run_after` is reset by hand: this checks the counting, not the backoff.
  for (let round = 0; round < MAX_JOB_ATTEMPTS + 2; round += 1) {
    const lease = requiredLease(await claimNextJob(db, createWorkerId()))
    const outcome = await failLeasedJob(db, lease, new ProviderRateLimitError("429", undefined))
    outcomes.push(outcome.kind)
    await db.query("UPDATE jobs SET run_after = now() WHERE id = $1", [lease.id])
  }

  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = 'job_rate_limit_budget'")
  expect(outcomes.every((kind) => kind === "retried")).toBe(true)
  expect(job.rows).toEqual([{ status: "queued", attempts: 0 }])
  expect(await claimNextJob(db, createWorkerId())).toBeDefined()
})

test("still burns down to the terminal failure under sustained rate limiting", async () => {
  // Given: a provider that rate-limits every single claim, forever.
  await seedJob("job_backoff_terminal")
  const outcomes: string[] = []

  // `run_after` is reset by hand; otherwise every round would wait 65 seconds.
  for (let round = 0; round < MAX_RATE_LIMITED_CLAIMS + MAX_JOB_ATTEMPTS; round += 1) {
    const lease = requiredLease(await claimNextJob(db, createWorkerId()))
    const outcome = await failLeasedJob(db, lease, new ProviderRateLimitError("429", undefined))
    outcomes.push(outcome.kind)
    await db.query("UPDATE jobs SET run_after = now() WHERE id = $1", [lease.id])
  }

  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = 'job_backoff_terminal'")
  expect(outcomes.slice(0, MAX_RATE_LIMITED_CLAIMS).every((kind) => kind === "retried")).toBe(true)
  expect(outcomes.slice(MAX_RATE_LIMITED_CLAIMS)).toEqual(["retried", "retried", "failed"])
  expect(job.rows).toEqual([{ status: "failed", attempts: MAX_JOB_ATTEMPTS }])
  expect(await claimNextJob(db, createWorkerId())).toBeUndefined()
})

test("a permanent failure that also reports 429 still lands terminal at once", async () => {
  await seedJob("job_permanent_rate_limited")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))

  // When: the error is permanent by type.
  const outcome = await failLeasedJob(db, lease, new PermanentProcessingError("unsupported file type"))

  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = $1", [lease.id])
  expect(outcome).toEqual({ kind: "failed", attempts: 1 })
  expect(job.rows).toEqual([{ status: "failed", attempts: 1 }])
})

test("a permanent ASR 400 exit code passed through the parser ends the job on the first failure", async () => {
  await seedJob("job_asr_permanent")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))
  const parsers = createParserAdaptersFromEnv({
    MIRABASE_WHISPER_CMD: `: '{input}'; echo 'DashScope request failed (400 InvalidParameter: Unsupported audio format)' >&2; exit ${RECOGNITION_PERMANENT_FAILURE_EXIT_CODE}`,
  })
  const error = await parsers.parseAudio({ filename: "bad.wav", mime: "audio/wav", bytes: new Uint8Array([1]) })
    .then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(PermanentProcessingError)
  if (!(error instanceof Error)) throw new JobFixtureError("expected recognition failure")
  expect(await failLeasedJob(db, lease, error)).toEqual({ kind: "failed", attempts: 1 })
  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = $1", [lease.id])
  expect(job.rows).toEqual([{ status: "failed", attempts: 1 }])
  expect(await claimNextJob(db, createWorkerId())).toBeUndefined()
})

test("blocks not configured without consuming a retry", async () => {
  // Given: a claimed job at zero failures.
  await seedJob("job_not_configured")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))

  // When: its required capability is not configured.
  const blocked = await blockLeasedJob(db, lease, "embedding")

  // Then: the job blocks explicitly and attempts remain unchanged.
  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = $1", [lease.id])
  const run = await db.query<RunState>("SELECT status FROM job_runs WHERE job_id = $1", [lease.id])
  expect(blocked).toBe(true)
  expect(job.rows).toEqual([{ status: "not_configured", attempts: 0 }])
  expect(run.rows).toEqual([{ status: "not_configured" }])
})

test("preserves a running cancellation through expired-lease reclaim", async () => {
  // Given: cancellation is requested while a worker still owns the job.
  await seedJob("job_cancel_reclaim")
  const lease = requiredLease(await claimNextJob(db, createWorkerId()))
  await requestJobCancellation(db, lease.id)
  await db.query("UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [lease.id])

  // When: startup reclaim observes the cancelled abandoned worker.
  const reclaimed = await reclaimExpiredJobs(db)

  // Then: cancellation is terminal and does not consume a retry.
  const job = await db.query<JobState>("SELECT status, attempts FROM jobs WHERE id = $1", [lease.id])
  expect(reclaimed).toEqual({ abandoned: 1, requeued: 0, failed: 0, cancelled: 1 })
  expect(job.rows).toEqual([{ status: "cancelled", attempts: 0 }])
})

test("enforces one active job per version and stage", async () => {
  // Given: one active job already owns a version-stage key.
  await seedJob("job_unique")

  // When/Then: a duplicate active enqueue is rejected by the database.
  await expect(
    db.query(
      `INSERT INTO jobs (id, tenant, entry_id, version_id, stage)
       VALUES ('duplicate', '${FIXTURE_TENANT}', 'entry', 'version_job_unique', 'parse')`,
    ),
  ).rejects.toThrow()
})
