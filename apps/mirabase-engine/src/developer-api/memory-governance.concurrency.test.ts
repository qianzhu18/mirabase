import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { distillationReply, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import {
  backendPidOf, createLatch, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type Latch, type SharedSchema,
} from "../testing/concurrency.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// Forget and exclusion interleaved with an in-flight distillation. Two engines share one data set; the interleaving is
// confirmed through `pg_stat_activity` or a gate in the model, never by sleeping.

const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const FIRST = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const FORGOTTEN = `做过：${FIRST}`
const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}

let schema: SharedSchema
let api: ApiKeyFixture
let worker: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let poller: Db
let apiPid: number
let workerPid: number
/** When set, the model call blocks here: distillation holds the reply and has no open transaction. */
let modelGate: { readonly entered: Latch; readonly release: Latch } | undefined

const distiller: FactExtractor = {
  configured: true,
  extractFacts: async (prompt: string): Promise<ExtractionResult> => {
    const gate = modelGate
    gate?.entered.release()
    await gate?.release.wait
    return { kind: "generated", json: distillationReply(prompt.replace(/"text":"[^"\\]*\\n/u, "\"text\":\"")) }
  },
}

const fixtureOptions = {
  engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
}

beforeEach(async () => {
  modelGate = undefined
  schema = await openSharedSchema()
  api = await createApiKeyFixture({ ...fixtureOptions, dataDir: schema.dataDir })
  worker = await createApiKeyFixture({ ...fixtureOptions, dataDir: schema.dataDir, provision: false })
  admin = await api.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
  poller = await schema.open()
  apiPid = await backendPidOf(api.engine.db)
  workerPid = await backendPidOf(worker.engine.db)
})

afterEach(async () => {
  await Promise.allSettled([api.close(), worker.close()])
  await schema.dispose()
})

function send(method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(api.appWithEnv(ENV).request(path, {
    method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }))
}

async function ingest(text: string): Promise<string> {
  const response = await send("POST", INGEST, { kind: "text", text })
  expect(response.status).toBe(202)
  return (await response.json() as { entry_id: string }).entry_id
}

async function liveStatements(entryId: string): Promise<readonly string[]> {
  return (await poller.query<{ statement: string }>(
    "SELECT statement FROM facts WHERE strpos(id, $1) = 1 AND status = 'active' ORDER BY statement",
    [`distill:${entryId}:`],
  )).rows.map((row) => row.statement)
}

async function factId(entryId: string, statement: string): Promise<string> {
  const row = (await poller.query<{ id: string }>(
    "SELECT id FROM facts WHERE strpos(id, $1) = 1 AND statement = $2", [`distill:${entryId}:`, statement],
  )).rows[0]
  if (row === undefined) throw new Error(`no fact: ${statement}`)
  return row.id
}

const forget = (id: string): Promise<Response> => send("DELETE", `/v2/memories/${encodeURIComponent(id)}`)

test("forget waits for a distillation that passed the suppression check but has not committed, then removes the statement it wrote", async () => {
  const first = await ingest(`${FIRST}。\n第一篇的第二句。`)
  await processUntilIdle(worker.engine)
  const second = await ingest(`${FIRST}。\n第二篇的第二句。`)
  await processUntilIdle(worker.engine)
  // Make the second entry distill again. The ledger row is left empty: the write locks this row after reading
  // suppressions, so holding it stops the write at "read, not committed".
  await poller.query("UPDATE facts SET status = 'deleted' WHERE strpos(id, $1) = 1", [`distill:${second}:`])
  await poller.query("UPDATE entry_distillations SET fact_ids = '{}', fingerprint = 'stale' WHERE entry_id = $1", [second])
  await poller.query(
    `INSERT INTO jobs (id, tenant, entry_id, version_id, stage)
     SELECT 'job_dst_race', tenant, id, current_version_id, 'distill' FROM entries WHERE id = $1`,
    [second],
  )
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM entry_distillations WHERE entry_id = $1 FOR UPDATE", [second])

  const running = trackSettled(processUntilIdle(worker.engine))
  await waitUntil("提炼停在账本行上", async () => (await lockWaitingPids(poller, [workerPid])).length === 1)
  const forgetting = trackSettled(forget(await factId(first, FORGOTTEN)))
  await waitUntil("遗忘停在压制锁上", async () => (await lockWaitingPids(poller, [apiPid])).length === 1)
  expect(forgetting.settled()).toBe(false)

  await holder.exec("COMMIT")
  await running.promise
  expect((await forgetting.promise).status).toBe(200)
  expect(await liveStatements(first)).toEqual(["要做：第一篇的第二句"])
  expect(await liveStatements(second)).toEqual(["要做：第二篇的第二句"])
})

test("a statement forgotten during the model round trip is not written: the commit reads the suppression", async () => {
  const first = await ingest(`${FIRST}。\n第一篇的第二句。`)
  await processUntilIdle(worker.engine)
  const entered = createLatch()
  const release = createLatch()
  modelGate = { entered, release }
  const second = await ingest(`${FIRST}。\n第二篇的第二句。`)
  const running = trackSettled(processUntilIdle(worker.engine))
  await entered.wait
  expect((await forget(await factId(first, FORGOTTEN))).status).toBe(200)
  release.release()
  await running.promise
  expect(await liveStatements(second)).toEqual(["要做：第二篇的第二句"])
})

test("memory_exclude set during the model round trip: the commit reads the column and writes nothing", async () => {
  const entered = createLatch()
  const release = createLatch()
  modelGate = { entered, release }
  const entryId = await ingest(`${FIRST}。\n第二句。`)
  const running = trackSettled(processUntilIdle(worker.engine))
  await entered.wait
  expect((await send("PATCH", `/v2/entries/${entryId}`, { memory_exclude: true })).status).toBe(200)
  release.release()
  await running.promise
  expect(await liveStatements(entryId)).toEqual([])
  const ledger = await poller.query("SELECT 1 FROM entry_distillations WHERE entry_id = $1 AND tenant = $2", [entryId, TREE_TENANT])
  expect(ledger.rows).toEqual([])
})

test("forget does not wait when distillation holds another Entry's row lock: it returns space_busy and leaves nothing in the transaction", async () => {
  const first = await ingest(`${FIRST}。\n第一篇的第二句。`)
  await processUntilIdle(worker.engine)
  const second = await ingest(`${FIRST}。\n第二篇的第二句。`)
  await processUntilIdle(worker.engine)
  expect(await liveStatements(second)).toContain(FORGOTTEN)
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM entries WHERE id = $1 FOR UPDATE", [second])
  const response = await forget(await factId(first, FORGOTTEN))
  await holder.exec("ROLLBACK")
  expect(response.status).toBe(409)
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("space_busy")
  expect((await poller.query("SELECT 1 FROM fact_suppressions")).rows).toEqual([])
  expect(await liveStatements(first)).toContain(FORGOTTEN)
})

test("a statement rejected during the model round trip is not written back as a candidate: the commit reads the suppression", async () => {
  const writer = await api.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
  const conversation = (session: string, second: string): Promise<Response> => Promise.resolve(api.appWithEnv(ENV).request(INGEST, {
    method: "POST", headers: keyHeaders(writer.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [{ role: "user", content: `${FIRST}。\n${second}。` }] }),
  }))
  expect((await conversation("session-1", "第一批的第二句")).status).toBe(202)
  await processUntilIdle(worker.engine)
  const candidate = (await poller.query<{ id: string }>("SELECT id FROM facts WHERE statement LIKE $1 ORDER BY id LIMIT 1", ["%做过%"])).rows[0]?.id
  if (candidate === undefined) throw new Error("no candidate")
  const entered = createLatch()
  const release = createLatch()
  modelGate = { entered, release }
  const second = await conversation("session-2", "第二批的第二句")
  const { entry_id: secondEntry } = await second.json() as { entry_id: string }
  const running = trackSettled(processUntilIdle(worker.engine))
  await entered.wait
  const rejected = await send("POST", `/v2/memories/${encodeURIComponent(candidate)}/review`, { decision: "reject" })
  expect(rejected.status).toBe(200)
  release.release()
  await running.promise
  const ledger = await poller.query<{ fact_ids: readonly string[] }>("SELECT fact_ids FROM entry_distillations WHERE entry_id = $1 AND tenant = $2", [secondEntry, TREE_TENANT])
  const statements = await poller.query<{ statement: string }>("SELECT statement FROM facts WHERE id = ANY($1::text[])", [[...(ledger.rows[0]?.fact_ids ?? [])]])
  expect(statements.rows.map((row) => row.statement)).toHaveLength(1)
  expect(statements.rows[0]?.statement).not.toContain(FIRST)
})

test("undoing a correction while another write locks the source Entry returns space_busy without waiting and keeps the correction", async () => {
  const entryId = await ingest(`${FIRST}。\n第二句。`)
  await processUntilIdle(worker.engine)
  const other = await ingest(`${FIRST}。\n别的 Entry 的第二句。`)
  await processUntilIdle(worker.engine)
  const id = await factId(entryId, FORGOTTEN)
  const corrected = await send("POST", `/v2/memories/${encodeURIComponent(id)}/correct`, { text: "南郊仓库" })
  const { id: replacement } = await corrected.json() as { id: string }
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT 1 FROM entries WHERE id = $1 FOR UPDATE", [other])
  const response = await send("POST", `/v2/memories/${encodeURIComponent(replacement)}/undo`)
  await holder.exec("ROLLBACK")
  expect(response.status).toBe(409)
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("space_busy")
  expect((await poller.query("SELECT 1 FROM fact_suppressions")).rows.length).toBeGreaterThan(0)
  expect(await liveStatements(entryId)).toEqual(["要做：第二句"])
  expect((await send("POST", `/v2/memories/${encodeURIComponent(replacement)}/undo`)).status).toBe(200)
  expect(await liveStatements(entryId)).toContain(FORGOTTEN)
  expect(await liveStatements(other)).toContain(FORGOTTEN)
})
