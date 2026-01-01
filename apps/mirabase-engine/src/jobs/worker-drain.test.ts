import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { bindDbToScope, type Queryable } from "@mirabase/database"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entry-create.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { resolveWorkerDrainMs, startWorkerPool } from "./worker-pool.js"

// Draining on SIGTERM: no more claims; running jobs get time to finish; jobs still running at the deadline are handed
// back to the queue with attempts unchanged; their late commits are rejected.

const dirs: string[] = []
const engines: Engine[] = []

function slowParsers(parseMs: number): ParserAdapters {
  const delay = async <T>(value: T): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, parseMs))
    return value
  }
  return {
    parseText: (text) => delay({ content: text, format: "text" as const }),
    parseUrl: (url) => delay({ content: url, format: "markdown" as const }),
    parseImage: () => delay({ content: "图片", format: "text" as const }),
    parsePdf: () => delay({ content: "PDF", format: "text" as const }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: () => delay({ content: "record", format: "text" as const }),
    parseEvent: (name) => delay({ title: name, content: name, format: "text" as const }),
  }
}

async function makeEngine(parseMs: number): Promise<Engine> {
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-test-drain-"))
  dirs.push(l0Dir)
  const engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: slowParsers(parseMs),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: { fetchPageHtml: () => Promise.resolve("<html></html>"), downloadImage: () => Promise.resolve(undefined) },
    },
  )
  engines.push(engine)
  return engine
}

/**
 * The entries belong to a tenant other than the engine's, as in production, where one worker process serves many
 * tenants. Draining runs outside the job's scope, so handing back the lease must narrow to the job's tenant itself;
 * otherwise row-level security rejects the lifecycle write guard.
 */
async function seed(engine: Engine, count: number): Promise<void> {
  const other = withEngineTenant(engine, "tenant_drain")
  for (let index = 0; index < count; index += 1) {
    await createEntry(other, {
      input: { kind: "content", content: `第 ${index} 条\n\n${"正文段落。".repeat(20)}` },
      source: { source_type: "note" },
    }, KNOWLEDGE_APPEND_AUTHORIZATION)
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time")
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const NO_SIDE_WORK = {
  processImport: async () => false,
  reclaim: async () => ({ requeued: 0, failed: 0 }),
  cleanupBlobs: async () => ({ processed: 0, failed: 0 }),
  cleanupTenants: async () => ({ processed: 0, failed: 0 }),
  pollMs: 5,
} as const

function admin(engine: Engine): Queryable {
  return bindDbToScope(engine.db, { kind: "all", reason: "worker-drain-test" })
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("worker pool drain", () => {
  test("jobs still running at the deadline return to the queue with attempts unchanged, late commits are rejected, and a new pool finishes them", async () => {
    const engine = await makeEngine(3_000)
    await seed(engine, 2)
    const pool = startWorkerPool(engine, { ...NO_SIDE_WORK, count: 2 })
    await waitFor(async () => (await admin(engine).query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status = 'running'")).rows[0]?.n === 2)

    const result = await pool.drain({ deadlineMs: 200, settleMs: 100 })
    expect(result).toEqual({ finishedInTime: false, released: 2, cancelled: 0 })
    await pool.stop()

    const jobs = await admin(engine).query<{ status: string; attempts: number; error: string | null }>(
      "SELECT status, attempts, error FROM jobs WHERE stage = 'parse' ORDER BY id",
    )
    expect(jobs.rows).toEqual([
      { status: "queued", attempts: 0, error: null },
      { status: "queued", attempts: 0, error: null },
    ])
    const runs = await admin(engine).query<{ status: string; error_code: string }>("SELECT status, error_code FROM job_runs ORDER BY id")
    expect(runs.rows).toEqual([
      { status: "abandoned", error_code: "WORKER_SHUTDOWN" },
      { status: "abandoned", error_code: "WORKER_SHUTDOWN" },
    ])
    // The two aborted parses wake after 3 seconds: the lease is handed back, nothing commits and attempts stay 0.
    await new Promise((resolve) => setTimeout(resolve, 3_200))
    expect((await admin(engine).query<{ n: number }>(
      "SELECT count(*)::int AS n FROM jobs WHERE stage = 'parse' AND status = 'queued' AND attempts = 0",
    )).rows[0]?.n).toBe(2)

    const next = startWorkerPool(engine, { ...NO_SIDE_WORK, count: 2 })
    await waitFor(async () => (await admin(engine).query<{ n: number }>(
      "SELECT count(*)::int AS n FROM versions WHERE status = 'published'",
    )).rows[0]?.n === 2, 30_000)
    await next.stop()
  })

  test("jobs that finish before the deadline are not handed back, and nothing is claimed after draining", async () => {
    const engine = await makeEngine(50)
    await seed(engine, 1)
    const pool = startWorkerPool(engine, { ...NO_SIDE_WORK, count: 1 })
    await waitFor(async () => (await admin(engine).query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status = 'running'")).rows[0]?.n === 1)
    expect(await pool.drain({ deadlineMs: 5_000 })).toEqual({ finishedInTime: true, released: 0, cancelled: 0 })
    await pool.stop()
    const queued = await admin(engine).query<{ stage: string; status: string; attempts: number }>(
      "SELECT stage, status, attempts FROM jobs ORDER BY created_at, id",
    )
    expect(queued.rows).toEqual([
      { stage: "parse", status: "done", attempts: 0 },
      { stage: "index", status: "queued", attempts: 0 },
    ])
  })

  test("the deadline defaults to 25 seconds, accepts 0–600, and an invalid value fails at startup", () => {
    expect(resolveWorkerDrainMs({})).toBe(25_000)
    expect(resolveWorkerDrainMs({ MIRABASE_WORKER_DRAIN_SECONDS: "110" })).toBe(110_000)
    expect(resolveWorkerDrainMs({ MIRABASE_WORKER_DRAIN_SECONDS: "0" })).toBe(0)
    expect(() => resolveWorkerDrainMs({ MIRABASE_WORKER_DRAIN_SECONDS: "601" })).toThrow(/MIRABASE_WORKER_DRAIN_SECONDS/)
    expect(() => resolveWorkerDrainMs({ MIRABASE_WORKER_DRAIN_SECONDS: "1.5" })).toThrow()
  })
})
