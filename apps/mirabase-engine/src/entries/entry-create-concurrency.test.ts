import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import type { CreateEntryRequest } from "../contract.js"
import type { Db } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { createEntry } from "./entry-create.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

// Check-then-insert races on the write path under real concurrency.
//
// The interleaving is made deterministic by a third connection that takes `LOCK TABLE entries IN EXCLUSIVE MODE`. That
// mode does not block SELECT, only writes, so both write paths read "no existing entry" and then stop at their INSERT
// until the lock is released.

function stubParsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "图片", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "PDF", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: () => Promise.resolve({ content: "record", format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

let schema: SharedSchema
let l0Dir: string
let engineA: Engine
let engineB: Engine
let locker: Db
let poller: Db

async function createConcurrentEngine(): Promise<Engine> {
  const engine = await createEngine(
    { dataDir: schema.dataDir, l0Dir, env: {} },
    {
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html><body>桩</body></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  schema.track(engine.db)
  return engine
}

beforeEach(async () => {
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-race-l0-"))
  engineA = await createConcurrentEngine()
  engineB = await createConcurrentEngine()
  locker = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

async function raceTwoWrites(
  requestA: CreateEntryRequest,
  requestB: CreateEntryRequest,
): Promise<readonly PromiseSettledResult<Awaited<ReturnType<typeof createEntry>>>[]> {
  // The pids must be read before the concurrent writes start: a connection busy with a write cannot answer.
  const pids = [await backendPidOf(engineA.db), await backendPidOf(engineB.db)]
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.exec("LOCK TABLE entries IN EXCLUSIVE MODE")

  const a = trackSettled(createEntry(engineA, requestA, KNOWLEDGE_APPEND_AUTHORIZATION))
  const b = trackSettled(createEntry(engineB, requestB, KNOWLEDGE_APPEND_AUTHORIZATION))
  // The condition is "both wait on some lock", not "both wait on entries": one of them may wait on the dedupe advisory
  // lock instead.
  await waitUntil("两条写路径都进入锁等待", async () =>
    (await lockWaitingPids(poller, pids)).length === pids.length)

  await locker.exec("COMMIT")
  return Promise.allSettled([a.promise, b.promise])
}

async function entryCount(): Promise<number> {
  const rows = await poller.query<{ readonly count: number }>("SELECT count(*)::int AS count FROM entries")
  return rows.rows[0]?.count ?? -1
}

test("concurrent writes with the same idempotency key: the later commit returns the same entry", async () => {
  // Dedupe is off so the case exercises only the idempotency key path; with dedupe on its own serialization would
  // separate the two writes first.
  const request: CreateEntryRequest = {
    input: { kind: "content", content: "同一个幂等键的并发写" },
    idempotency_key: "idem-race",
    options: { dedupe: false },
  }
  const results = await raceTwoWrites(request, request)

  const rejected = results.filter((result) => result.status === "rejected")
  expect(rejected.map((result) => String(result.reason))).toEqual([])
  const ids = results.map((result) => (result.status === "fulfilled" ? result.value.entry_id : undefined))
  expect(ids[0]).toBe(ids[1])
  expect(await entryCount()).toBe(1)
})

test("concurrent writes with the same idempotency key and different content: the later commit gets 409", async () => {
  const results = await raceTwoWrites(
    {
      input: { kind: "content", content: "先到的内容" },
      idempotency_key: "idem-race-conflict",
      options: { dedupe: false },
    },
    {
      input: { kind: "content", content: "后到的内容" },
      idempotency_key: "idem-race-conflict",
      options: { dedupe: false },
    },
  )

  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
  const failure = results.find((result) => result.status === "rejected")
  expect(failure?.reason).toBeInstanceOf(EngineError)
  expect(failure?.reason).toMatchObject({ status: 409, code: "conflict" })
  expect(await entryCount()).toBe(1)
})

test("concurrent writes of the same content are still deduplicated into one entry", async () => {
  const request: CreateEntryRequest = {
    input: { kind: "content", content: "一模一样的一份内容" },
  }
  const results = await raceTwoWrites(request, request)

  const rejected = results.filter((result) => result.status === "rejected")
  expect(rejected.map((result) => String(result.reason))).toEqual([])
  const receipts = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
  expect(receipts[0]?.entry_id).toBe(receipts[1]?.entry_id)
  expect(receipts.filter((receipt) => receipt.deduped === true)).toHaveLength(1)
  expect(await entryCount()).toBe(1)
})
