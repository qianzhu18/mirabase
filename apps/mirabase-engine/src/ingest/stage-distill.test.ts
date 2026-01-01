import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, FactExtractor } from "../adapters/llm.js"
import { createNoopAnswerProvider, createNoopFactExtractor } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry, updateEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { claimNextJob, createWorkerId, MAX_JOB_ATTEMPTS } from "../jobs/fencing.js"
import {
  promptEvent,
  scriptedClassifier,
  scriptedDistiller,
  textParsers,
  type DistillMode,
  type Recording,
} from "./distill-test-support.js"
import { scheduleEntryDistillation } from "./stage-distill.js"

let root: string | undefined
let engine: Engine | undefined

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

async function start(options: {
  readonly distill?: readonly DistillMode[]
  readonly distiller?: FactExtractor
  readonly classifier?: EventClassifier
  readonly relation?: "personal" | "external"
  readonly env?: Readonly<Record<string, string>>
} = {}): Promise<{ readonly distiller: Recording<FactExtractor>; readonly classifier: Recording<EventClassifier> }> {
  root = mkdtempSync(join(tmpdir(), "mirabase-distill-"))
  const distill = scriptedDistiller(options.distill ?? ["ok"])
  const classify = scriptedClassifier(options.relation)
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_AUTO_SUMMARIZE: "off",
        MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
        MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
        ...options.env,
      },
    },
    {
      parsers: textParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier: options.classifier ?? classify,
      distiller: options.distiller ?? distill,
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  return { distiller: distill, classifier: classify }
}

const FIRST = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const SECOND = "下周一要核对恢复手册的第三步"
const NOTE = `${FIRST}。\n${SECOND}。`

async function write(content: string, key: string, sourceType = "note"): Promise<string> {
  const receipt = await createEntry(
    engine!,
    {
      input: { kind: "content", content },
      source: { source_type: sourceType, tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: key,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

async function rewrite(entryId: string, content: string): Promise<void> {
  const current = await engine!.db.query<{ latest_version_id: string }>(
    "SELECT latest_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  await updateEntry(
    engine!,
    entryId,
    {
      operation: "replace",
      base_version_id: current.rows[0]!.latest_version_id,
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
}

type DistillJob = { status: string; attempts: number; retry_in_seconds: number | null }

async function distillJob(entryId: string): Promise<DistillJob | undefined> {
  const result = await engine!.db.query<DistillJob>(
    `SELECT status, attempts,
            CASE WHEN status = 'queued' THEN extract(epoch FROM run_after - now())::float8 END AS retry_in_seconds
       FROM jobs WHERE entry_id = $1 AND stage = 'distill'
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [entryId],
  )
  return result.rows[0]
}

async function expireBackoff(entryId: string): Promise<void> {
  await engine!.db.query(
    "UPDATE jobs SET run_after = now() WHERE entry_id = $1 AND status = 'queued' AND stage IN ('classify', 'distill')",
    [entryId],
  )
}

type FactRow = { id: string; tenant: string; status: string; kind: string }

async function distilledFacts(entryId: string): Promise<readonly FactRow[]> {
  const result = await engine!.db.query<FactRow>(
    "SELECT id, tenant, status, kind FROM facts WHERE strpos(id, $1) = 1 ORDER BY id",
    [`distill:${entryId}:`],
  )
  return result.rows
}

async function relationCount(entryId: string): Promise<number> {
  const result = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM episode_relations WHERE strpos(subject_fact_id, $1) = 1",
    [`distill:${entryId}:`],
  )
  return result.rows[0]?.count ?? 0
}

test("after publish a distill job is queued: classification runs first, distillation calls the model once with the attribution, facts and relations are stored in the entry's own tenant, and the result and usage are recorded", async () => {
  const { distiller, classifier: classify } = await start()
  const entryId = await write(NOTE, "distill-happy")
  await processUntilIdle(engine!)

  expect(classify.prompts).toHaveLength(1)
  expect(distiller.prompts).toHaveLength(1)
  expect(promptEvent(distiller.prompts[0]!)).toMatchObject({ id: entryId, attribution: { userRelation: "personal" } })

  const facts = await distilledFacts(entryId)
  expect(facts.map((fact) => [fact.id, fact.status, fact.kind])).toEqual([
    [`distill:${entryId}:fact_a_${FIRST}`, "active", "experience"],
    [`distill:${entryId}:fact_b_${SECOND}`, "active", "task"],
  ])
  const entry = await engine!.db.query<{ tenant: string; current_version_id: string }>(
    "SELECT tenant, current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  expect(new Set(facts.map((fact) => fact.tenant))).toEqual(new Set([entry.rows[0]!.tenant]))
  expect(await relationCount(entryId)).toBe(1)

  const ledger = await engine!.db.query<{ version_id: string; fact_ids: string[] }>(
    "SELECT version_id, fact_ids FROM entry_distillations WHERE entry_id = $1",
    [entryId],
  )
  expect(ledger.rows).toEqual([{
    version_id: entry.rows[0]!.current_version_id,
    fact_ids: [`distill:${entryId}:fact_a_${FIRST}`, `distill:${entryId}:fact_b_${SECOND}`],
  }])
  const usage = await engine!.db.query<{ tenant: string; stage: string; model_calls: number; estimated_tokens: number; prompt_chars: number; completion_chars: number }>(
    "SELECT tenant, stage, model_calls, estimated_tokens, prompt_chars, completion_chars FROM llm_usage_events",
  )
  expect(usage.rows).toHaveLength(1)
  const row = usage.rows[0]!
  expect(row).toMatchObject({ tenant: entry.rows[0]!.tenant, stage: "distill", model_calls: 1 })
  expect(row.prompt_chars).toBeGreaterThan(distiller.prompts[0]!.length)
  expect(row.estimated_tokens).toBe(Math.ceil((row.prompt_chars + row.completion_chars) / 2))
  expect((await distillJob(entryId))?.status).toBe("done")
})

test("a new version with unchanged text does not call the model and keeps the facts", async () => {
  const { distiller } = await start()
  const entryId = await write(NOTE, "distill-unchanged")
  await processUntilIdle(engine!)
  await rewrite(entryId, NOTE)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(1)
  expect((await distilledFacts(entryId)).map((fact) => fact.status)).toEqual(["active", "active"])
})

test("external material (consumed / external) does not call the distillation model", async () => {
  const { distiller } = await start({ relation: "external" })
  const entryId = await write(NOTE, "distill-external")
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(0)
  expect(await distilledFacts(entryId)).toEqual([])
  expect((await distillJob(entryId))?.status).toBe("done")
})

test("side stage skip rules: fragment notes, bare links and owner note mirrors do not call the distillation model", async () => {
  const { distiller } = await start()
  await write("好的", "distill-short")
  await write("https://mp.weixin.qq.com/s/AbCdEf", "distill-url", "web")
  await write(NOTE, "distill-mirror", "user_note")
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(0)
})

test("while classification is still queued distillation waits without calling the model, then runs after it", async () => {
  const { distiller } = await start({ env: { MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "3600" } })
  const entryId = await write(NOTE, "distill-await")
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(0)
  const waiting = await engine!.db.query<{ distill_after: number; classify_after: number }>(
    `SELECT extract(epoch FROM d.run_after - now())::float8 AS distill_after,
            extract(epoch FROM c.run_after - now())::float8 AS classify_after
       FROM jobs d JOIN jobs c ON c.entry_id = d.entry_id AND c.stage = 'classify' AND c.status = 'queued'
      WHERE d.entry_id = $1 AND d.stage = 'distill' AND d.status = 'queued'`,
    [entryId],
  )
  expect(waiting.rows).toHaveLength(1)
  expect(waiting.rows[0]!.distill_after).toBeGreaterThan(waiting.rows[0]!.classify_after)

  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(1)
  expect(await distilledFacts(entryId)).toHaveLength(2)
})

test("after one model failure the job is rescheduled with minute-level backoff and the next run succeeds; a transport failure records no usage", async () => {
  const { distiller } = await start({ distill: ["fail", "ok"] })
  const entryId = await write(NOTE, "distill-retry")
  await processUntilIdle(engine!)
  const failed = await distillJob(entryId)
  expect(failed).toMatchObject({ status: "queued", attempts: 1 })
  expect(failed!.retry_in_seconds).toBeGreaterThan(30)
  expect(await distilledFacts(entryId)).toEqual([])

  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(2)
  expect(await distilledFacts(entryId)).toHaveLength(2)
  const usage = await engine!.db.query<{ count: number }>("SELECT count(*)::int AS count FROM llm_usage_events")
  expect(usage.rows[0]?.count).toBe(1)
})

test("repeated failure is bounded: the job ends as failed and the content stays published", async () => {
  const { distiller } = await start({ distill: ["fail"] })
  const entryId = await write(NOTE, "distill-bounded")
  for (let round = 0; round < MAX_JOB_ATTEMPTS + 2; round += 1) {
    await processUntilIdle(engine!)
    await expireBackoff(entryId)
  }
  expect(distiller.prompts).toHaveLength(MAX_JOB_ATTEMPTS)
  expect((await distillJob(entryId))?.status).toBe("failed")
  const version = await engine!.db.query<{ status: string }>(
    "SELECT v.status FROM versions v JOIN entries e ON e.current_version_id = v.id WHERE e.id = $1",
    [entryId],
  )
  expect(version.rows[0]?.status).toBe("published")
})

test("an upstream 429 takes the rate limit path, consumes no attempts and waits at least one quota window", async () => {
  await start({ distill: ["rate_limited", "ok"] })
  const entryId = await write(NOTE, "distill-429")
  await processUntilIdle(engine!)
  const job = await distillJob(entryId)
  expect(job).toMatchObject({ status: "queued", attempts: 0 })
  expect(job!.retry_in_seconds).toBeGreaterThan(60)
  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(await distilledFacts(entryId)).toHaveLength(2)
})

test("an unreadable reply still records usage, is retried with backoff, and its raw text does not enter jobs.error", async () => {
  await start({ distill: ["malformed", "ok"] })
  const entryId = await write(NOTE, "distill-malformed")
  await processUntilIdle(engine!)
  const job = await engine!.db.query<{ status: string; attempts: number; error: string | null }>(
    "SELECT status, attempts, error FROM jobs WHERE entry_id = $1 AND stage = 'distill'",
    [entryId],
  )
  expect(job.rows[0]).toMatchObject({ status: "queued", attempts: 1 })
  expect(job.rows[0]?.error ?? "").not.toContain("memoryFacts")
  const usage = await engine!.db.query<{ model_calls: number }>("SELECT model_calls FROM llm_usage_events")
  expect(usage.rows).toEqual([{ model_calls: 1 }])
  await expireBackoff(entryId)
  await processUntilIdle(engine!)
  expect(await distilledFacts(entryId)).toHaveLength(2)
})

test("with the switch off publish queues no distill job and queued ones do not call the model", async () => {
  const { distiller } = await start({ env: { MIRABASE_AUTO_DISTILL: "off" } })
  const entryId = await write(NOTE, "distill-off")
  await processUntilIdle(engine!)
  expect(await distillJob(entryId)).toBeUndefined()

  const current = await engine!.db.query<{ tenant: string; current_version_id: string }>(
    "SELECT tenant, current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  await engine!.db.transaction((tx) => scheduleEntryDistillation(tx, {
    tenant: current.rows[0]!.tenant, entryId, versionId: current.rows[0]!.current_version_id,
    delaySeconds: 0, spacingSeconds: 0,
  }))
  await processUntilIdle(engine!)
  expect((await distillJob(entryId))?.status).toBe("done")
  expect(distiller.prompts).toHaveLength(0)
  expect(await distilledFacts(entryId)).toEqual([])
})

test("without a distillation model publish queues no distill job", async () => {
  await start({ distiller: createNoopFactExtractor() })
  const entryId = await write(NOTE, "distill-unconfigured")
  await processUntilIdle(engine!)
  expect(await distillJob(entryId)).toBeUndefined()
})

test("an entry has one active distill job: scheduling again repoints it, and a direct second insert hits the unique index", async () => {
  await start({ env: { MIRABASE_AUTO_DISTILL: "off" } })
  const entryId = await write(NOTE, "distill-one-active")
  await processUntilIdle(engine!)
  const current = await engine!.db.query<{ tenant: string; current_version_id: string }>(
    "SELECT tenant, current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  const { tenant, current_version_id: versionId } = current.rows[0]!
  for (const key of ["first", "second"]) {
    await engine!.db.transaction((tx) => scheduleEntryDistillation(tx, {
      tenant, entryId, versionId, delaySeconds: 600, spacingSeconds: 0, rescheduleKey: key,
    }))
  }
  const active = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM jobs WHERE entry_id = $1 AND stage = 'distill' AND status = 'queued'",
    [entryId],
  )
  expect(active.rows[0]?.count).toBe(1)
  await expect(engine!.db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status)
     VALUES ('job_distill_dup', $1, $2, $3, 'distill', 'queued')`,
    [tenant, entryId, versionId],
  )).rejects.toMatchObject({ code: "23505" })
})

test("concurrency cap: when running distill jobs reach the cap no more are claimed, while other stages proceed", async () => {
  await start({ env: { MIRABASE_AUTO_DISTILL: "off" } })
  const first = await write(NOTE, "distill-cap-1")
  const second = await write(`${NOTE}\n第二条。`, "distill-cap-2")
  await processUntilIdle(engine!)
  const rows = await engine!.db.query<{ id: string; tenant: string; current_version_id: string }>(
    "SELECT id, tenant, current_version_id FROM entries WHERE id = ANY($1::text[]) ORDER BY created_at",
    [[first, second]],
  )
  for (const row of rows.rows) {
    await engine!.db.transaction((tx) => scheduleEntryDistillation(tx, {
      tenant: row.tenant, entryId: row.id, versionId: row.current_version_id, delaySeconds: 0, spacingSeconds: 0,
    }))
  }
  const claimed = await claimNextJob(engine!.db, createWorkerId(), { distillConcurrency: 1 })
  expect(claimed?.stage).toBe("distill")
  expect(await claimNextJob(engine!.db, createWorkerId(), { distillConcurrency: 1 })).toBeUndefined()
  await engine!.db.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ('job_relate_cap', $1, $2, $3, 'relate')`,
    [rows.rows[0]!.tenant, first, rows.rows[0]!.current_version_id],
  )
  expect((await claimNextJob(engine!.db, createWorkerId(), { distillConcurrency: 1 }))?.stage).toBe("relate")
  expect((await claimNextJob(engine!.db, createWorkerId(), { distillConcurrency: 2 }))?.stage).toBe("distill")
})

test("per-tenant rate: consecutive distill jobs of one tenant are spaced by the interval, and repointing never moves a queued job earlier", async () => {
  await start({ env: { MIRABASE_AUTO_DISTILL: "off" } })
  const ids = [
    await write(NOTE, "distill-rate-1"),
    await write(`${NOTE}\n二。`, "distill-rate-2"),
    await write(`${NOTE}\n三。`, "distill-rate-3"),
  ]
  await processUntilIdle(engine!)
  const rows = await engine!.db.query<{ id: string; tenant: string; current_version_id: string }>(
    "SELECT id, tenant, current_version_id FROM entries WHERE id = ANY($1::text[])",
    [ids],
  )
  const byId = new Map(rows.rows.map((row) => [row.id, row]))
  const schedule = (entryId: string) => {
    const row = byId.get(entryId)!
    return engine!.db.transaction((tx) => scheduleEntryDistillation(tx, {
      tenant: row.tenant, entryId, versionId: row.current_version_id, delaySeconds: 0, spacingSeconds: 60,
    }))
  }
  for (const entryId of ids) await schedule(entryId)
  const offsets = async (): Promise<readonly number[]> => {
    const result = await engine!.db.query<{ offset: number }>(
      `SELECT round(extract(epoch FROM run_after - now()))::int AS offset
         FROM jobs WHERE stage = 'distill' AND status = 'queued' AND entry_id = ANY($1::text[])
        ORDER BY array_position($1::text[], entry_id)`,
      [ids],
    )
    return result.rows.map((row) => row.offset)
  }
  const spaced = await offsets()
  expect(spaced[0]).toBeLessThanOrEqual(1)
  expect(spaced[1]! - spaced[0]!).toBeGreaterThanOrEqual(59)
  expect(spaced[2]! - spaced[1]!).toBeGreaterThanOrEqual(59)
  // Publishing the third again: repointing only pushes it later, never ahead of its original position.
  await schedule(ids[2]!)
  expect((await offsets())[2]).toBeGreaterThanOrEqual(spaced[2]!)
})

// Version 1 is classified as the user's own writing, then the text is replaced with external material. If
// classification of version 2 keeps failing, distillation must not use the old attribution, which would store external
// text as the user's facts.
test("when reclassification fails the old version's personal attribution does not count: the new text does not call the distillation model and stores no facts", async () => {
  const personal = scriptedClassifier("personal")
  let classifyCalls = 0
  const classifier: EventClassifier = {
    configured: true,
    classifyEvents: (prompt) => {
      classifyCalls += 1
      return classifyCalls === 1
        ? personal.classifyEvents(prompt)
        : Promise.resolve({ kind: "failed", reason: "llm status 503" })
    },
  }
  const { distiller } = await start({ classifier })
  const entryId = await write(NOTE, "distill-stale-attribution")
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(1)
  expect(await distilledFacts(entryId)).toHaveLength(2)

  await rewrite(entryId, "转载：某券商研报称下季度消费电子出货量回升。\n分析师建议关注上游元器件。")
  for (let round = 0; round < MAX_JOB_ATTEMPTS + 3; round += 1) {
    await processUntilIdle(engine!)
    await expireBackoff(entryId)
  }
  const classify = await engine!.db.query<{ status: string }>(
    "SELECT status FROM jobs WHERE entry_id = $1 AND stage = 'classify' ORDER BY created_at DESC, id DESC LIMIT 1",
    [entryId],
  )
  expect(classify.rows[0]?.status).toBe("failed")
  expect(distiller.prompts).toHaveLength(1)
  expect((await distilledFacts(entryId)).filter((fact) => fact.status === "active")).toEqual([])
  expect((await distillJob(entryId))?.status).toBe("done")
})
