import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { CreateEntryRequestSchema } from "../contract.js"
import type { Db } from "../db/db.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processOneJob, processUntilIdle, snapshotKey } from "../ingest.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createWorkerId, reclaimExpiredJobs } from "./fencing.js"

// Side effects outside the fence (the version status write of parse, the L0 write of snapshot) must not be performed by
// a worker whose lease has expired. Both tests follow the same sequence: A claims and stalls, the lease expires,
// reclaim requeues the job, B runs to completion, A wakes and continues. The assertions check that the state is still
// what B left, not merely that nothing threw.

const INTEGRATION_TIMEOUT_MS = 20_000

let l0Dir: string
let engine: Engine

function stubParsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ content: `正文 ${url}`, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "图片", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "PDF", format: "text" }),
    parseAudio: () => Promise.resolve({ content: "音频", format: "text" }),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ content: name, format: "text" }),
  }
}

type Gate = {
  readonly started: PromiseWithResolvers<void>
  readonly release: PromiseWithResolvers<void>
}

function newGate(): Gate {
  return { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
}

/**
 * Blocks the caller after the first top-level SQL statement that matches `marker` has run, which stops a worker between
 * two statements.
 *
 * Every method except the replaced `query` is bound to the real instance: a driver may use private fields, and a Proxy
 * as `this` would throw a TypeError.
 *
 * Transaction handles are created inside `transaction` and bypass this wrapper, as intended: only top-level statements
 * are intercepted and fenced writes proceed. That follows from the `Db` contract, not from one driver.
 */
function stallAfterSql(db: Db, marker: string, gate: Gate): Db {
  let tripped = false
  return new Proxy(db, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (typeof value !== "function") return value
      const method = value as (...args: unknown[]) => unknown
      if (property !== "query") return method.bind(target)
      return async (...args: unknown[]): Promise<unknown> => {
        const result = await (method.apply(target, args) as Promise<unknown>)
        const sql = args[0]
        if (!tripped && typeof sql === "string" && sql.includes(marker)) {
          tripped = true
          gate.started.resolve()
          await gate.release.promise
        }
        return result
      }
    },
  })
}

async function latestVersion(entryId: string): Promise<{ readonly id: string; readonly status: string }> {
  const result = await engine.db.query<{ readonly id: string; readonly status: string }>(
    "SELECT id, status FROM versions WHERE entry_id = $1 ORDER BY created_at DESC LIMIT 1",
    [entryId],
  )
  const row = result.rows[0]
  if (row === undefined) throw new TypeError("expected a version row")
  return row
}

async function expireRunningLeases(): Promise<void> {
  await engine.db.query(
    "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE status = 'running'",
  )
}

beforeEach(() => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-stale-fence-"))
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("an expired worker does not move a published version back to processing", async () => {
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
  const gate = newGate()
  const stalled: Engine = { ...engine, db: stallAfterSql(engine.db, "processing_runs", gate) }
  const created = await createEntry(
    engine,
    CreateEntryRequestSchema.parse({
      input: { kind: "content", content: "过期 worker 的状态覆写" },
      source: { source_type: "note" },
    }),
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  const staleWork = processOneJob(stalled, createWorkerId())
  await gate.started.promise

  await expireRunningLeases()
  expect(await reclaimExpiredJobs(engine.db)).toMatchObject({ abandoned: 1, requeued: 1 })
  await processUntilIdle(engine)
  expect((await latestVersion(created.entry_id)).status).toBe("published")

  gate.release.resolve()
  await staleWork
  const final = await engine.db.query<{ readonly status: string; readonly error: string | null }>(
    "SELECT status, error FROM versions WHERE id = $1",
    [(await latestVersion(created.entry_id)).id],
  )
  expect(final.rows).toEqual([{ status: "published", error: null }])
}, INTEGRATION_TIMEOUT_MS)

test("an expired worker does not overwrite the snapshot of the winning worker", async () => {
  // The first fetch blocks and returns version A of the HTML; later fetches return version B at once, so the two
  // snapshots differ and an overwrite is visible.
  const gate = newGate()
  let fetches = 0
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: stubParsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: async () => {
          fetches += 1
          if (fetches > 1) return "<html><body>WINNER-SNAPSHOT</body></html>"
          gate.started.resolve()
          await gate.release.promise
          return "<html><body>STALE-SNAPSHOT</body></html>"
        },
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  const created = await createEntry(
    engine,
    CreateEntryRequestSchema.parse({
      input: { kind: "url", url: "https://example.com/snapshot-race" },
      source: { source_type: "web" },
    }),
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  const staleWork = processUntilIdle(engine)
  await gate.started.promise

  await expireRunningLeases()
  expect((await reclaimExpiredJobs(engine.db)).requeued).toBe(1)
  await processUntilIdle(engine)
  const versionId = (await latestVersion(created.entry_id)).id
  const key = snapshotKey(versionId)
  expect(await engine.l0.getText(key)).toContain("WINNER-SNAPSHOT")

  // A neither overwrites nor deletes: the L0 bytes still match the `content_hash` recorded in the lineage.
  gate.release.resolve()
  await staleWork
  const stored = await engine.l0.getText(key)
  expect(stored).toContain("WINNER-SNAPSHOT")
  expect(stored).not.toContain("STALE-SNAPSHOT")
  const artifact = await engine.db.query<{ readonly content_hash: string }>(
    "SELECT content_hash FROM artifacts WHERE version_id = $1 AND kind = 'snapshot'",
    [versionId],
  )
  expect(artifact.rows).toEqual([{ content_hash: hashBytes(stored) }])
}, INTEGRATION_TIMEOUT_MS)
