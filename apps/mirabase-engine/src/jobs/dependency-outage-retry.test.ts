import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { objectStoreRequestFailed, objectStreamIntegrityMismatch, ObjectStoreUnavailableError, uploadNotFound } from "../object-store/errors.js"
import { openDb } from "../db/db.js"
import {
  DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS,
  dependencyOutageRetryDelaySeconds,
  isTransientDependencyFailure,
} from "../processing-contracts.js"
import { QdrantRequestError, QdrantResponseShapeError, QdrantUnavailableError } from "../search-projection/qdrant/transport.js"
import { SearchIndexUnavailableError } from "../search-projection/search-index.js"
import { claimNextJob, createWorkerId, failLeasedJob, MAX_JOB_ATTEMPTS, MAX_RATE_LIMITED_CLAIMS } from "./fencing.js"

// The vector index or the object store being away for a few seconds used to end a job: three attempts at 2 and 4
// seconds, then the projection intent was dead-lettered or the version failed. Such a failure now spends no attempt and
// the job is claimed again after a growing delay, up to the claim bound shared with rate limits.

const REQUEST = { method: "PUT", path: "/collections/c/points" } as const
const awsError = (status: number | undefined, name: string): Error =>
  Object.assign(new Error(name), { name, $metadata: status === undefined ? {} : { httpStatusCode: status } })

test("only outages of the vector index and the object store are classified as dependency outages", () => {
  const outages: readonly unknown[] = [
    new QdrantUnavailableError(REQUEST, "http://qdrant.internal:6333", new Error("ECONNREFUSED")),
    new QdrantRequestError(REQUEST, { status: 503, body: {} }),
    new QdrantRequestError(REQUEST, { status: 500, body: {} }),
    new QdrantRequestError(REQUEST, { status: 429, body: {} }),
    objectStoreRequestFailed(awsError(503, "SlowDown")),
    objectStoreRequestFailed(awsError(500, "InternalError")),
    objectStoreRequestFailed(awsError(undefined, "TimeoutError")),
    objectStoreRequestFailed(new Error("socket hang up")),
    objectStreamIntegrityMismatch(),
    // A caller's wrapper keeps the classification.
    new Error("projection failed", { cause: new QdrantUnavailableError(REQUEST, "http://qdrant.internal:6333", undefined) }),
  ]
  for (const error of outages) expect(isTransientDependencyFailure(error), String(error)).toBe(true)

  const notOutages: readonly unknown[] = [
    // The request itself is wrong or refused: waiting does not change the answer.
    new QdrantRequestError(REQUEST, { status: 400, body: {} }),
    new QdrantRequestError(REQUEST, { status: 404, body: {} }),
    new QdrantResponseShapeError(REQUEST, { status: 200, body: {} }),
    objectStoreRequestFailed(awsError(403, "AccessDenied")),
    objectStoreRequestFailed(awsError(400, "InvalidRequest")),
    uploadNotFound("u/missing"),
    // Not configured is a deployment error, not an outage.
    new SearchIndexUnavailableError(),
    new ObjectStoreUnavailableError(),
    new Error("parse produced empty content"),
    "a string",
    undefined,
  ]
  for (const error of notOutages) expect(isTransientDependencyFailure(error), String(error)).toBe(false)
})

test("the delay grows with the claim count and then stays at the last value", () => {
  expect([1, 2, 3, 4, 5, 6, 30].map(dependencyOutageRetryDelaySeconds)).toEqual([15, 30, 60, 120, 300, 300, 300])
  expect(dependencyOutageRetryDelaySeconds(0)).toBe(DEPENDENCY_OUTAGE_RETRY_DELAYS_SECONDS[0])
})

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

async function claim(stage: string, id: string) {
  await db.query("INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, 'tenant_local', $2, $3, $4)", [
    id, `entry_${id}`, `version_${id}`, stage,
  ])
  const lease = await claimNextJob(db, createWorkerId())
  if (lease === undefined) throw new Error("expected a claimed lease")
  return lease
}

async function reclaim() {
  await db.query("UPDATE jobs SET run_after = now()")
  const lease = await claimNextJob(db, createWorkerId())
  if (lease === undefined) throw new Error("expected the job to be claimable again")
  return lease
}

async function jobState(id: string): Promise<{ readonly status: string; readonly attempts: number; readonly delay: number }> {
  const result = await db.query<{ status: string; attempts: number; delay: number }>(
    "SELECT status, attempts, extract(epoch from (run_after - now()))::double precision AS delay FROM jobs WHERE id = $1",
    [id],
  )
  const row = result.rows[0]
  if (row === undefined) throw new Error("job not found")
  return row
}

const indexDown = (): Error => new QdrantUnavailableError(REQUEST, "http://qdrant.internal:6333", new Error("ECONNREFUSED"))

test("a vector index outage on a projection job spends no attempt and survives far more than three failures", async () => {
  let lease = await claim("projection", "job_projection_outage")
  for (let failure = 1; failure <= MAX_JOB_ATTEMPTS + 3; failure += 1) {
    expect(await failLeasedJob(db, lease, indexDown())).toEqual({ kind: "retried", attempts: 0 })
    const state = await jobState("job_projection_outage")
    expect(state.status).toBe("queued")
    const expected = dependencyOutageRetryDelaySeconds(failure)
    expect(state.delay).toBeGreaterThan(expected - 1.5)
    expect(state.delay).toBeLessThanOrEqual(expected + 0.5)
    lease = await reclaim()
  }
  // The index is back: the job is still alive and has all its attempts.
  expect(lease.attempts).toBe(0)
})

test("an object store outage while parse reads the original does not fail the version in seconds", async () => {
  const lease = await claim("parse", "job_parse_outage")
  expect(await failLeasedJob(db, lease, objectStoreRequestFailed(awsError(503, "SlowDown")))).toEqual({ kind: "retried", attempts: 0 })
  const state = await jobState("job_parse_outage")
  expect(state.delay).toBeGreaterThan(13)
})

test("an outage that never ends is bounded by the claim count, then the ordinary attempts apply", async () => {
  const lease = await claim("projection", "job_projection_forever")
  await db.query("UPDATE jobs SET claim_sequence = $1 WHERE id = 'job_projection_forever'", [MAX_RATE_LIMITED_CLAIMS + 1])
  const past = { ...lease, claimSequence: MAX_RATE_LIMITED_CLAIMS + 1 }
  expect(await failLeasedJob(db, past, indexDown())).toEqual({ kind: "retried", attempts: 1 })
})

test("a request the dependency refuses keeps the ordinary schedule", async () => {
  const lease = await claim("projection", "job_projection_refused")
  expect(await failLeasedJob(db, lease, new QdrantRequestError(REQUEST, { status: 400, body: {} }))).toEqual({ kind: "retried", attempts: 1 })
  expect((await jobState("job_projection_refused")).delay).toBeLessThanOrEqual(2.5)
})
