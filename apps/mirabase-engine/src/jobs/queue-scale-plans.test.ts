import { performance } from "node:perf_hooks"

import { runAcrossAllTenants, runInTenantScope, type Db } from "@mirabase/database"
import { Client } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { ENTRY_ACTIVE_JOBS_SQL, PENDING_ENTRIES_SQL } from "../cloud-api/processing-progress.js"
import { WRITE_STATUS_JOBS_SQL } from "../cloud-api/write-status.js"
import { INGEST_BACKLOG_SQL } from "../cloud-api/usage-counters.js"
import { openDb } from "../db/db.js"
import { TEST_PG_URL } from "../testing/pg-test-config.js"
import { CLAIM_DISCOVERY_SQL, CLAIM_PLANNER_SETTINGS_SQL, claimNextJob, createWorkerId, MAX_JOB_ATTEMPTS, UNCAPPED_CANDIDATES_SQL } from "./fencing.js"

// Queue statements that run on every request or every claim may read `jobs` only through an index, and the rows read
// must depend only on the rows they need, even when other tenants and other jobs fill the table. Covered:
// `pending_processing` and per-entry progress on the read path; claim discovery, which must not read parked jobs or the
// backlog of an excluded tenant; and the two backlog counts before a write. Each group runs an earlier form of the
// statement on the same table as a control.

type PlanNode = {
  readonly "Node Type": string
  readonly "Relation Name"?: string
  readonly "Index Name"?: string
  readonly "Index Cond"?: string
  readonly "Actual Rows"?: number
  readonly "Actual Loops"?: number
  readonly "Rows Removed by Filter"?: number
  readonly Plans?: readonly PlanNode[]
}

type JobsRead = { readonly nodes: string[]; readonly sequential: boolean; readonly rows: number }

/**
 * Collects every plan node that reads `jobs`: whether it is a sequential scan, and how many rows it reads from the
 * table or index (returned plus filtered).
 */
function jobsRead(node: PlanNode, out: { nodes: string[]; sequential: boolean; rows: number } = { nodes: [], sequential: false, rows: 0 }): JobsRead {
  if (node["Relation Name"] === "jobs") {
    const loops = node["Actual Loops"] ?? 1
    out.nodes.push(`${node["Node Type"]}${node["Index Name"] === undefined ? "" : ` using ${node["Index Name"]}`}`)
    if (node["Node Type"].includes("Seq Scan")) out.sequential = true
    out.rows += ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) * loops
  }
  for (const child of node.Plans ?? []) jobsRead(child, out)
  return out
}

let db: Db
let seeder: Client

beforeEach(async () => {
  db = await openDb()
  const schema = (await db.query<{ readonly s: string }>("SELECT current_schema() AS s")).rows[0]!.s
  seeder = new Client({ connectionString: TEST_PG_URL })
  await seeder.connect()
  // Writes test data past the triggers (superuser connection, `session_replication_role = replica`).
  await seeder.query(`SET search_path TO "${schema}", public, extensions`)
  await seeder.query("SET session_replication_role = replica")
})
afterEach(async () => {
  await seeder.end()
  await db.close()
})

/** `claim`: explain under the planner settings of the claim transaction (`CLAIM_PLANNER_SETTINGS_SQL`). */
async function explain(scope: string | undefined, sql: string, params: readonly unknown[], claim = false): Promise<JobsRead> {
  const run = async (): Promise<JobsRead> => {
    const rows = await db.transaction(async (tx) => {
      if (claim) await tx.query(CLAIM_PLANNER_SETTINGS_SQL)
      return (await tx.query<{ readonly "QUERY PLAN": readonly { readonly Plan: PlanNode }[] }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, [...params])).rows
    })
    return jobsRead(rows[0]!["QUERY PLAN"][0]!.Plan)
  }
  return scope === undefined ? runAcrossAllTenants("queue-scale-plans", run) : runInTenantScope(scope, run)
}

async function median(scope: string | undefined, sql: string, params: readonly unknown[], claim = false): Promise<string> {
  const samples: number[] = []
  const once = (): Promise<unknown> => db.transaction(async (tx) => {
    if (claim) await tx.query(CLAIM_PLANNER_SETTINGS_SQL)
    const at = performance.now()
    await tx.query(sql, [...params])
    samples.push(performance.now() - at)
  })
  for (let round = 0; round < 15; round += 1) {
    await (scope === undefined ? runAcrossAllTenants("queue-scale-plans", once) : runInTenantScope(scope, once))
  }
  samples.sort((left, right) => left - right)
  return `${samples[7]!.toFixed(2)} ms`
}

/** 250,000 finished jobs across 50 tenants, plus `tenant_idle` with 2,000 finished jobs and nothing queued. */
async function seedHistory(): Promise<void> {
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, created_at)
       SELECT 'done_' || n, 'tenant_' || (n % 50), 'ed_' || n, 'vd_' || n, 'parse', 'done', n, 0, 'space_' || (n % 50), now() - interval '2 days'
         FROM generate_series(1, 250000) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, created_at)
       SELECT 'idle_' || n, 'tenant_idle', 'ei_' || n, 'vi_' || n, 'index', 'done', n, 0, 'space_idle', now() - interval '1 day'
         FROM generate_series(1, 2000) n`)
}

/** Earlier forms of the two statements, kept as a control. */
const RC6_PENDING_SQL = `SELECT DISTINCT entry_id FROM jobs
      WHERE tenant = $1 AND status IN ('queued', 'running')
        AND stage IN ('parse', 'index', 'publish', 'projection') AND fair_flow = ANY($2::text[])
      LIMIT $3`

test("pending_processing and per-entry progress read no rows of other tenants that have 100,000 jobs queued", async () => {
  await seedHistory()
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, run_after)
       SELECT 'q_' || n, 'tenant_' || (n % 5), 'eq_' || n, 'vq_' || n,
              (ARRAY['parse','index','classify','summarize','distill'])[1 + n % 5], 'queued', n,
              CASE WHEN n % 5 >= 2 THEN 1 ELSE 0 END, 'space_' || (n % 40), now() + make_interval(secs => (n % 5) * 600)
         FROM generate_series(1, 100000) n`)
  await seeder.query("ANALYZE jobs")

  const pending = await explain("tenant_idle", PENDING_ENTRIES_SQL, ["tenant_idle", ["space_idle"], 10_000])
  expect(pending.sequential, pending.nodes.join(" | ")).toBe(false)
  expect(pending.rows).toBe(0)
  const entry = await explain("tenant_idle", ENTRY_ACTIVE_JOBS_SQL, ["tenant_idle", "ei_7"])
  expect(entry.nodes).toEqual(["Index Scan using jobs_active_entry_ix"])
  expect(entry.rows).toBe(0)
  // Control: the earlier statement reads tens of thousands of other tenants' jobs on this table.
  const before = await explain("tenant_idle", RC6_PENDING_SQL, ["tenant_idle", ["space_idle"], 10_000])
  expect(before.rows).toBeGreaterThan(20_000)
  console.log(`[queue-scale] pending probe, idle tenant, 100000 queued elsewhere: before ${await median("tenant_idle", RC6_PENDING_SQL, ["tenant_idle", ["space_idle"], 10_000])} ` +
    `(${before.nodes.join(", ")}; ${String(before.rows)} rows read), after ${await median("tenant_idle", PENDING_ENTRIES_SQL, ["tenant_idle", ["space_idle"], 10_000])} (${pending.nodes.join(", ")})`)
  console.log(`[queue-scale] per-Entry progress read: after ${await median("tenant_idle", ENTRY_ACTIVE_JOBS_SQL, ["tenant_idle", "ei_7"])} (${entry.nodes.join(", ")})`)

  await seeder.query(
    `UPDATE jobs SET status = 'running', lease_token = id, lease_expires_at = now() + interval '1 minute'
      WHERE tenant = 'tenant_1' AND stage = 'index' AND fair_flow = 'space_1' AND id LIKE 'q_%' AND fair_rank < 20000`)
  await seeder.query("UPDATE jobs SET fair_class = 2 WHERE tenant = 'tenant_1' AND stage = 'parse' AND id LIKE 'q_%' AND fair_rank % 3 = 0")
  const read = async (sql: string): Promise<string[]> => (await runInTenantScope("tenant_1", () =>
    db.query<{ readonly entry_id: string }>(sql, ["tenant_1", ["space_1", "space_6", "space_11"], 10_000]))).rows.map((row) => row.entry_id).sort()
  const now = await read(PENDING_ENTRIES_SQL)
  expect(now.length).toBeGreaterThan(1000)
  expect(now).toEqual(await read(RC6_PENDING_SQL))
  const active = await runInTenantScope("tenant_1", () => db.query<{ readonly id: string; readonly status: string }>(ENTRY_ACTIVE_JOBS_SQL, ["tenant_1", now[0]]))
  expect(active.rows.length).toBe(1)
}, 300_000)

/** Earlier discovery statement, kept as a control. $1 attempt limit, $2 class, $3 excluded tenants. */
const RC6_DISCOVERY_SQL = `SELECT id, tenant, fair_rank::text, created_at::text FROM jobs
        WHERE status = 'queued' AND fair_class = $2 AND run_after <= now() AND attempts < $1
          AND NOT EXISTS (SELECT 1 FROM job_queue_pauses pause WHERE pause.tenant = jobs.tenant)
          AND NOT (jobs.tenant = ANY($3::text[]))
        ORDER BY jobs.fair_rank, jobs.created_at, jobs.id LIMIT 128`

const discoveryParams = (fairClass: number, excluded: readonly string[], pageRows: number): unknown[] =>
  [MAX_JOB_ATTEMPTS, null, null, null, null, fairClass, excluded, true, true, null, null, pageRows]

test("claim discovery reads only the due page when 40,000 parked distill jobs with reserved slots rank ahead", async () => {
  await seedHistory()
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, run_after, parked, slot_at)
       SELECT 'park_' || n, 'acct_' || (n % 8), 'ep_' || n, 'vp_' || n, 'distill', 'queued', n, 1, 'sp_' || (n % 8),
              now() + make_interval(secs => 600 + n), TRUE, now() + make_interval(secs => 600 + n)
         FROM generate_series(1, 40000) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'due_' || n, 'acct_' || (n % 8), 'edu_' || n, 'vdu_' || n, 'classify', 'queued', 100000 + n, 1, 'sp_' || (n % 8)
         FROM generate_series(1, 2000) n`)
  await seeder.query("ANALYZE jobs")
  const plan = await explain(undefined, CLAIM_DISCOVERY_SQL, discoveryParams(1, [], 128), true)
  expect(plan.sequential, plan.nodes.join(" | ")).toBe(false)
  // One page of 128; no parked row is read.
  expect(plan.rows).toBeLessThanOrEqual(128)
  // Control: with the 40,000 rows unparked, the earlier discovery statement reads all of them first.
  await seeder.query("UPDATE jobs SET parked = FALSE WHERE id LIKE 'park_%'")
  await seeder.query("ANALYZE jobs")
  const before = await explain(undefined, RC6_DISCOVERY_SQL, [MAX_JOB_ATTEMPTS, 1, []])
  expect(before.rows).toBeGreaterThan(40_000)
  console.log(`[queue-scale] discovery, 2000 due + 40000 booked ahead: before ${String(before.rows)} rows read (${before.nodes.join(", ")}), ${await median(undefined, RC6_DISCOVERY_SQL, [MAX_JOB_ATTEMPTS, 1, []])}`)
  await seeder.query("UPDATE jobs SET parked = TRUE WHERE id LIKE 'park_%'")
  await seeder.query("ANALYZE jobs")
  console.log(`[queue-scale] discovery, 2000 due + 40000 parked: after ${String(plan.rows)} rows read (${plan.nodes.join(", ")}), ${await median(undefined, CLAIM_DISCOVERY_SQL, discoveryParams(1, [], 128), true)}`)

  // A parked job that is due is claimed, and first, because its old rank is smaller; one that is not due is not
  // claimed.
  await seeder.query("UPDATE jobs SET run_after = now() - interval '1 second' WHERE id IN ('park_7', 'park_9')")
  const first = await claimNextJob(db, createWorkerId(), { classes: [1] })
  const second = await claimNextJob(db, createWorkerId(), { classes: [1] })
  const third = await claimNextJob(db, createWorkerId(), { classes: [1] })
  expect([first?.id, second?.id]).toEqual(["park_7", "park_9"])
  expect(third?.id).toBe("due_1")
}, 300_000)

test("excluding a tenant at the running limit does not read its backlog of 50,000 due jobs", async () => {
  await seedHistory()
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'big_' || n, 'big', 'eb_' || n, 'vb_' || n, 'parse', 'queued', n / 400, 0, 'bsp_' || (n % 400)
         FROM generate_series(1, 50000) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, lease_token, lease_expires_at)
       SELECT 'bigrun_' || n, 'big', 'ebr_' || n, 'vbr_' || n, 'index', 'running', 0, 0, 'bsp_1', 'lease_' || n, now() + interval '1 minute'
         FROM generate_series(1, 6) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'small_' || n, 'small', 'es_' || n, 'vs_' || n, 'parse', 'queued', 200 + n, 0, 'ssp'
         FROM generate_series(1, 40) n`)
  await seeder.query("ANALYZE jobs")
  const plan = await explain(undefined, UNCAPPED_CANDIDATES_SQL, [["big"], 0, MAX_JOB_ATTEMPTS, null], true)
  expect(plan.sequential, plan.nodes.join(" | ")).toBe(false)
  // A skip scan over tenants (a few index descents) plus the first 32 rows of `small`.
  expect(plan.rows).toBeLessThan(100)
  // Control: the earlier statement pages past all 50,000 rows of `big` to reach the 40 of `small`.
  const before = await explain(undefined, RC6_DISCOVERY_SQL, [MAX_JOB_ATTEMPTS, 0, ["big"]])
  expect(before.rows).toBeGreaterThan(50_000)
  console.log(`[queue-scale] capped pass, tenant at its cap with 50000 due, another with 40: before ${String(before.rows)} rows read, ${await median(undefined, RC6_DISCOVERY_SQL, [MAX_JOB_ATTEMPTS, 0, ["big"]])}; ` +
    `after ${String(plan.rows)} rows read (${[...new Set(plan.nodes)].join(", ")}), ${await median(undefined, UNCAPPED_CANDIDATES_SQL, [["big"], 0, MAX_JOB_ATTEMPTS, null], true)}`)

  const claimed: string[] = []
  for (let round = 0; round < 42; round += 1) {
    const lease = await claimNextJob(db, createWorkerId(), { classes: [0], tenantRunningCap: 6 })
    if (lease !== undefined) claimed.push(lease.id)
  }
  // The first 6 of `small`; after that it is at the limit too, and both tenants alternate by rank.
  expect(claimed.slice(0, 6)).toEqual(["small_1", "small_2", "small_3", "small_4", "small_5", "small_6"])
  expect(claimed).toHaveLength(42)
  expect(claimed.filter((id) => id.startsWith("big_")).length).toBeGreaterThan(0)
}, 300_000)

/** Earlier statement for the two backlog counts, kept as a control. */
const RC6_BACKLOG_SQL = `SELECT (SELECT count(*)::int FROM (
               SELECT 1 FROM jobs WHERE tenant = $1 AND status = 'queued' AND fair_class <> 1 LIMIT $2::int
             ) AS backlog) AS searchable,
            (SELECT count(*)::int FROM (
               SELECT 1 FROM jobs WHERE tenant = $1 AND status = 'queued' AND fair_class = 1 LIMIT $3::int
             ) AS backlog) AS enrichment`

test("the two backlog counts before a write each read only rows of their own class", async () => {
  await seedHistory()
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, run_after)
       SELECT 'fg_' || n, 'heavy', 'ef_' || n, 'vf_' || n, 'parse', 'queued', n, CASE WHEN n % 7 = 0 THEN 2 ELSE 0 END, 'hsp_' || (n % 500), now()
         FROM generate_series(1, 9999) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, run_after)
       SELECT 'en_' || n, 'heavy', 'ee_' || n, 've_' || n, 'summarize', 'queued', n, 1, 'hsp_' || (n % 500), now() + interval '1 hour'
         FROM generate_series(1, 49999) n`)
  await seeder.query("ANALYZE jobs")
  const params = ["heavy", 10_000, 50_000]
  const counted = (await runInTenantScope("heavy", () => db.query<{ readonly searchable: number; readonly enrichment: number }>(INGEST_BACKLOG_SQL, params))).rows[0]
  expect(counted).toEqual({ searchable: 9999, enrichment: 49999 })
  expect((await runInTenantScope("heavy", () => db.query(RC6_BACKLOG_SQL, params))).rows[0]).toEqual(counted)
  const plan = await explain("heavy", INGEST_BACKLOG_SQL, params)
  expect(plan.sequential, plan.nodes.join(" | ")).toBe(false)
  // The two classes add up to the account's queued jobs: no row is read and then discarded by class.
  expect(plan.rows).toBe(9999 + 49999)
  const before = await explain("heavy", RC6_BACKLOG_SQL, params)
  expect(before.rows).toBeGreaterThan(plan.rows + 40_000)
  console.log(`[queue-scale] backlog counts, 9999 + 49999 queued in 500 Spaces: before ${await median("heavy", RC6_BACKLOG_SQL, params)} (${String(before.rows)} rows read; ${[...new Set(before.nodes)].join(", ")}), ` +
    `after ${await median("heavy", INGEST_BACKLOG_SQL, params)} (${String(plan.rows)} rows read; ${[...new Set(plan.nodes)].join(", ")})`)
  // After a vacuum, as on a backlog that sits still, both counts are index-only.
  await seeder.query("VACUUM (ANALYZE) jobs")
  const vacuumed = await explain("heavy", INGEST_BACKLOG_SQL, params)
  expect(vacuumed.nodes.every((node) => node.startsWith("Index Only Scan")), vacuumed.nodes.join(" | ")).toBe(true)
  console.log(`[queue-scale] after VACUUM: before ${await median("heavy", RC6_BACKLOG_SQL, params)}, after ${await median("heavy", INGEST_BACKLOG_SQL, params)} (${[...new Set(vacuumed.nodes)].join(", ")})`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'lt_' || n, 'light', 'el_' || n, 'vl_' || n, 'parse', 'queued', n, 0, 'lsp' FROM generate_series(1, 20) n`)
  const light = await explain("light", INGEST_BACKLOG_SQL, ["light", 10_000, 50_000])
  expect(light.rows).toBe(20)
}, 300_000)

test("write status for 100 versions reads only its own job rows through an index on a large table", async () => {
  await seedHistory()
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'sq_' || n, 'tenant_' || (n % 5), 'esq_' || n, 'vsq_' || n, (ARRAY['parse','relate','classify','summarize','distill'])[1 + n % 5],
              'queued', n, CASE WHEN n % 5 = 0 THEN 0 ELSE 1 END, 'space_' || (n % 40)
         FROM generate_series(1, 100000) n`)
  // Failed and dead jobs of other tenants: the partial index from migration 0135 holds only these two kinds.
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, dead_reason, fair_rank, fair_class, fair_flow)
       SELECT 'sf_' || n, 'tenant_' || (n % 5), 'esf_' || n, 'vsf_' || n, 'classify', CASE WHEN n % 2 = 0 THEN 'failed' ELSE 'dead' END,
              NULL, n, 1, 'space_' || (n % 40)
         FROM generate_series(1, 10000) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'own_' || n, 'tenant_status', 'eown_' || n, 'vown_' || n, 'summarize', 'queued', n, 1, 'space_status'
         FROM generate_series(1, 50) n`)
  await seeder.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
       SELECT 'ownf_' || n, 'tenant_status', 'eown_' || n, 'vown_' || n, 'classify', 'failed', n, 1, 'space_status'
         FROM generate_series(1, 10) n`)
  await seeder.query("ANALYZE jobs")
  const entries = Array.from({ length: 100 }, (_, index) => `eown_${String(index + 1)}`)
  const versions = Array.from({ length: 100 }, (_, index) => `vown_${String(index + 1)}`)
  const plan = await explain("tenant_status", WRITE_STATUS_JOBS_SQL, ["tenant_status", entries, versions])
  expect(plan.sequential, plan.nodes.join(" | ")).toBe(false)
  expect(plan.nodes.some((node) => node.includes("jobs_version_outcome_ix")), plan.nodes.join(" | ")).toBe(true)
  // Only the 60 own rows are read (50 queued, 10 failed). The branch for unconfigured capabilities uses
  // `jobs_active_stage_uq`, which also holds queued rows, so those 50 are read once more and filtered by status. The
  // count does not depend on the table size.
  expect(plan.rows).toBeLessThanOrEqual(120)
  console.log(`[queue-scale] write status jobs, 100 versions: ${await median("tenant_status", WRITE_STATUS_JOBS_SQL, ["tenant_status", entries, versions])} (${plan.nodes.join(", ")})`)
})
