import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { createEntry } from "../entries/entry-create.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { DEFAULT_WORKER_COUNT, resolveWorkerCount, startWorkerPool } from "./worker-pool.js"
import { log } from "../observability/logger.js"
import { renderPrometheus } from "../observability/metrics.js"

// Parse and embed run outside the transaction, so workers run them in parallel. This pins two facts: results under
// concurrency equal those of a single worker, and the pool has one reclaim timer.

describe("resolveWorkerCount", () => {
  test("uses the default when unset", () => {
    expect(resolveWorkerCount({})).toBe(DEFAULT_WORKER_COUNT)
    expect(resolveWorkerCount({ MIRABASE_WORKERS: "  " })).toBe(DEFAULT_WORKER_COUNT)
  })

  test("accepts a valid value", () => {
    expect(resolveWorkerCount({ MIRABASE_WORKERS: "1" })).toBe(1)
    expect(resolveWorkerCount({ MIRABASE_WORKERS: "16" })).toBe(16)
  })

  test.each([["0"], ["-1"], ["17"], ["2.5"], ["four"], ["1e2"]])(
    "an invalid value %s fails at startup and names the variable",
    (raw) => {
      expect(() => resolveWorkerCount({ MIRABASE_WORKERS: raw })).toThrow("MIRABASE_WORKERS")
    },
  )
})

const STAGE_LATENCY_MS = 15

function slowParsers(): ParserAdapters {
  const delay = async <T>(value: T): Promise<T> => {
    await new Promise((resolve) => setTimeout(resolve, STAGE_LATENCY_MS))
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

function slowEmbedder(): Engine["embedder"] {
  const inner = createHashEmbedder()
  return {
    model: inner.model,
    async embed(texts, kind) {
      await new Promise((resolve) => setTimeout(resolve, STAGE_LATENCY_MS))
      return inner.embed(texts, kind)
    },
  }
}

const dirs: string[] = []

async function makeEngine(env: Record<string, string> = {}): Promise<Engine> {
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-test-pool-"))
  dirs.push(l0Dir)
  return createEngine(
    { l0Dir, env },
    {
      parsers: slowParsers(),
      embedder: slowEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html><body>桩</body></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
}

async function seed(engine: Engine, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await createEntry(
      engine,
      {
        input: { kind: "content", content: `第 ${index} 条\n\n${"正文段落。".repeat(40)}` },
        source: { source_type: "note" },
      },
      KNOWLEDGE_APPEND_AUTHORIZATION,
    )
  }
}

async function drainWith(count: number, entries: number): Promise<{ published: number; chunks: number }> {
  const engine = await makeEngine()
  try {
    await seed(engine, entries)
    const pool = startWorkerPool(engine, { count, pollMs: 5 })
    const deadline = Date.now() + 20_000
    for (;;) {
      const pending = await engine.db.query<{ readonly count: number }>(
        "SELECT count(*)::int AS count FROM jobs WHERE status IN ('queued', 'running')",
      )
      if ((pending.rows[0]?.count ?? 0) === 0) break
      if (Date.now() > deadline) throw new Error("worker pool did not drain in time")
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await pool.stop()
    const published = await engine.db.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM versions WHERE status = 'published'",
    )
    const chunks = await engine.db.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM chunks",
    )
    return { published: published.rows[0]?.count ?? 0, chunks: chunks.rows[0]?.count ?? 0 }
  } finally {
    await engine.db.close()
  }
}

describe("startWorkerPool", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test("4 workers produce the same result as a single worker, without duplicates or losses", async () => {
    const entries = 8
    const single = await drainWith(1, entries)
    const pooled = await drainWith(4, entries)

    expect(single.published).toBe(entries)
    expect(pooled.published).toBe(single.published)
    expect(pooled.chunks).toBe(single.chunks)
  }, 60_000)

  test("the pool has one reclaim timer, not one per worker", async () => {
    const engine = await makeEngine()
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    try {
      const pool = startWorkerPool(engine, { count: 4, pollMs: 5, reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }) })
      // Work loops use setTimeout, so the setInterval calls equal the number of timers: one for reclaim and one for
      // outbox cleanup, both per pool. With per-worker timers this would be 8.
      expect(setIntervalSpy).toHaveBeenCalledTimes(2)
      await pool.stop()
    } finally {
      await engine.db.close()
    }
  })

  test("orphan upload cleanup is one job per pool, and stop aborts an in-flight provider cleanup", async () => {
    const engine = await makeEngine()
    let started = 0
    let aborted = false
    let idempotencySweeps = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 2,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        orphanUploadCleanupIntervalMs: 1_000,
        cleanupOrphanUploads: (signal) => new Promise<void>((resolve) => {
          started += 1
          signal.addEventListener("abort", () => {
            aborted = true
            resolve()
          }, { once: true })
        }),
        sweepExpiredIdempotency: () => {
          idempotencySweeps += 1
          return Promise.resolve()
        },
      })
      const deadline = Date.now() + 1_000
      while (started === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await pool.stop()
      expect(started).toBe(1)
      expect(aborted).toBe(true)
      expect(idempotencySweeps).toBe(0)
    } finally {
      await engine.db.close()
    }
  })

  test("projection reconciliation runs once at startup, then on its own timer, and stop aborts the round in flight", async () => {
    // The period is hours: with the timer alone, a deployment that restarts every few hours would never reconcile.
    const engine = await makeEngine()
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    let started = 0
    let aborted = false
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        projectionReconcileIntervalMs: 60_000,
        reconcileProjection: (signal) => new Promise<void>((resolve) => {
          started += 1
          signal.addEventListener("abort", () => {
            aborted = true
            resolve()
          }, { once: true })
        }),
      })
      const deadline = Date.now() + 1_000
      while (started === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      // One timer each for reclaim and cleanup, plus a separate reconciliation timer that does not share cloud
      // maintenance's.
      expect(setIntervalSpy).toHaveBeenCalledTimes(3)
      await pool.stop()
      expect(started).toBe(1)
      expect(aborted).toBe(true)
    } finally {
      await engine.db.close()
    }
  })

  test("a reconciliation round that throws is only logged and does not take down the pool", async () => {
    const engine = await makeEngine()
    let runs = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        projectionReconcileIntervalMs: 1_000,
        reconcileProjection: () => {
          runs += 1
          return Promise.reject(new Error("injected reconcile failure"))
        },
      })
      const deadline = Date.now() + 1_000
      while (runs === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(runs).toBe(1)
      await pool.stop()
    } finally {
      await engine.db.close()
    }
  })

  test("half-configured reconciliation fails at once, with only the interval or only the job", async () => {
    const engine = await makeEngine()
    try {
      expect(() => startWorkerPool(engine, { count: 1, projectionReconcileIntervalMs: 60_000 }))
        .toThrow("projectionReconcileIntervalMs requires reconcileProjection")
      expect(() => startWorkerPool(engine, { count: 1, reconcileProjection: () => Promise.resolve() }))
        .toThrow("projectionReconcileIntervalMs must be an integer of at least 1000ms")
      expect(() => startWorkerPool(engine, {
        count: 1,
        projectionReconcileIntervalMs: 999,
        reconcileProjection: () => Promise.resolve(),
      })).toThrow("projectionReconcileIntervalMs must be an integer of at least 1000ms")
    } finally {
      await engine.db.close()
    }
  })

  test("provider call ledger retention runs once at startup on its own timer, and stop aborts the round in flight", async () => {
    const engine = await makeEngine()
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    let started = 0
    let aborted = false
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        providerCallRetentionIntervalMs: 3_600_000,
        sweepProviderCallRetention: (signal) => new Promise<void>((resolve) => {
          started += 1
          signal.addEventListener("abort", () => {
            aborted = true
            resolve()
          }, { once: true })
        }),
      })
      const deadline = Date.now() + 1_000
      while (started === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(setIntervalSpy).toHaveBeenCalledTimes(3)
      await pool.stop()
      expect(started).toBe(1)
      expect(aborted).toBe(true)
    } finally {
      await engine.db.close()
    }
  })

  test("a retention sweep that throws is only logged, and a half configuration fails at once", async () => {
    const engine = await makeEngine()
    let runs = 0
    try {
      expect(() => startWorkerPool(engine, { count: 1, providerCallRetentionIntervalMs: 60_000 }))
        .toThrow("providerCallRetentionIntervalMs requires sweepProviderCallRetention")
      expect(() => startWorkerPool(engine, { count: 1, sweepProviderCallRetention: () => Promise.resolve() }))
        .toThrow("providerCallRetentionIntervalMs must be an integer of at least 1000ms")
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        providerCallRetentionIntervalMs: 1_000,
        sweepProviderCallRetention: () => {
          runs += 1
          return Promise.reject(new Error("injected retention failure"))
        },
      })
      const deadline = Date.now() + 1_000
      while (runs === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(runs).toBe(1)
      await pool.stop()
    } finally {
      await engine.db.close()
    }
  })

  test("the memory lifecycle sweep runs at start, is aborted on stop, survives a failing round, and a half configuration fails at once", async () => {
    const engine = await makeEngine()
    let started = 0
    let aborted = false
    try {
      expect(() => startWorkerPool(engine, { count: 1, memoryLifecycleIntervalMs: 60_000 }))
        .toThrow("memoryLifecycleIntervalMs requires sweepMemoryLifecycle")
      expect(() => startWorkerPool(engine, { count: 1, sweepMemoryLifecycle: () => Promise.resolve() }))
        .toThrow("memoryLifecycleIntervalMs must be an integer of at least 1000ms")
      const failing = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        memoryLifecycleIntervalMs: 1_000,
        sweepMemoryLifecycle: () => Promise.reject(new Error("injected lifecycle failure")),
      })
      await failing.stop()
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        memoryLifecycleIntervalMs: 3_600_000,
        sweepMemoryLifecycle: (signal) => new Promise<void>((resolve) => {
          started += 1
          signal.addEventListener("abort", () => {
            aborted = true
            resolve()
          }, { once: true })
        }),
      })
      const deadline = Date.now() + 1_000
      while (started === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await pool.stop()
      expect(started).toBe(1)
      expect(aborted).toBe(true)
    } finally {
      await engine.db.close()
    }
  })

  test("cloud maintenance shares one timer, and an upload failure does not starve the idempotency sweep", async () => {
    const engine = await makeEngine()
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    let uploadRuns = 0
    let idempotencySweeps = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        orphanUploadCleanupIntervalMs: 1_000,
        cleanupOrphanUploads: () => {
          uploadRuns += 1
          return Promise.reject(new Error("injected upload cleanup failure"))
        },
        sweepExpiredIdempotency: () => {
          idempotencySweeps += 1
          return Promise.resolve()
        },
      })
      const deadline = Date.now() + 1_000
      while (idempotencySweeps === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(uploadRuns).toBe(1)
      expect(idempotencySweeps).toBe(1)
      // One reclaim timer and one cleanup timer, plus one shared cloud-maintenance timer.
      expect(setIntervalSpy).toHaveBeenCalledTimes(3)
      await pool.stop()
    } finally {
      await engine.db.close()
    }
  })

  test("reclaim is called on its interval and no longer after stop", async () => {
    const engine = await makeEngine()
    let calls = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 2,
        pollMs: 5,
        reclaimIntervalMs: 20,
        reclaim: () => {
          calls += 1
          return Promise.resolve({ requeued: 0, failed: 0 })
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 90))
      await pool.stop()
      const afterStop = calls
      expect(afterStop).toBeGreaterThan(0)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(calls).toBe(afterStop)
    } finally {
      await engine.db.close()
    }
  })

  // Cleanup runs on one pool timer. Two properties must hold together: it runs once at startup (or a restart waits a
  // full period), and it keeps going while it makes progress (or a backlog drains one item per period).
  test("the cleanup timer runs at startup and drains the host blob outbox while it makes progress", async () => {
    const engine = await makeEngine()
    let cleanupCalls = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        cleanupBlobs: () => {
          cleanupCalls += 1
          return Promise.resolve({ processed: cleanupCalls === 1 ? 1 : 0, failed: 0 })
        },
      })
      const deadline = Date.now() + 1_000
      while (cleanupCalls < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await pool.stop()
      expect(cleanupCalls).toBeGreaterThanOrEqual(2)
    } finally {
      await engine.db.close()
    }
  })

  test("tenant deletion outbox is consumed before ordinary host blob cleanup", async () => {
    const engine = await makeEngine()
    let tenantCalls = 0
    let blobCalls = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        cleanupTenants: () => {
          tenantCalls += 1
          return Promise.resolve({ processed: tenantCalls === 1 ? 1 : 0, failed: 0 })
        },
        cleanupBlobs: () => {
          blobCalls += 1
          return Promise.resolve({ processed: 0, failed: 0 })
        },
      })
      const deadline = Date.now() + 1_000
      while (blobCalls < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await pool.stop()
      expect(tenantCalls).toBeGreaterThanOrEqual(2)
      expect(blobCalls).toBeGreaterThanOrEqual(1)
    } finally {
      await engine.db.close()
    }
  })

  // The lexeme side table rekey (migration 0128) shares the cleanup timer but has its own in-flight flag: a large move
  // takes minutes.
  test("rekey runs at startup and continues while its queue is not empty, and rekey and cleanup do not block each other", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    let rekeyCalls = 0
    let blobCalls = 0
    let releaseRekey: (() => void) | undefined
    let releaseBlobs: (() => void) | undefined
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        rekeyLexemes: () => {
          rekeyCalls += 1
          if (rekeyCalls === 1) return Promise.resolve({ entries: 3, chunks: 30, failed: 0 })
          if (rekeyCalls === 2) return new Promise((resolve) => { releaseRekey = () => { resolve({ entries: 0, chunks: 0, failed: 0 }) } })
          return Promise.resolve({ entries: 0, chunks: 0, failed: 0 })
        },
        cleanupBlobs: () => {
          blobCalls += 1
          if (blobCalls === 4) return new Promise((resolve) => { releaseBlobs = () => { resolve({ processed: 0, failed: 0 }) } })
          return Promise.resolve({ processed: 0, failed: 0 })
        },
      })
      const until = async (done: () => boolean): Promise<void> => {
        const deadline = Date.now() + 2_000
        while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await until(() => rekeyCalls >= 2 && blobCalls >= 3)
      expect(rekeyCalls).toBe(2)
      expect(blobCalls).toBeGreaterThanOrEqual(3)
      await until(() => blobCalls >= 4)
      releaseRekey?.()
      await until(() => rekeyCalls >= 4)
      expect(blobCalls).toBe(4)
      expect(rekeyCalls).toBeGreaterThanOrEqual(4)
      releaseBlobs?.()
      await pool.stop()
    } finally {
      releaseRekey?.()
      releaseBlobs?.()
      await engine.db.close()
    }
  })

  test("each cleanup tick reads the lexeme side table queue depth and the distrust flag, and logs an error at most once a minute while the flag is set", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    let healthCalls = 0
    const errors: string[] = []
    const spy = vi.spyOn(log, "error").mockImplementation((event: string) => { errors.push(event) })
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        rekeyLexemes: () => Promise.resolve({ entries: 0, chunks: 0, failed: 0 }),
        lexicalHealth: () => {
          healthCalls += 1
          return Promise.resolve({ pendingEntries: 7, distrusted: "row_missing: chunk c1", oldestMarkAgeSeconds: 0 })
        },
      })
      const deadline = Date.now() + 2_000
      while (healthCalls < 6 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      await pool.stop()
      expect(healthCalls).toBeGreaterThanOrEqual(6)
      expect(errors.filter((event) => event === "worker.lexical_index_distrusted")).toHaveLength(1)
      expect(renderPrometheus()).toContain("mirabase_lexical_index_distrusted 1")
      expect(renderPrometheus()).toContain("mirabase_lexical_rekey_queue_entries 7")
    } finally {
      spy.mockRestore()
      await engine.db.close()
    }
  })

  test("removal marks with the switch on: a round counts only after a vacuum, vacuums keep their gap, a hung round does not block cleanup or rekey, and an error does not stop the others", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    let settleCalls = 0
    let blobCalls = 0
    let rekeyCalls = 0
    let release: (() => void) | undefined
    const spy = vi.spyOn(log, "error").mockImplementation(() => {})
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        lexemeVacuumMinGapMs: 80,
        lexemeVacuumCapability: () => Promise.resolve(undefined),
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        cleanupBlobs: () => { blobCalls += 1; return Promise.resolve({ processed: 0, failed: 0 }) },
        rekeyLexemes: () => { rekeyCalls += 1; return Promise.resolve({ entries: 0, chunks: 0, failed: 0 }) },
        lexicalHealth: () => Promise.resolve({ pendingEntries: 0, distrusted: undefined, oldestMarkAgeSeconds: 0 }),
        settleLexemeRemovals: () => {
          settleCalls += 1
          // Call 1 finds no marks (no vacuum; checked again on the next tick), call 2 vacuums, call 3 throws, call 4
          // hangs.
          if (settleCalls === 1) return Promise.resolve({ marks: 0, cleared: 0 })
          if (settleCalls === 2) return Promise.resolve({ marks: 3, cleared: 3, vacuumMs: 1 })
          if (settleCalls === 3) return Promise.reject(new Error("permission denied for table chunk_lexemes"))
          return new Promise((resolve) => { release = () => { resolve({ marks: 1, cleared: 0, vacuumMs: 1, kept: "older_snapshot" }) } })
        },
      })
      const until = async (done: () => boolean): Promise<void> => {
        const deadline = Date.now() + 3_000
        while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await until(() => settleCalls >= 2)
      const afterVacuum = Date.now()
      await until(() => settleCalls >= 3)
      expect(Date.now() - afterVacuum).toBeGreaterThanOrEqual(60)
      await until(() => settleCalls >= 4)
      const [blobsBefore, rekeysBefore] = [blobCalls, rekeyCalls]
      await until(() => blobCalls >= blobsBefore + 3 && rekeyCalls >= rekeysBefore + 3)
      expect(settleCalls).toBe(4)
      expect(blobCalls).toBeGreaterThanOrEqual(blobsBefore + 3)
      expect(rekeyCalls).toBeGreaterThanOrEqual(rekeysBefore + 3)
      release?.()
      await pool.stop()
    } finally {
      release?.()
      spy.mockRestore()
      await engine.db.close()
    }
  })

  test("the vacuum gap is 10 times the last vacuum duration, at least the minimum, and duration and oldest mark age go to gauges", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    const rounds: number[] = []
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        lexemeVacuumMinGapMs: 20,
        lexemeVacuumCapability: () => Promise.resolve(undefined),
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        rekeyLexemes: () => Promise.resolve({ entries: 0, chunks: 0, failed: 0 }),
        lexicalHealth: () => Promise.resolve({ pendingEntries: 0, distrusted: undefined, oldestMarkAgeSeconds: 42 }),
        // Each vacuum reports 40 ms, so the next one is at least 400 ms later, not the 20 ms minimum.
        settleLexemeRemovals: () => { rounds.push(Date.now()); return Promise.resolve({ marks: 1, cleared: 0, vacuumMs: 40, kept: "older_snapshot" }) },
      })
      const deadline = Date.now() + 3_000
      while (rounds.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      await pool.stop()
      expect(rounds.length).toBeGreaterThanOrEqual(3)
      expect((rounds[1] ?? 0) - (rounds[0] ?? 0)).toBeGreaterThanOrEqual(390)
      expect((rounds[2] ?? 0) - (rounds[1] ?? 0)).toBeGreaterThanOrEqual(390)
      expect(renderPrometheus()).toContain("mirabase_lexical_vacuum_last_duration_seconds 0.04")
      expect(renderPrometheus()).toContain("mirabase_lexical_removal_oldest_mark_age_seconds 42")
    } finally {
      await engine.db.close()
    }
  })

  test("with the switch off (default) no side table vacuum, rekey or health query runs, and other cleanup continues", async () => {
    const engine = await makeEngine()
    let settleCalls = 0
    let capabilityCalls = 0
    let rekeyCalls = 0
    let healthCalls = 0
    let blobCalls = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        lexemeVacuumMinGapMs: 1,
        lexemeVacuumCapability: () => { capabilityCalls += 1; return Promise.resolve(undefined) },
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        cleanupBlobs: () => { blobCalls += 1; return Promise.resolve({ processed: 0, failed: 0 }) },
        rekeyLexemes: () => { rekeyCalls += 1; return Promise.resolve({ entries: 0, chunks: 0, failed: 0 }) },
        lexicalHealth: () => { healthCalls += 1; return Promise.resolve({ pendingEntries: 0, distrusted: undefined, oldestMarkAgeSeconds: 0 }) },
        settleLexemeRemovals: () => { settleCalls += 1; return Promise.resolve({ marks: 1, cleared: 1, vacuumMs: 1 }) },
      })
      const deadline = Date.now() + 2_000
      while (blobCalls < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      await pool.stop()
      expect(blobCalls).toBeGreaterThanOrEqual(5)
      expect({ settleCalls, capabilityCalls, rekeyCalls, healthCalls }).toEqual({ settleCalls: 0, capabilityCalls: 0, rekeyCalls: 0, healthCalls: 0 })
    } finally {
      await engine.db.close()
    }
  })

  test("a runtime role that cannot vacuum the side table is checked once at startup, logged, and never runs the vacuum", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    let settleCalls = 0
    let capabilityCalls = 0
    let rekeyCalls = 0
    const warnings: string[] = []
    const spy = vi.spyOn(log, "warn").mockImplementation((event: string) => { warnings.push(event) })
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        lexemeVacuumMinGapMs: 1,
        lexemeVacuumCapability: () => { capabilityCalls += 1; return Promise.resolve("server_version_below_17") },
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        rekeyLexemes: () => { rekeyCalls += 1; return Promise.resolve({ entries: 0, chunks: 0, failed: 0 }) },
        lexicalHealth: () => Promise.resolve({ pendingEntries: 0, distrusted: undefined, oldestMarkAgeSeconds: 0 }),
        settleLexemeRemovals: () => { settleCalls += 1; return Promise.resolve({ marks: 1, cleared: 1, vacuumMs: 1 }) },
      })
      const deadline = Date.now() + 2_000
      while (rekeyCalls < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      await pool.stop()
      expect(capabilityCalls).toBe(1)
      expect(settleCalls).toBe(0)
      expect(warnings.filter((event) => event === "worker.lexeme_vacuum_unavailable")).toHaveLength(1)
    } finally {
      spy.mockRestore()
      await engine.db.close()
    }
  })

  test("without a direct connection (MIRABASE_JOB_NOTIFY_DATABASE_URL) the vacuum does not run, logs once and does not fall back to the runtime pool", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    let settleCalls = 0
    let rekeyCalls = 0
    const warnings: { readonly event: string; readonly reason: unknown }[] = []
    const spy = vi.spyOn(log, "warn").mockImplementation((event: string, fields?: Readonly<Record<string, unknown>>) => { warnings.push({ event, reason: fields?.["reason"] }) })
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 10,
        lexemeVacuumMinGapMs: 1,
        lexemeMaintenanceConnection: () => undefined,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        rekeyLexemes: () => { rekeyCalls += 1; return Promise.resolve({ entries: 0, chunks: 0, failed: 0 }) },
        lexicalHealth: () => Promise.resolve({ pendingEntries: 0, distrusted: undefined, oldestMarkAgeSeconds: 0 }),
        settleLexemeRemovals: () => { settleCalls += 1; return Promise.resolve({ marks: 1, cleared: 1, vacuumMs: 1 }) },
      })
      const deadline = Date.now() + 2_000
      while (rekeyCalls < 5 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      await pool.stop()
      expect(settleCalls).toBe(0)
      const unavailable = warnings.filter((warning) => warning.event === "worker.lexeme_vacuum_unavailable")
      expect(unavailable).toHaveLength(1)
      expect(String(unavailable[0]?.reason)).toMatch(/^no_direct_connection: set MIRABASE_JOB_NOTIFY_DATABASE_URL/u)
    } finally {
      spy.mockRestore()
      await engine.db.close()
    }
  })

  test("a rekey round in which everything fails stops until the next period", async () => {
    const engine = await makeEngine({ MIRABASE_LEXICAL_INDEX: "on" })
    let rekeyCalls = 0
    try {
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 5,
        cleanupIntervalMs: 60_000,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
        rekeyLexemes: () => {
          rekeyCalls += 1
          return Promise.resolve({ entries: 2, chunks: 0, failed: 2, error: new Error("statement timeout") })
        },
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      await pool.stop()
      expect(rekeyCalls).toBe(1)
    } finally {
      await engine.db.close()
    }
  })

  test("polling slows down with backoff while idle", async () => {
    const engine = await makeEngine()
    try {
      // Claims go through `db.transaction` (`claimNextJob` is wrapped in a transaction), not `db.query`; a spy on the
      // wrong method would always pass.
      let claims = 0
      const original = engine.db.transaction.bind(engine.db)
      vi.spyOn(engine.db, "transaction").mockImplementation(((run: never) => {
        claims += 1
        return original(run)
      }) as typeof engine.db.transaction)

      // The queue is empty, so every round backs off. Only one fast lane is kept, so the backoff of one lane is
      // counted.
      const pool = startWorkerPool(engine, {
        count: 1,
        mediaCount: 0,
        enrichCount: 0,
        pollMs: 50,
        maxPollMs: 1_000,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
      })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      await pool.stop()

      // A fixed 50 ms poll claims about 20 times a second; with backoff (50/100/200/400/…) about 5. The bound of 12
      // proves the backoff and tolerates a busy machine.
      expect(claims).toBeLessThan(12)
    } finally {
      await engine.db.close()
    }
  })

  test("a newly enqueued job is claimed at once however deep the backoff, through the wake-up", async () => {
    const engine = await makeEngine()
    try {
      // Floor = cap = 3 seconds: without the wake-up the first idle wait would sleep the full 3 seconds.
      const pool = startWorkerPool(engine, {
        count: 1,
        pollMs: 3_000,
        maxPollMs: 3_000,
        reclaim: () => Promise.resolve({ requeued: 0, failed: 0 }),
      })
      await new Promise((resolve) => setTimeout(resolve, 200))

      const started = Date.now()
      await seed(engine, 1)
      for (;;) {
        const done = await engine.db.query<{ readonly count: number }>(
          "SELECT count(*)::int AS count FROM versions WHERE status = 'published'",
        )
        if ((done.rows[0]?.count ?? 0) > 0) break
        if (Date.now() - started > 2_500) throw new Error("入队后没有被及时唤醒：等成了退避周期")
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await pool.stop()
    } finally {
      await engine.db.close()
    }
  }, 30_000)

  test("stop is idempotent: repeated calls neither throw nor wait again", async () => {
    const engine = await makeEngine()
    try {
      const pool = startWorkerPool(engine, { count: 2, pollMs: 5 })
      await Promise.all([pool.stop(), pool.stop()])
      await expect(pool.stop()).resolves.toBeUndefined()
    } finally {
      await engine.db.close()
    }
  })
})
