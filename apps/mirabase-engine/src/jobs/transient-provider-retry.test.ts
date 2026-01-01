import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { ProviderUnavailableError } from "../processing-contracts.js"
import { claimNextJob, createWorkerId, failLeasedJob } from "./fencing.js"

// A transient upstream 5xx or timeout on the main chain is retried at minute-scale intervals (30 seconds, then 300
// seconds), as side stages are. Other failures keep their timing.

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

async function claim(stage: string, id: string) {
  await db.query("INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, 'tenant_local', $2, $3, $4)", [
    id,
    `entry_${id}`,
    `version_${id}`,
    stage,
  ])
  const lease = await claimNextJob(db, createWorkerId())
  if (lease === undefined) throw new Error("expected a claimed lease")
  return lease
}

async function delaySeconds(id: string): Promise<number> {
  const result = await db.query<{ delay: number }>(
    "SELECT extract(epoch from (run_after - now()))::double precision AS delay FROM jobs WHERE id = $1",
    [id],
  )
  return result.rows[0]?.delay ?? Number.NaN
}

test("a transient upstream failure on the main chain retries after 30 seconds, then after 300 seconds", async () => {
  const first = await claim("index", "job_transient_index")
  expect(await failLeasedJob(db, first, new ProviderUnavailableError("dashscope embed failed (503): fake"))).toEqual({
    kind: "retried",
    attempts: 1,
  })
  expect(await delaySeconds("job_transient_index")).toBeGreaterThan(29)
  expect(await delaySeconds("job_transient_index")).toBeLessThanOrEqual(30.5)

  await db.query("UPDATE jobs SET run_after = now() WHERE id = 'job_transient_index'")
  const second = await claimNextJob(db, createWorkerId())
  if (second === undefined) throw new Error("expected the retry to be claimable")
  await failLeasedJob(db, second, new Error("whisper failed (exit code 1): DashScope request failed (502)"))
  expect(await delaySeconds("job_transient_index")).toBeGreaterThan(299)
})

test("an ordinary error still retries after 2 seconds", async () => {
  const lease = await claim("parse", "job_plain_failure")
  await failLeasedJob(db, lease, new Error("parse produced empty content"))
  expect(await delaySeconds("job_plain_failure")).toBeLessThanOrEqual(2.5)
})

test("side stages keep their own DeferredRetryError timing", async () => {
  const lease = await claim("relate", "job_side_transient")
  await failLeasedJob(db, lease, new ProviderUnavailableError("dashscope embed failed (503): fake"))
  expect(await delaySeconds("job_side_transient")).toBeLessThanOrEqual(2.5)
})
