import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { claimNextJob, createWorkerId } from "./fencing.js"

// Guard tests for fair claim order: a new tenant's wait does not depend on how deep another tenant's backlog is.
//
// Claims are sequential on one handle. This proves the ordering, not throughput under concurrency.

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

async function seedJobs(tenant: string, prefix: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await db.query(
      "INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, $2, $3, $4, 'parse')",
      [`${prefix}_${index}`, tenant, `entry_${prefix}_${index}`, `version_${prefix}_${index}`],
    )
  }
}

async function claimTenants(count: number): Promise<readonly string[]> {
  const tenants: string[] = []
  for (let index = 0; index < count; index += 1) {
    const lease = await claimNextJob(db, createWorkerId())
    if (lease === undefined) break
    tenants.push(lease.tenant)
  }
  return tenants
}

/** Returns how many jobs of the tenant that fills the queue are claimed before the first solo job. */
async function claimsBeforeSolo(backlog: number): Promise<number> {
  await seedJobs("tenant_bulk", `bulk${backlog}`, backlog)
  await seedJobs("tenant_solo", `solo${backlog}`, 1)
  let claims = 0
  for (;;) {
    const lease = await claimNextJob(db, createWorkerId())
    if (lease === undefined) throw new TypeError("队列提前空了")
    if (lease.tenant === "tenant_solo") return claims
    claims += 1
    if (claims > backlog) throw new TypeError("solo 的 job 一直没轮到")
  }
}

test("a new tenant's wait does not depend on the depth of another tenant's backlog", async () => {
  const shallow = await claimsBeforeSolo(10)
  const deep = await claimsBeforeSolo(400)

  expect(deep).toBe(shallow)
  // Only the one job already at the service frontier rank can be ahead, hence 1 and not 0.
  expect(shallow).toBe(1)
})

test("claims alternate between two tenants with deep queues", async () => {
  await seedJobs("tenant_a", "a", 10)
  await seedJobs("tenant_b", "b", 10)

  const tenants = await claimTenants(10)

  expect(tenants).toEqual([
    "tenant_a",
    "tenant_b",
    "tenant_a",
    "tenant_b",
    "tenant_a",
    "tenant_b",
    "tenant_a",
    "tenant_b",
    "tenant_a",
    "tenant_b",
  ])
})

test("jobs of one tenant are claimed first in, first out", async () => {
  await seedJobs("tenant_only", "only", 4)

  const ids: string[] = []
  for (let index = 0; index < 4; index += 1) {
    const lease = await claimNextJob(db, createWorkerId())
    if (lease === undefined) break
    ids.push(lease.id)
  }

  expect(ids).toEqual(["only_0", "only_1", "only_2", "only_3"])
})

test("a tenant that emptied its queue cannot jump ahead of another tenant's backlog with a new bulk import", async () => {
  // Two of six jobs are served, which moves the service frontier to rank 2.
  await seedJobs("tenant_incumbent", "inc", 6)
  await claimTenants(2)

  // This tenant has no queued job, so its ranks start at the current service frontier, not at 0.
  await seedJobs("tenant_burst", "burst", 2)
  const tenants = await claimTenants(4)

  // Starting at 0 would put the whole batch ahead of the existing backlog and starve it for as long as the imports
  // continue.
  expect(tenants).toEqual(["tenant_incumbent", "tenant_burst", "tenant_incumbent", "tenant_burst"])
})

test("later jobs of a tenant queue behind its own backlog", async () => {
  await seedJobs("tenant_self", "first", 3)

  await seedJobs("tenant_self", "second", 1)
  const ids: string[] = []
  for (let index = 0; index < 4; index += 1) {
    const lease = await claimNextJob(db, createWorkerId())
    if (lease === undefined) break
    ids.push(lease.id)
  }

  // The rank is the tenant's queued maximum plus 1. With 0, a tenant's new jobs would keep jumping ahead of its old
  // ones.
  expect(ids).toEqual(["first_0", "first_1", "first_2", "second_0"])
})
