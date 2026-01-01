import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runInTenantScope } from "@mirabase/database"
import { afterEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "../developer-api/api-key-test-support.js"
import { TREE_SPACE } from "../developer-api/tree-test-support.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { releaseDistillSlots } from "./distill-pause.js"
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

const RATE = 6 // 6 per hour: one slot every 600 seconds
const SLOT = 3600 / RATE

async function start(): Promise<ReturnType<typeof scriptedDistiller>> {
  root = mkdtempSync(join(tmpdir(), "mirabase-distill-slot-turns-"))
  const distiller = scriptedDistiller(["ok"])
  engine = await createEngine(
    {
      l0Dir: join(root, "l0"),
      env: {
        MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
        MIRABASE_DEVELOPER_API: "on", MIRABASE_DISTILL_PAID_RATE_PER_HOUR: String(RATE),
      },
    },
    {
      parsers: textParsers(), embedder: createHashEmbedder(), reranker: createNoopReranker(), answerer: createNoopAnswerProvider(),
      classifier: scriptedClassifier("personal"), distiller,
      snapshotter: { fetchPageHtml: () => Promise.resolve("<html></html>"), downloadImage: () => Promise.resolve(undefined) },
    },
  )
  return distiller
}

const TOPICS = ["机房", "仓库", "图书馆", "码头", "车站", "花园", "实验室", "厨房", "球场", "剧院", "医院", "邮局"]

async function writeNote(index: number, space?: string): Promise<string> {
  const topic = TOPICS[index % TOPICS.length]!
  const created = await createEntry(
    engine!,
    {
      input: { kind: "content", content: `第${index}条：周${index % 7}上午我去了${topic}，带了编号 ${1000 + index * 37} 的箱子。\n下周要核对${topic}清单第 ${index + 3} 项。` },
      source: { source_type: "note", tier: "knowledge", ...(space === undefined ? {} : { collection_id: space }) },
      options: { dedupe: false },
      idempotency_key: `slot-turns-${index}`,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return created.entry_id
}

async function addSpace(id: string): Promise<void> {
  await runInTenantScope(engine!.tenant, () => engine!.db.query("INSERT INTO collections (id, tenant, name) VALUES ($1, $2, $1)", [id, engine!.tenant]))
}

type Booked = { readonly entry_id: string; readonly flow: string; readonly wait: number; readonly booked: boolean; readonly parked: boolean; readonly claims: number }

/** Queued distill jobs in due order. */
async function chain(): Promise<readonly Booked[]> {
  return (await runInTenantScope(engine!.tenant, () => engine!.db.query<Booked>(
    `SELECT entry_id, fair_flow AS flow, extract(epoch FROM run_after - now())::float8 AS wait,
            COALESCE(slot_at = run_after, FALSE) AS booked, parked,
            (SELECT count(*)::int FROM job_runs r WHERE r.job_id = jobs.id) AS claims
       FROM jobs WHERE stage = 'distill' AND status = 'queued' ORDER BY run_after`))).rows
}

/** Slot number of a row; slot 1 is the next slot to free up, about an hour away. */
const slotNumber = (rows: readonly Booked[], row: Booked): number => Math.round((row.wait - rows[0]!.wait) / SLOT) + 1

test("the first job of a second Space books the next free slot instead of queueing behind the first Space's whole backlog", async () => {
  const distiller = await start()
  // Space A imports 20 entries: the first 6 use up this hour and the other 14 book one slot each.
  for (let index = 0; index < 20; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(RATE)
  const before = await chain()
  expect(before).toHaveLength(14)
  expect(before.every((row) => row.booked && row.parked)).toBe(true)
  const firstSlot = before[0]!
  await addSpace("col_turns_b")
  const entryB = await writeNote(1000, "col_turns_b")
  await processUntilIdle(engine!)
  const after = await chain()
  expect(after).toHaveLength(15)
  const position = after.findIndex((row) => row.entry_id === entryB)
  expect(position).toBe(0)
  expect(Math.abs(after[0]!.wait - firstSlot.wait)).toBeLessThan(5)
  // The job of Space A that held the first slot gives it up and rebooks at the end of the chain; A's other jobs do not
  // move, and each slot still holds one job.
  expect(after.at(-1)!.entry_id).toBe(firstSlot.entry_id)
  expect(slotNumber(after, after.at(-1)!)).toBe(15)
  expect(after.map((row) => slotNumber(after, row))).toEqual(Array.from({ length: 15 }, (_, index) => index + 1))
  expect(after.slice(1, 14).map((row) => row.entry_id)).toEqual(before.slice(1).map((row) => row.entry_id))
  // Booking takes no extra claims: B's job is claimed once and the job that gave up its slot is not claimed again.
  expect(after[0]!.claims).toBe(1)
  expect(after.at(-1)!.claims).toBe(1)
}, 120_000)

test("two Spaces with backlogs alternate slot by slot, each in arrival order, and then drain one job per slot", async () => {
  const distiller = await start()
  await addSpace("col_turns_b")
  // A enqueues 12 first (6 run, 6 book slots), then B enqueues 6.
  const a: string[] = []
  for (let index = 0; index < 12; index += 1) a.push(await writeNote(index))
  await processUntilIdle(engine!)
  const b: string[] = []
  for (let index = 0; index < 6; index += 1) {
    b.push(await writeNote(2000 + index, "col_turns_b"))
    await processUntilIdle(engine!)
  }
  expect(distiller.prompts).toHaveLength(RATE)
  const rows = await chain()
  expect(rows).toHaveLength(12)
  expect(rows.map((row) => slotNumber(rows, row))).toEqual(Array.from({ length: 12 }, (_, index) => index + 1))
  const letters = rows.map((row) => (row.flow === "col_turns_b" ? "B" : "A")).join("")
  expect(letters).toBe("BABABABABABA")
  expect(rows.filter((row) => row.flow === "col_turns_b").map((row) => row.entry_id)).toEqual(b)
  expect(rows.every((row) => row.claims === 1)).toBe(true)
  const advance = async (seconds: number): Promise<void> => {
    await runInTenantScope(engine!.tenant, async () => {
      await engine!.db.query("UPDATE llm_usage_events SET created_at = created_at - make_interval(secs => $1)", [seconds])
      await engine!.db.query(
        `UPDATE jobs SET run_after = run_after - make_interval(secs => $1), slot_at = slot_at - make_interval(secs => $1)
          WHERE status = 'queued'`, [seconds])
    })
  }
  await advance(Math.ceil(rows[0]!.wait) + 1)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(RATE + 1)
  expect(await chain()).toHaveLength(11)
}, 180_000)

test("Spaces that each book a single slot are served in arrival order", async () => {
  const distiller = await start()
  for (let index = 0; index < RATE; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(RATE)
  const order: string[] = []
  for (let index = 0; index < 4; index += 1) {
    await addSpace(`col_single_${String(index)}`)
    order.push(await writeNote(3000 + index, `col_single_${String(index)}`))
    await processUntilIdle(engine!)
  }
  const rows = await chain()
  expect(rows.map((row) => row.entry_id)).toEqual(order)
  expect(rows.map((row) => slotNumber(rows, row))).toEqual([1, 2, 3, 4])
}, 120_000)

test("a distill job whose time was changed elsewhere is not a slot in the chain and cannot have its time taken", async () => {
  await start()
  for (let index = 0; index < RATE + 3; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  const before = await chain()
  expect(before).toHaveLength(3)
  // An operator delays the first-slot job by 5 seconds: `run_after` changes but `slot_at` does not, so it no longer
  // counts as a slot.
  await runInTenantScope(engine!.tenant, () => engine!.db.query(
    "UPDATE jobs SET run_after = run_after + interval '5 seconds' WHERE entry_id = $1 AND stage = 'distill'", [before[0]!.entry_id]))
  await addSpace("col_turns_b")
  const entryB = await writeNote(4000, "col_turns_b")
  await processUntilIdle(engine!)
  const after = await chain()
  // B takes the second slot, whose Space A still has a third one booked behind it; the delayed job stays where it is.
  const moved = after.find((row) => row.entry_id === before[0]!.entry_id)!
  expect(moved.booked).toBe(false)
  expect(Math.abs(moved.wait - (before[0]!.wait + 5))).toBeLessThan(5)
  const b = after.find((row) => row.entry_id === entryB)!
  expect(Math.abs(b.wait - before[1]!.wait)).toBeLessThan(5)
}, 120_000)

test("after a plan change, slots booked at the old rate are released and judged again at the current rate", async () => {
  const distiller = await start()
  for (let index = 0; index < RATE + 4; index += 1) await writeNote(index)
  await processUntilIdle(engine!)
  expect((await chain()).filter((row) => row.booked)).toHaveLength(4)
  const released = await runInTenantScope(engine!.tenant, () => releaseDistillSlots(engine!.db, engine!.tenant))
  expect(released).toBe(4)
  const rows = await chain()
  expect(rows.every((row) => !row.booked && row.wait <= 0)).toBe(true)
  // Released jobs are still parked rows and are claimed as usual; the hour is still full, so each books a slot again.
  await processUntilIdle(engine!)
  expect(distiller.prompts).toHaveLength(RATE)
  const rebooked = await chain()
  expect(rebooked.filter((row) => row.booked)).toHaveLength(4)
  expect(rebooked.every((row) => row.claims === 2)).toBe(true)
}, 120_000)

test("conversation batches do not use text slots: however many conversations arrive, a text distillation calls the model at its own slot", async () => {
  const PACED = 2
  const env = {
    MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "developer-test-key", MIRABASE_MEMORY_EVIDENCE: "on",
    MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
    MIRABASE_DISTILL_PAID_RATE_PER_HOUR: String(PACED),
  }
  const distiller = scriptedDistiller(["ok"])
  fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  const fx = fixture
  await fx.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const key = await fx.seedKey({ principalId: "principal-alice" })
  const ingest = async (body: unknown): Promise<string> => {
    const response = await fx.appWithEnv(env).request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(key.token), body: JSON.stringify(body),
    })
    expect(response.status, await response.clone().text()).toBe(202)
    await processUntilIdle(fx.engine)
    return (await response.json() as { entry_id: string }).entry_id
  }
  const advance = async (seconds: number): Promise<void> => {
    await fx.admin.query("UPDATE llm_usage_events SET created_at = created_at - make_interval(secs => $1)", [seconds])
    await fx.admin.query(
      "UPDATE jobs SET run_after = run_after - make_interval(secs => $1), slot_at = slot_at - make_interval(secs => $1) WHERE status = 'queued'", [seconds])
  }
  const distillOf = async (entry: string): Promise<{ status: string; wait: number; calls: number }> => (await fx.admin.query<{ status: string; wait: number; calls: number }>(
    `SELECT j.status, extract(epoch FROM j.run_after - now())::float8 AS wait,
            (SELECT count(*)::int FROM llm_usage_events u WHERE u.job_id = j.id) AS calls
       FROM jobs j WHERE j.entry_id = $1 AND j.stage = 'distill'`, [entry])).rows[0]!
  let conversations = 0
  const conversation = async (): Promise<void> => {
    conversations += 1
    const before = distiller.prompts.length
    await ingest({
      kind: "conversation", session_id: `turns-${String(conversations)}`,
      messages: [{ role: "user", content: `I moved to city number ${String(conversations)} last spring.` }, { role: "assistant", content: "Noted." }],
    })
    // Conversation batches do not wait for a slot: they are distilled as soon as written.
    expect(distiller.prompts.length).toBeGreaterThan(before)
  }

  // Hour 0: two conversation batches, then one text, which is distilled immediately.
  await conversation()
  await conversation()
  const first = await ingest({ kind: "text", text: "I live in Berlin and work on Fridays." })
  expect(await distillOf(first)).toMatchObject({ status: "done", calls: 1 })
  // The text entries use up the hour themselves (the second); the third finds it used up and books a slot.
  const second = await ingest({ kind: "text", text: "My sister Ana lives in Porto and visits in June." })
  expect(await distillOf(second)).toMatchObject({ status: "done", calls: 1 })
  const third = await ingest({ kind: "text", text: "I am allergic to peanuts and I avoid shellfish." })
  let state = await distillOf(third)
  expect(state).toMatchObject({ status: "queued", calls: 0 })
  expect(state.wait).toBeGreaterThan(3000)
  // Each simulated hour, two conversation batches arrive before the text job's slot comes due.
  let elapsed = 0
  let reached = false
  for (let hour = 1; hour <= 6 && !reached; hour += 1) {
    state = await distillOf(third)
    const half = Math.max(1, Math.floor(state.wait / 2))
    await advance(half)
    elapsed += half
    await conversation()
    await conversation()
    state = await distillOf(third)
    const rest = Math.ceil(state.wait) + 1
    await advance(rest)
    elapsed += rest
    await processUntilIdle(fx.engine)
    state = await distillOf(third)
    reached = state.calls > 0
  }
  // The model is called at the first slot, about an hour later.
  expect(state).toMatchObject({ status: "done", calls: 1 })
  expect(elapsed).toBeLessThan(3700)
  expect(conversations).toBe(4)
  // Ledger: conversation rows carry `rate_exempt`, text rows do not.
  const ledger = await fx.admin.query<{ exempt: boolean; n: number }>(
    "SELECT rate_exempt AS exempt, count(*)::int AS n FROM llm_usage_events WHERE stage = 'distill' GROUP BY rate_exempt ORDER BY rate_exempt")
  expect(ledger.rows).toEqual([{ exempt: false, n: 3 }, { exempt: true, n: 4 }])
  const busiestHour = await fx.admin.query<{ n: number }>(
    `SELECT max(n)::int AS n FROM (
       SELECT (SELECT count(*) FROM llm_usage_events later
                WHERE later.stage = 'distill' AND NOT later.rate_exempt
                  AND later.created_at >= usage.created_at AND later.created_at < usage.created_at + interval '1 hour') AS n
         FROM llm_usage_events usage WHERE usage.stage = 'distill' AND NOT usage.rate_exempt) AS windows`)
  expect(busiestHour.rows[0]!.n).toBeLessThanOrEqual(PACED)
}, 180_000)
