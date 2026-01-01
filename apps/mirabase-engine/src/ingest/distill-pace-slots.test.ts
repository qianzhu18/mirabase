import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "../developer-api/tree-test-support.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { scriptedClassifier, scriptedDistiller, textParsers } from "./distill-test-support.js"

let root: string | undefined
let engine: Engine | undefined
let fixture: ApiKeyFixture | undefined

afterEach(async () => {
  await engine?.db.close()
  await fixture?.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  fixture = undefined
  root = undefined
})

async function start(env: Readonly<Record<string, string>>): Promise<ReturnType<typeof scriptedDistiller>> {
  root = mkdtempSync(join(tmpdir(), "mirabase-distill-pace-slots-"))
  const distiller = scriptedDistiller(["ok"])
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_AUTO_SUMMARIZE: "off",
        MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
        MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
        ...env,
      },
    },
    {
      parsers: textParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      classifier: scriptedClassifier("personal"),
      distiller,
      snapshotter: { fetchPageHtml: () => Promise.resolve("<html></html>"), downloadImage: () => Promise.resolve(undefined) },
    },
  )
  return distiller
}

const TOPICS = ["机房", "仓库", "图书馆", "码头", "车站", "花园", "实验室", "厨房", "球场", "剧院", "医院", "邮局"]

async function writeNote(index: number): Promise<void> {
  const topic = TOPICS[index % TOPICS.length]!
  await createEntry(
    engine!,
    {
      input: { kind: "content", content: `第${index}条：周${index % 7}上午我去了${topic}，带了编号 ${1000 + index * 37} 的箱子。\n下周要核对${topic}清单第 ${index + 3} 项。` },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: `pace-slots-${index}`,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
}

async function distillClaims(): Promise<number> {
  return (await engine!.db.query<{ readonly n: number }>(
    "SELECT count(*)::int AS n FROM job_runs r JOIN jobs j ON j.id = r.job_id WHERE j.stage = 'distill'",
  )).rows[0]!.n
}

/** Seconds until each queued distill job is due, in due order. */
async function queuedDistillWaits(): Promise<number[]> {
  return (await engine!.db.query<{ readonly wait: number }>(
    "SELECT extract(epoch FROM run_after - now())::float8 AS wait FROM jobs WHERE stage = 'distill' AND status = 'queued' ORDER BY run_after",
  )).rows.map((row) => row.wait)
}

/**
 * Advances time by `seconds`: shifts the usage ledger and the queued jobs back together (the sliding hour counts by
 * `created_at`, due time is judged by `run_after`).
 */
async function advance(seconds: number): Promise<void> {
  await engine!.db.query("UPDATE llm_usage_events SET created_at = created_at - make_interval(secs => $1)", [seconds])
  await engine!.db.query("UPDATE jobs SET run_after = run_after - make_interval(secs => $1) WHERE status = 'queued'", [seconds])
}

test("developer API: 12 jobs due at once at 3 per hour each book their own slot (1200 seconds apart) and drain in about 2N claims", async () => {
  const N = 12
  const distiller = await start({ MIRABASE_DEVELOPER_API: "on", MIRABASE_DISTILL_PAID_RATE_PER_HOUR: "3" })
  for (let index = 0; index < N; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  // The 3 calls of this hour are used; each of the other 9 is claimed once and books a slot.
  expect(distiller.prompts).toHaveLength(3)
  const waits = await queuedDistillWaits()
  expect(waits).toHaveLength(N - 3)
  expect(waits[0]!).toBeGreaterThan(3500)
  for (let index = 1; index < waits.length; index += 1) expect(waits[index]! - waits[index - 1]!).toBeGreaterThanOrEqual(1199)
  expect(await distillClaims()).toBe(N)

  for (let round = 0; round < 3 * N; round += 1) {
    const next = (await queuedDistillWaits())[0]
    if (next === undefined) break
    if (next > 0) await advance(Math.ceil(next) + 1)
    await processUntilIdle(engine!)
  }
  expect(await queuedDistillWaits()).toEqual([])
  expect(distiller.prompts).toHaveLength(N)
  // 3 + 9 claims that called the model plus 9 first claims that found the hour used up. Occasionally a slot comes due a
  // few milliseconds before the previous hour's call leaves the window and is rebooked once.
  expect(await distillClaims()).toBeLessThanOrEqual(2 * N + 3)
  const attempts = await engine!.db.query<{ readonly attempts: number }>("SELECT max(attempts)::int AS attempts FROM jobs WHERE stage = 'distill'")
  expect(attempts.rows[0]?.attempts).toBe(0)
}, 120_000)

test("developer API: when a slot comes due with capacity free the job calls the model, and the others are not claimed with it", async () => {
  const N = 12
  const distiller = await start({ MIRABASE_DEVELOPER_API: "on", MIRABASE_DISTILL_PAID_RATE_PER_HOUR: "3" })
  await engine!.db.query(
    `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens, created_at)
     SELECT 'seed_' || g, $1, 'distill', 'job_seed_' || g, 1, 10, 10, 10, now() - interval '30 minutes' + make_interval(secs => g)
       FROM generate_series(1, 3) AS g`,
    [engine!.tenant],
  )
  for (let index = 0; index < N; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(0)
  const waits = await queuedDistillWaits()
  expect(waits).toHaveLength(N)
  expect(waits.at(-1)! - waits[0]!).toBeGreaterThan(1199 * (N - 1))
  // Advance to one second before the first slot: in the next 4.5 seconds the three calls turn one hour old in turn
  // (after 1, 2 and 3 seconds).
  await advance(Math.floor(waits[0]!) - 1)
  const claimsBefore = await distillClaims()
  const until = Date.now() + 4_500
  while (Date.now() < until) {
    await processUntilIdle(engine!)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  // Only the job whose slot is due runs.
  expect(distiller.prompts).toHaveLength(1)
  expect((await distillClaims()) - claimsBefore).toBeLessThanOrEqual(2)
}, 60_000)

test.each([
  ["default rate", {}],
  ["explicit rate and concurrency", { MIRABASE_DISTILL_TENANT_RATE_PER_HOUR: "120", MIRABASE_DISTILL_CONCURRENCY: "2" }],
] as const)("%s: jobs are spaced 30 seconds apart per tenant at enqueue time, and the hourly count is not checked when calling the model", async (_line, env) => {
  const distiller = await start(env)
  // 500 calls are already recorded this hour, far above 120.
  await engine!.db.query(
    `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens, created_at)
     SELECT 'seed_' || g, $1, 'distill', 'job_seed_' || g, 1, 10, 10, 10, now() - interval '30 minutes'
       FROM generate_series(1, 500) AS g`,
    [engine!.tenant],
  )
  for (let index = 0; index < 3; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(1)
  // The other two jobs enqueued at publish wait 30 seconds apart (3600 / 120) and are not rescheduled an hour later.
  const waits = await queuedDistillWaits()
  expect(waits).toHaveLength(2)
  expect(waits[0]!).toBeGreaterThan(25)
  expect(waits[1]! - waits[0]!).toBeGreaterThanOrEqual(29)
  for (const wait of waits) expect(wait).toBeLessThan(120)
  for (const wait of [...waits].reverse().slice(0, 1)) await advance(Math.ceil(wait) + 1)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(3)
  expect(await distillClaims()).toBe(3)
}, 60_000)

test("developer API with evidence extraction on: /v2 conversation batches are exempt from the per-tenant rate while text from the same tenant still waits", async () => {
  const env = {
    MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "developer-test-key", MIRABASE_MEMORY_EVIDENCE: "on",
    MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
    MIRABASE_DISTILL_PAID_RATE_PER_HOUR: "1",
  }
  const distiller = scriptedDistiller(["ok"])
  fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const key = await fixture.seedKey({ principalId: "principal-alice" })
  await fixture.admin.query(
    `INSERT INTO llm_usage_events (id, tenant, stage, job_id, model_calls, prompt_chars, completion_chars, estimated_tokens, created_at)
     VALUES ('seed_conv', $1, 'distill', 'job_seed_conv', 1, 10, 10, 10, now() - interval '10 minutes')`,
    [TREE_TENANT],
  )
  const ingest = async (body: unknown): Promise<string> => {
    const response = await fixture!.appWithEnv(env).request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(key.token), body: JSON.stringify(body),
    })
    expect(response.status, await response.clone().text()).toBe(202)
    await processUntilIdle(fixture!.engine)
    return (await response.json() as { entry_id: string }).entry_id
  }
  const conversation = await ingest({
    kind: "conversation", session_id: "pace-1",
    messages: [{ role: "user", content: "I moved to Berlin last spring." }, { role: "assistant", content: "Noted." }],
  })
  expect(distiller.prompts.length).toBeGreaterThan(0)
  const conversationJobs = await fixture.admin.query<{ readonly status: string }>(
    "SELECT status FROM jobs WHERE entry_id = $1 AND stage = 'distill'", [conversation],
  )
  expect(conversationJobs.rows.map((row) => row.status)).toEqual(["done"])

  const calls = distiller.prompts.length
  const text = await ingest({ kind: "text", text: "I live in Berlin and work on Fridays." })
  expect(distiller.prompts).toHaveLength(calls)
  const paced = await fixture.admin.query<{ readonly status: string; readonly wait: number }>(
    "SELECT status, extract(epoch FROM run_after - now())::float8 AS wait FROM jobs WHERE entry_id = $1 AND stage = 'distill'", [text],
  )
  expect(paced.rows).toHaveLength(1)
  expect(paced.rows[0]).toMatchObject({ status: "queued" })
  expect(paced.rows[0]!.wait).toBeGreaterThan(60)
}, 60_000)
