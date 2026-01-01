import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { runInTenantScope } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { insertJob } from "../ingest/enqueue.js"
import { claimNextJob, createWorkerId } from "./fencing.js"
import type { JobStage } from "./types.js"

// Ordering under migration 0126: two Spaces of one tenant alternate (a stream is tenant + Space); foreground work that
// makes content searchable precedes model jobs after publish; the service frontier is cross-tenant although enqueueing
// runs in tenant scope. Also: the next main-chain step inherits its predecessor's position, and the per-tenant running
// limit applies only under contention. Claims are sequential on one handle; concurrency is covered in
// `claim-concurrency.test.ts`.

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

async function seed(tenant: string, flow: string, prefix: string, count: number, stage: JobStage = "parse"): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await db.query(
      "INSERT INTO jobs (id, tenant, entry_id, version_id, stage, fair_flow) VALUES ($1, $2, $3, $4, $5, $6)",
      [`${prefix}_${index}`, tenant, `entry_${prefix}_${index}`, `version_${prefix}_${index}`, stage, flow],
    )
  }
}

async function claimIds(count: number, options: Parameters<typeof claimNextJob>[2] = {}): Promise<readonly string[]> {
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    const lease = await claimNextJob(db, createWorkerId(), options)
    if (lease === undefined) break
    ids.push(lease.id)
  }
  return ids
}

test("two Spaces of one tenant alternate, so a bulk import does not block a small upload in another Space", async () => {
  await seed("tenant_one", "space_bulk", "bulk", 50)
  await seed("tenant_one", "space_small", "small", 2)
  expect(await claimIds(4)).toEqual(["bulk_0", "small_0", "bulk_1", "small_1"])
})

test("foreground work is claimed before model jobs queued earlier", async () => {
  await seed("tenant_one", "space_a", "summary", 3, "summarize")
  await seed("tenant_one", "space_a", "parse", 2)
  expect(await claimIds(5)).toEqual(["parse_0", "parse_1", "summary_0", "summary_1", "summary_2"])
})

test("the enrich lane claims enrich first and helps the fast class when idle, and the fast lane claims no enrich job", async () => {
  await seed("tenant_one", "space_a", "parse", 2)
  await seed("tenant_one", "space_a", "distill", 1, "distill")
  expect(await claimIds(1, { classes: [0] })).toEqual(["parse_0"])
  expect(await claimIds(1, { classes: [1, 0] })).toEqual(["distill_0"])
  expect(await claimIds(1, { classes: [1, 0] })).toEqual(["parse_1"])
  await seed("tenant_one", "space_a", "summary", 1, "summarize")
  expect(await claimIds(1, { classes: [0] })).toEqual([])
})

test("the next main-chain step inherits the position of the previous one", async () => {
  await seed("tenant_one", "space_a", "parse", 5)
  const [first] = await claimIds(1)
  expect(first).toBe("parse_0")
  await db.transaction((tx) => insertJob(tx, {
    tenant: "tenant_one", entryId: "entry_parse_0", versionId: "version_parse_0", stage: "index", after: "parse_0",
  }))
  const next = await claimNextJob(db, createWorkerId())
  expect(next).toMatchObject({ stage: "index", entryId: "entry_parse_0" })
  const flow = await db.query<{ readonly fair_flow: string }>(
    "SELECT fair_flow FROM jobs WHERE entry_id = 'entry_parse_0' AND stage = 'index'",
  )
  expect(flow.rows[0]?.fair_flow).toBe("space_a")
})

test("a new tenant enqueued in tenant scope starts at the current service frontier, not at 0", async () => {
  // Four of six jobs are served, which moves the frontier to rank 4.
  await seed("tenant_incumbent", "space_i", "inc", 6)
  await claimIds(4)
  // Enqueued in its own scope: under row-level security this tenant cannot see the other tenant's queue.
  await runInTenantScope("tenant_burst", () => seed("tenant_burst", "space_b", "burst", 3))
  const ranks = await db.query<{ readonly fair_rank: string }>(
    "SELECT fair_rank::text FROM jobs WHERE tenant = 'tenant_burst' ORDER BY fair_rank",
  )
  expect(ranks.rows.map((row) => Number(row.fair_rank))).toEqual([4, 5, 6])
  expect(await claimIds(4)).toEqual(["inc_4", "burst_0", "inc_5", "burst_1"])
})

test("the per-tenant running limit applies only under contention", async () => {
  await seed("tenant_big", "space_big", "big", 6)
  // A single tenant: the third job is claimed despite a limit of 2, so workers do not idle.
  expect(await claimIds(3, { tenantRunningCap: 2 })).toEqual(["big_0", "big_1", "big_2"])
  await seed("tenant_small", "space_small", "small", 1)
  // The first tenant has 3 running jobs and still holds the front of the queue; the second is below the limit and is
  // claimed first.
  const [claimed] = await claimIds(1, { tenantRunningCap: 2 })
  expect(claimed).toBe("small_0")
  expect(await claimIds(1)).toEqual(["big_3"])
})

test("a tenant at the limit with one job in each of 400 Spaces does not delay another tenant's job", async () => {
  await seed("tenant_a", "space_run", "a_run", 3)
  expect(await claimIds(3)).toHaveLength(3)
  for (let index = 0; index < 400; index += 1) await seed("tenant_a", `space_${String(index)}`, `a_${String(index).padStart(3, "0")}`, 1)
  await seed("tenant_b", "space_b", "b", 1)
  const order: string[] = []
  for (let index = 0; index < 401; index += 1) {
    const lease = await claimNextJob(db, createWorkerId(), { tenantRunningCap: 2 })
    order.push(lease?.tenant ?? "none")
  }
  expect(order.indexOf("tenant_b")).toBe(0)
  // With no other work left, the tenant at the limit is claimed to the end.
  expect(order.filter((tenant) => tenant === "tenant_a")).toHaveLength(400)
})

test("a tenant at the limit is claimed as usual when other tenants only have work of another class or not yet due", async () => {
  await seed("tenant_a", "space_a", "a", 5)
  expect(await claimIds(3)).toHaveLength(3)
  // The second tenant has one model job (another class) and one deferred parse, so the fast class has nothing of it to
  // claim.
  await seed("tenant_b", "space_b", "b_summary", 1, "summarize")
  await seed("tenant_b", "space_b", "b_later", 1)
  await db.query("UPDATE jobs SET run_after = now() + interval '1 hour' WHERE id = 'b_later_0'")
  expect(await claimIds(1, { classes: [0], tenantRunningCap: 2 })).toEqual(["a_3"])
  expect(await claimIds(1, { classes: [1, 0], tenantRunningCap: 2 })).toEqual(["b_summary_0"])
})

// A parked job (distill waiting for next month's budget or for a rate slot, deferred by the operator, or in backoff)
// must not hold the service frontier of its class at its rank.

async function frontierScenario(parked: boolean): Promise<string> {
  if (parked) {
    await seed("tenant_p", "space_p", "p_distill", 1, "distill")
    await db.query("UPDATE jobs SET run_after = now() + interval '20 days' WHERE id = 'p_distill_0'")
  }
  await seed("tenant_x", "space_x", "x", 100, "classify")
  expect(await claimIds(50, { classes: [1] })).toHaveLength(50)
  await runInTenantScope("tenant_y", () => seed("tenant_y", "space_y", "y", 10, "classify"))
  const order: string[] = []
  for (let index = 0; index < 20; index += 1) {
    const lease = await claimNextJob(db, createWorkerId(), { classes: [1] })
    order.push(lease?.tenant === "tenant_y" ? "Y" : lease?.tenant === "tenant_x" ? "X" : "-")
  }
  return order.join("")
}

test("without parked jobs a new tenant alternates with the existing backlog", async () => {
  expect(await frontierScenario(false)).toBe("XYXYXYXYXYXYXYXYXYXY")
})

test("a job parked for 20 days does not hold the service frontier", async () => {
  expect(await frontierScenario(true)).toBe("XYXYXYXYXYXYXYXYXYXY")
  const parked = await db.query<{ readonly status: string }>("SELECT status FROM jobs WHERE id = 'p_distill_0'")
  expect(parked.rows[0]?.status).toBe("queued")
})

test("12 lanes claiming at once with three classes, a per-tenant limit and a distill limit claim each of 600 jobs exactly once", async () => {
  const stages: JobStage[] = ["parse", "index", "publish", "classify", "summarize", "distill", "relate", "projection"]
  for (let index = 0; index < 600; index += 1) {
    await db.query(
      "INSERT INTO jobs (id, tenant, entry_id, version_id, stage, fair_flow) VALUES ($1, $2, $3, $4, $5, $6)",
      [`c_${index}`, `tenant_${index % 5}`, `entry_c_${index}`, `version_c_${index}`, stages[index % stages.length]!, `space_${index % 13}`],
    )
  }
  const seen = new Map<string, number>()
  const lanes: Parameters<typeof claimNextJob>[2][] = [
    ...Array.from({ length: 6 }, () => ({ classes: [0] as const, tenantRunningCap: 3 })),
    ...Array.from({ length: 3 }, () => ({ classes: [2, 0] as const, tenantRunningCap: 3 })),
    ...Array.from({ length: 3 }, () => ({ classes: [1, 0] as const, distillConcurrency: 1000, tenantRunningCap: 3 })),
  ]
  await Promise.all(lanes.map(async (options) => {
    for (;;) {
      const lease = await claimNextJob(db, createWorkerId(), options)
      if (lease === undefined) return
      seen.set(lease.id, (seen.get(lease.id) ?? 0) + 1)
    }
  }))
  expect([...seen.values()].filter((count) => count > 1)).toEqual([])
  expect(seen.size).toBe(600)
}, 300_000)
