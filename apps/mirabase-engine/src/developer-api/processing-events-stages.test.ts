import { randomUUID } from "node:crypto"

import { runInTenantScope } from "@mirabase/database"
import { afterEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { scriptedClassifier, scriptedDistiller, textParsers } from "../ingest/distill-test-support.js"
import { finishSideStageJob } from "../ingest/side-stage-finish.js"
import type { JobRow } from "../ingest/job-row.js"
import { LeaseTokenSchema, WorkerIdSchema, type JobStage } from "../jobs/types.js"
import type { InsightProvider } from "../adapters/llm.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// `processed` must also be written when the last stage to finish is classify, summarize or distill: side stage jobs
// settle through `finishSideStageJob`, not `commitFencedJob`.
// The real pipeline runs with model stubs and zero delays; only the stage under test is delayed, so it finishes last
// through its own settle path.

const SPACE = `/v2/spaces/${TREE_SPACE}`
const ENV = {
  ...FILE_ENV, MIRABASE_DEVELOPER_PROCESSING_EVENTS: "on",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL: "on",
} as const

const summarizer: InsightProvider = {
  configured: true,
  generateInsight: () => Promise.resolve({ kind: "generated", text: "A summary of the note." }),
}

let fixture: ApiKeyFixture | undefined

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

const DELAY_ENV: Readonly<Record<string, string>> = {
  classify: "MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS", summarize: "MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS", distill: "MIRABASE_AUTO_DISTILL_DELAY_SECONDS",
}

/** `last`: this stage is delayed by one hour and the others by 0, so it is due last. */
async function open(last?: string, events: "on" | "off" = "on"): Promise<{ readonly fixture: ApiKeyFixture; readonly token: string }> {
  const delayed = last === "all" ? Object.values(DELAY_ENV) : last === undefined ? [] : [DELAY_ENV[last] ?? ""]
  fixture = await createApiKeyFixture({
    engineEnv: { ...ENV, MIRABASE_DEVELOPER_PROCESSING_EVENTS: events, ...Object.fromEntries(delayed.map((name) => [name, "3600"])) }, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier("personal"),
    engineOverrides: { distiller: scriptedDistiller(["ok"]), summarizer },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const key = await fixture.seedKey({ principalId: "principal-alice" })
  return { fixture, token: key.token }
}

async function get(f: ApiKeyFixture, token: string, path: string): Promise<Json> {
  const response = await f.appWithEnv(ENV).request(path, { headers: keyHeaders(token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Json
}

async function eventsOf(f: ApiKeyFixture, token: string, versionId: string): Promise<readonly string[]> {
  const head = (await get(f, token, `${SPACE}/changes`))["cursor"] as string
  const page = await get(f, token, `${SPACE}/changes?cursor=${head.replace(/\.\d+$/u, ".0")}&ops=searchable,processed,processing_failed`)
  return (page["data"] as Json[]).filter((event) => event["version_id"] === versionId).map((event) => String(event["op"]))
}

/** Long enough: summarize calls the model only for long text. */
function body(marker: string): string {
  return Array.from({ length: 14 }, (_, i) => `第 ${String(i + 1)} 条记录：周六把备份磁带搬去了北郊仓库，${marker}`).join("。\n")
}

// Since the developer API queues no classify job (`autoClassifyEnabled`), so only summarize and distill can be last.
describe.each(["summarize", "distill"] as const)("%s finishes last through the real settle path", (stage) => {
  test("earlier stages do not write processed; the last one writes it once, after searchable", async () => {
    const { fixture: f, token } = await open(stage)
    const client = fileClient(f.appWithEnv(ENV), () => token)
    const write = await client.write(`/stages/${stage}.md`, body(stage))
    // The other stages have zero delay and finish first; this one is due in an hour.
    await processUntilIdle(f.engine)
    const held = await f.admin.query<{ readonly status: string }>(
      "SELECT status FROM jobs WHERE entry_id = $1 AND stage = $2", [write.entry.id, stage],
    )
    expect(held.rows.map((row) => row.status)).toEqual(["queued"])
    expect(await eventsOf(f, token, write.version_id)).toEqual(["searchable"])
    expect((await get(f, token, `/v2/versions/${write.version_id}/status`))["state"]).toBe("searchable")

    await f.admin.query("UPDATE jobs SET run_after = now() WHERE entry_id = $1 AND stage = $2 AND status = 'queued'", [write.entry.id, stage])
    await processUntilIdle(f.engine)
    const done = await f.admin.query<{ readonly status: string }>(
      "SELECT status FROM jobs WHERE entry_id = $1 AND stage IN ('relate', 'classify', 'summarize', 'distill') AND status IN ('queued', 'running')",
      [write.entry.id],
    )
    expect(done.rows).toEqual([])
    expect(await eventsOf(f, token, write.version_id)).toEqual(["searchable", "processed"])
    expect((await get(f, token, `/v2/versions/${write.version_id}/status`))).toMatchObject({ state: "processed", terminal: true })
  })
})

test("a last stage finished directly through finishSideStageJob also writes processed", async () => {
  const { fixture: f, token } = await open()
  const client = fileClient(f.appWithEnv(ENV), () => token)
  const write = await client.write("/probe/a.md", "# Probe\n\nside stage finishing last.\n")
  const leaseToken = LeaseTokenSchema.parse(randomUUID())
  const workerId = WorkerIdSchema.parse(randomUUID())
  const jobId = `job_probe_${randomUUID().slice(0, 8)}`
  await f.admin.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow, lease_token, worker_id, lease_expires_at, claim_sequence)
     VALUES ($1, $2, $3, $4, 'summarize', 'running', 1, 1, $5, $6, $7, now() + interval '10 minutes', 1)`,
    [jobId, TREE_TENANT, write.entry.id, write.version_id, TREE_SPACE, leaseToken, workerId],
  )
  await f.admin.query(
    `INSERT INTO job_runs (id, job_id, attempt, lease_token, worker_id, status, lease_expires_at)
     VALUES ($1, $2, 1, $1, $3, 'running', now() + interval '10 minutes')`,
    [leaseToken, jobId, workerId],
  )
  // Finish the other follow-up jobs by removing the queued ones, so they do not write as well.
  await f.admin.query("DELETE FROM jobs WHERE entry_id = $1 AND stage IN ('classify', 'summarize', 'distill', 'relate') AND id <> $2 AND status = 'queued'", [write.entry.id, jobId])
  await processUntilIdle(f.engine)
  expect(await eventsOf(f, token, write.version_id)).toEqual(["searchable"])
  const stage: JobStage = "summarize"
  const job: JobRow = {
    id: jobId, tenant: TREE_TENANT, entryId: write.entry.id, versionId: write.version_id, entry_id: write.entry.id,
    version_id: write.version_id, stage, attempts: 0, claimSequence: 1, leaseToken, workerId,
  }
  await runInTenantScope(TREE_TENANT, () => f.engine.db.transaction((tx) => finishSideStageJob(tx, job, undefined)))
  expect(await eventsOf(f, token, write.version_id)).toEqual(["searchable", "processed"])
  expect((await get(f, token, `/v2/versions/${write.version_id}/status`))["state"]).toBe("processed")
})

// The moved marker and "a later success clears the failure" must hold whether or not processing events are on. Only the
// events depend on the flag.
test.each(["on", "off"] as const)("processing events %s: a queued summarize moved to a newer version reports skipped for the old version; a classify that later succeeds no longer reports failed", async (events) => {
  const { fixture: f, token } = await open("all", events)
  const client = fileClient(f.appWithEnv(ENV), () => token)
  const first = await client.write("/moved/a.md", body("first"))
  // Side stages of the first version are an hour away, so only the main chain runs. Writing the second version moves
  // summarize, classify and distill to it.
  await processUntilIdle(f.engine)
  const second = await client.write("/moved/a.md", body("second"))
  // Publishing the second version moves the three queued stages to it in the same transaction.
  await processUntilIdle(f.engine)
  const moved = await f.admin.query<{ readonly stage: string; readonly version_id: string; readonly moved_from_version_id: string | null }>(
    "SELECT stage, version_id, moved_from_version_id FROM jobs WHERE entry_id = $1 AND stage IN ('classify', 'summarize', 'distill') ORDER BY stage",
    [first.entry.id],
  )
  expect(moved.rows.every((row) => row.version_id === second.version_id && row.moved_from_version_id === first.version_id)).toBe(true)
  const old = await get(f, token, `/v2/versions/${first.version_id}/status`)
  // No classify job was queued for either version, so classification reads as
  // never needed (`succeeded`), not as moved.
  expect(moved.rows.map((row) => row.stage)).toEqual(["distill", "summarize"])
  expect(old).toMatchObject({ state: "processed", is_current: false, enrichments: { classification: "succeeded", summary: "skipped" } })
  if (events === "on") expect(await eventsOf(f, token, first.version_id)).toEqual(["searchable", "processed"])

  // The second version's classify fails for good and later succeeds through backfill. On success the failed row is
  // cleared, flag on or off, and the status no longer reports failed.
  await f.admin.query("UPDATE jobs SET run_after = now() WHERE entry_id = $1", [first.entry.id])
  await processUntilIdle(f.engine)
  await f.admin.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, attempts, error, fair_rank, fair_class, fair_flow)
     VALUES ('job_cls_failed_before', $1, $2, $3, 'classify', 'failed', 3, 'llm status 503', 1, 1, $4)`,
    [TREE_TENANT, first.entry.id, second.version_id, TREE_SPACE],
  )
  expect((await get(f, token, `/v2/versions/${second.version_id}/status`))).toMatchObject({ degraded: true, enrichments: { classification: "failed" } })
  await f.admin.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, fair_rank, fair_class, fair_flow)
     VALUES ('job_cls_rerun', $1, $2, $3, 'classify', 2, 1, $4)`,
    [TREE_TENANT, first.entry.id, second.version_id, TREE_SPACE],
  )
  await processUntilIdle(f.engine)
  expect((await get(f, token, `/v2/versions/${second.version_id}/status`))).toMatchObject({
    state: "processed", degraded: false, enrichments: { classification: "succeeded" },
  })
})
