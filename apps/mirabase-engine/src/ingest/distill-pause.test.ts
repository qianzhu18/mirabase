import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, FactExtractor } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { readTenantDistillPause, writeTenantDistillPause } from "./distill-pause.js"
import { scriptedClassifier, scriptedDistiller, textParsers, type Recording } from "./distill-test-support.js"
import { resetDistillationForMove, scheduleDistillAfterPublish, scheduleEntryDistillation } from "./stage-distill.js"

let root: string | undefined
let engine: Engine | undefined

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

async function start(extraEnv: Readonly<Record<string, string>> = {}): Promise<{ readonly distiller: Recording<FactExtractor>; readonly classifier: Recording<EventClassifier> }> {
  root = mkdtempSync(join(tmpdir(), "mirabase-distill-pause-"))
  const distiller = scriptedDistiller(["ok"])
  const classifier = scriptedClassifier("personal")
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_AUTO_SUMMARIZE: "off",
        MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
        MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
        ...extraEnv,
      },
    },
    {
      parsers: textParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier,
      distiller,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  return { distiller, classifier }
}

const NOTE = "周六上午我把旧机房的备份磁带搬去了北郊仓库。\n下周一要核对恢复手册的第三步。"

async function write(content: string, key: string): Promise<string> {
  const receipt = await createEntry(
    engine!,
    {
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: key,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

async function distillJob(entryId: string): Promise<{ status: string } | undefined> {
  const result = await engine!.db.query<{ status: string }>(
    "SELECT status FROM jobs WHERE entry_id = $1 AND stage = 'distill' ORDER BY created_at DESC, id DESC LIMIT 1",
    [entryId],
  )
  return result.rows[0]
}

async function usageRows(): Promise<number> {
  const result = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM llm_usage_events WHERE stage = 'distill'",
  )
  return result.rows[0]?.count ?? 0
}

/** Returns the ISO text of the database clock `seconds` from now. */
async function dbTimeIn(seconds: number): Promise<string> {
  const result = await engine!.db.query<{ at: string }>(
    "SELECT to_char((now() + make_interval(secs => $1)) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS at",
    [seconds],
  )
  return result.rows[0]!.at
}

type DistillJobTiming = {
  readonly id: string
  readonly attempts: number
  /** `run_after` minus `paused_until`, in seconds. */
  readonly offset: number
}

async function queuedDistillJobs(): Promise<readonly DistillJobTiming[]> {
  const result = await engine!.db.query<DistillJobTiming>(
    `SELECT j.id, j.attempts, extract(epoch FROM j.run_after - s.paused_until)::float8 AS offset
       FROM jobs j JOIN tenant_distill_settings s ON s.tenant = j.tenant
      WHERE j.stage = 'distill' AND j.status = 'queued'
      ORDER BY j.run_after`,
  )
  return result.rows
}

async function distillationRows(entryId: string): Promise<number> {
  const result = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM entry_distillations WHERE entry_id = $1",
    [entryId],
  )
  return result.rows[0]?.count ?? 0
}

/** Makes the pause expire and brings the jobs queued at the expiry time due. */
async function resumeNow(): Promise<void> {
  await engine!.db.query(
    "UPDATE tenant_distill_settings SET paused_until = now() - interval '1 second' WHERE tenant = $1",
    [engine!.tenant],
  )
  await engine!.db.query(
    "UPDATE jobs SET run_after = now() - interval '1 second' WHERE stage = 'distill' AND status = 'queued'",
  )
}

test("publishing during a pause classifies as usual, queues distillation at paused_until without calling the model, and distills after resume", async () => {
  const { distiller, classifier } = await start()
  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))

  const entryId = await write(NOTE, "pause-publish")
  await processUntilIdle(engine!)

  expect(classifier.prompts).toHaveLength(1)
  const deferred = await queuedDistillJobs()
  expect(deferred).toHaveLength(1)
  expect(deferred[0]!.attempts).toBe(0)
  // Not before the pause expires and at most one second after (the enqueue delay rounds up to whole seconds).
  expect(deferred[0]!.offset).toBeGreaterThanOrEqual(0)
  expect(deferred[0]!.offset).toBeLessThanOrEqual(1)
  expect(distiller.prompts).toHaveLength(0)
  expect(await usageRows()).toBe(0)

  await resumeNow()
  await processUntilIdle(engine!)

  expect(distiller.prompts).toHaveLength(1)
  expect(await distillationRows(entryId)).toBe(1)
  expect((await distillJob(entryId))?.status).toBe("done")
  expect(await queuedDistillJobs()).toEqual([])
})

test("several publishes during a pause queue one job per entry, spaced at the per-tenant rate when the pause ends", async () => {
  await start()
  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))

  const first = await write(NOTE, "pause-herd-1")
  await write(`${NOTE}\n第二条。`, "pause-herd-2")
  await write(`${NOTE}\n第三条。`, "pause-herd-3")
  await processUntilIdle(engine!)
  // Publishing the same version again (as a restore from trash does) repoints the queued job instead of adding one.
  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [first],
  )
  await engine!.db.transaction((tx) => scheduleDistillAfterPublish(tx, engine!, {
    tenant: engine!.tenant, entryId: first, versionId: current.rows[0]!.current_version_id,
  }))

  const deferred = await queuedDistillJobs()
  expect(deferred).toHaveLength(3)
  expect(deferred[0]!.offset).toBeGreaterThanOrEqual(0)
  // The default of 120 per hour per tenant is one every 30 seconds; jobs enqueued with the developer API off are spaced at enqueue time.
  expect(deferred[1]!.offset - deferred[0]!.offset).toBeGreaterThanOrEqual(29)
  expect(deferred[2]!.offset - deferred[1]!.offset).toBeGreaterThanOrEqual(29)
})

test("developer API: several publishes during a pause are all released together when it ends", async () => {
  await start({ MIRABASE_DEVELOPER_API: "on" })
  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))
  await write(NOTE, "pause-herd-dev-1")
  await write(`${NOTE}\n第二条。`, "pause-herd-dev-2")
  await write(`${NOTE}\n第三条。`, "pause-herd-dev-3")
  await processUntilIdle(engine!)
  const deferred = await queuedDistillJobs()
  expect(deferred).toHaveLength(3)
  // The developer API does not chain distill jobs per tenant at enqueue time: all three are queued at the pause expiry,
  // and the hourly per-tenant count decides at model-call time which runs first.
  for (const job of deferred) expect(job.offset).toBeGreaterThanOrEqual(0)
  expect(deferred[2]!.offset - deferred[0]!.offset).toBeLessThan(5)
})

test("developer API: the per-tenant distillation count is checked at model-call time, and a job over the hourly limit is rescheduled to when the earliest call turns one hour old", async () => {
  // A tenant without an account row counts as `standard` and uses the paid rate.
  const { distiller } = await start({ MIRABASE_DEVELOPER_API: "on", MIRABASE_DISTILL_PAID_RATE_PER_HOUR: "1" })
  const first = await write(NOTE, "pace-1")
  const second = await write(`${NOTE}\n第二条。`, "pace-2")
  await processUntilIdle(engine!)
  // One per hour: only one of the two calls the model; the other is rescheduled about an hour later without consuming
  // attempts.
  expect(distiller.prompts).toHaveLength(1)
  const queued = await engine!.db.query<{ entry_id: string; wait: number; attempts: number }>(
    `SELECT entry_id, extract(epoch FROM run_after - now())::float8 AS wait, attempts
       FROM jobs WHERE stage = 'distill' AND status = 'queued'`,
  )
  expect(queued.rows).toHaveLength(1)
  expect([first, second]).toContain(queued.rows[0]!.entry_id)
  expect(queued.rows[0]!.wait).toBeGreaterThan(3500)
  expect(queued.rows[0]!.attempts).toBe(0)
})

test("moving to another Space during a pause retires the old conclusions and queues the new distillation at paused_until", async () => {
  const { distiller } = await start()
  const entryId = await write(NOTE, "pause-move")
  await processUntilIdle(engine!)
  expect(await distillationRows(entryId)).toBe(1)

  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))
  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  await engine!.db.transaction((tx) => resetDistillationForMove(tx, engine!, {
    tenant: engine!.tenant, entryId, versionId: current.rows[0]!.current_version_id,
  }))

  expect(await distillationRows(entryId)).toBe(0)
  const deferred = await queuedDistillJobs()
  expect(deferred).toHaveLength(1)
  expect(deferred[0]!.offset).toBeGreaterThanOrEqual(0)
  expect(deferred[0]!.offset).toBeLessThanOrEqual(1)

  await resumeNow()
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(2)
  expect(await distillationRows(entryId)).toBe(1)
})

test("a distillation queued before the pause does not call the model when its turn comes, is rescheduled to paused_until without consuming attempts, and runs after resume", async () => {
  const { distiller } = await start()
  const entryId = await write(NOTE, "pause-queued")
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(1)

  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))
  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  // Enqueues directly to simulate a job already in the queue before the pause took effect.
  await engine!.db.transaction((tx) => scheduleEntryDistillation(tx, {
    tenant: engine!.tenant, entryId, versionId: current.rows[0]!.current_version_id,
    delaySeconds: 0, spacingSeconds: 0, rescheduleKey: "queued-before-pause",
  }))
  await engine!.db.query(
    "DELETE FROM entry_distillations WHERE entry_id = $1",
    [entryId],
  )
  await processUntilIdle(engine!)

  expect(distiller.prompts).toHaveLength(1)
  expect(await usageRows()).toBe(1)
  const deferred = await queuedDistillJobs()
  expect(deferred).toHaveLength(1)
  expect(deferred[0]!.attempts).toBe(0)
  expect(deferred[0]!.offset).toBeGreaterThanOrEqual(0)
  expect(deferred[0]!.offset).toBeLessThanOrEqual(1)

  await resumeNow()
  await processUntilIdle(engine!)

  expect(distiller.prompts).toHaveLength(2)
  expect(await distillationRows(entryId)).toBe(1)
})

test("a pause affects only the paused tenant", async () => {
  const { distiller } = await start()
  const other = withEngineTenant(engine!, "tenant-someone-else")
  await writeTenantDistillPause(other.db, other.tenant, await dbTimeIn(3600))
  expect((await readTenantDistillPause(other.db, other.tenant)).paused).toBe(true)

  await write(NOTE, "pause-other-tenant")
  await processUntilIdle(engine!)

  expect(distiller.prompts).toHaveLength(1)
})

test("distillation resumes automatically once paused_until passes, and clearing it with null resumes it too", async () => {
  const { distiller } = await start()
  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))
  expect((await readTenantDistillPause(engine!.db, engine!.tenant)).paused).toBe(true)

  await engine!.db.query(
    "UPDATE tenant_distill_settings SET paused_until = now() - interval '1 second' WHERE tenant = $1",
    [engine!.tenant],
  )
  expect((await readTenantDistillPause(engine!.db, engine!.tenant)).paused).toBe(false)
  const resumed = await write(NOTE, "pause-resumed")
  await processUntilIdle(engine!)
  expect((await distillJob(resumed))?.status).toBe("done")
  expect(distiller.prompts).toHaveLength(1)

  await writeTenantDistillPause(engine!.db, engine!.tenant, await dbTimeIn(3600))
  await writeTenantDistillPause(engine!.db, engine!.tenant, null)
  await write(`${NOTE}\n再记一条。`, "pause-cleared")
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(2)
})
