import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, FactExtractor } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { runConsolidation } from "./consolidate.js"
import { readConsolidationProgress } from "./consolidation-run.js"
import { consolidationFactId, consolidationPartition } from "./consolidation-partition.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

// allow: SIZE_OK — one shared engine fixture covers the consolidation resilience invariants end to end.
let engine: Engine
let l0Dir: string

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-consolidate-resilience-"))
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
  await addNotes(1)
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

async function addNotes(count: number, occurredAt?: string): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await createEntry(
      engine,
      {
        input: { kind: "content", content: `提炼韧性样本 ${crypto.randomUUID()} ${index}` },
        source: {
          source_type: "note",
          ...(occurredAt === undefined ? {} : { occurred_at: occurredAt }),
        },
      },
      KNOWLEDGE_APPEND_AUTHORIZATION,
    )
  }
  await processUntilIdle(engine, Math.max(100, count * 4))
}

function promptEventIds(prompt: string): readonly string[] {
  return [...prompt.matchAll(/"id":"([^"]+)"/g)]
    .flatMap((match) => match[1] === undefined ? [] : [match[1]])
}

function factJson(
  rawEventIds: readonly string[],
  options: { readonly id?: string; readonly statement?: string } = {},
): string {
  return JSON.stringify({
    memoryFacts: rawEventIds.map((rawEventId) => ({
      id: options.id ?? `fact_${rawEventId}`,
      kind: "summary",
      statement: options.statement ?? `Recovered ${rawEventId}`,
      sources: [{ rawEventId }],
    })),
  })
}

function classifier(): EventClassifier {
  return {
    classifyEvents: (prompt) =>
      Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          tags: promptEventIds(prompt).map((rawEventId) => ({
            rawEventId,
            collection: "notes",
            contentRole: "authored",
            userRelation: "personal",
            relationReason: "用户直接记录了这条测试内容",
          })),
        }),
      }),
  }
}

async function factCount(): Promise<number> {
  const result = await engine.db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM facts WHERE tenant = $1",
    [engine.tenant],
  )
  return result.rows[0]?.count ?? 0
}

async function cacheCount(): Promise<number> {
  const result = await engine.db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM meta WHERE key LIKE 'consolidate:%'",
  )
  return result.rows[0]?.count ?? 0
}

test("a malformed single-event leaf fails closed without resending the same prompt", async () => {
  // Given: the only event of the day cannot be split any further and its output is truncated.
  let calls = 0
  const extractor: FactExtractor = {
    extractFacts: () => {
      calls += 1
      return Promise.resolve({ kind: "generated", json: "{truncated" })
    },
  }
  const onlyEventId = (
    await engine.db.query<{ readonly id: string }>(
      "SELECT id FROM entries WHERE tenant = $1 AND deleted = FALSE",
      [engine.tenant],
    )
  ).rows[0]?.id

  // When: the day is consolidated once.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: nothing is salvaged from the truncated object and the failure names the raw event.
  expect(calls).toBe(1)
  expect(await factCount()).toBe(0)
  expect(await cacheCount()).toBe(0)
  expect(onlyEventId).toBeDefined()
  expect((await readConsolidationProgress(engine)).lastError).toContain(onlyEventId ?? "missing fixture id")
})

test("a fail-closed leaf reports why the output was incomplete", async () => {
  // Given: the provider truncates the response and says so via finish_reason.
  const extractor: FactExtractor = {
    extractFacts: () =>
      Promise.resolve({ kind: "generated", json: "{truncated", finishReason: "length" }),
  }

  // When: the single-event day fails closed.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the operator can tell truncation apart from a well-formed-but-wrong response.
  expect((await readConsolidationProgress(engine)).lastError).toContain("output truncated (finish_reason=length)")
})

test("a fail-closed leaf without a finish_reason says the reason is unknown", async () => {
  // Given: a provider that never reports why it stopped.
  const extractor: FactExtractor = {
    extractFacts: () => Promise.resolve({ kind: "generated", json: "{truncated" }),
  }

  // When: the single-event day fails closed.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the message says so rather than implying truncation.
  expect((await readConsolidationProgress(engine)).lastError).toContain("finish reason unknown")
  expect((await readConsolidationProgress(engine)).lastError).not.toContain("output truncated")
})

test("a malformed multi-event leaf recovers by halving its input", async () => {
  // Given: the provider truncates any request carrying more than two events.
  await addNotes(3)
  const promptSizes: number[] = []
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      const ids = promptEventIds(prompt)
      promptSizes.push(ids.length)
      if (ids.length > 2) return Promise.resolve({ kind: "generated", json: "{truncated" })
      return Promise.resolve({ kind: "generated", json: factJson(ids) })
    },
  }

  // When: consolidation extracts the day.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the oversized leaf splits until every event lands in a valid response.
  expect(promptSizes).toEqual([4, 2, 2])
  expect(await factCount()).toBe(4)
  expect(await cacheCount()).toBe(1)
  expect((await readConsolidationProgress(engine)).lastError).toBeUndefined()
})

test("an upstream mid-stream failure recovers by halving its input", async () => {
  // Given: the provider dies mid-generation on any request carrying more than two events.
  // The endpoint chain has already been exhausted by the time the extractor reports this,
  // so a smaller input is the only remaining lever.
  await addNotes(3)
  const promptSizes: number[] = []
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      const ids = promptEventIds(prompt)
      promptSizes.push(ids.length)
      if (ids.length > 2) {
        return Promise.resolve({
          kind: "failed",
          reason: "upstream finish_reason=error",
          finishReason: "error",
        })
      }
      return Promise.resolve({ kind: "generated", json: factJson(ids) })
    },
  }

  // When: consolidation extracts the day.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the oversized leaf splits until every event lands in a completed response,
  // rather than failing the whole day the way it used to.
  expect(promptSizes).toEqual([4, 2, 2])
  expect(await factCount()).toBe(4)
  expect((await readConsolidationProgress(engine)).lastError).toBeUndefined()
})

test("an upstream mid-stream failure on a single event still fails closed", async () => {
  // Given: the only event of the day cannot be split any further.
  let calls = 0
  const extractor: FactExtractor = {
    extractFacts: () => {
      calls += 1
      return Promise.resolve({
        kind: "failed",
        reason: "upstream finish_reason=error",
        finishReason: "error",
      })
    },
  }

  // When: the day is consolidated once.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: splitting stops at one event instead of looping, and the day fails closed.
  expect(calls).toBe(1)
  expect(await factCount()).toBe(0)
  expect((await readConsolidationProgress(engine)).lastError).toContain("upstream finish_reason=error")
})

test("a transport failure unrelated to generation fails closed without splitting", async () => {
  // Given: a failure whose cause has nothing to do with input size -- a bad status code.
  // Splitting it would copy one hopeless failure into fifteen and burn the request budget.
  await addNotes(3)
  let calls = 0
  const extractor: FactExtractor = {
    extractFacts: () => {
      calls += 1
      return Promise.resolve({ kind: "failed", reason: "llm status 401" })
    },
  }

  // When: consolidation extracts a day that would otherwise be splittable.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: exactly one request is spent and the day fails closed.
  expect(calls).toBe(1)
  expect(await factCount()).toBe(0)
  expect((await readConsolidationProgress(engine)).lastError).toContain("llm status 401")
})

test("a leaf that succeeded while a sibling failed is not regenerated on the next run", async () => {
  // Given: 21 events form three leaves and the last one is poisoned on the first run only.
  await addNotes(20)
  let poisoned = true
  let poisonedId: string | undefined
  const sizesByRun: number[][] = [[], []]
  let run = 0
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      const ids = promptEventIds(prompt)
      sizesByRun[run]?.push(ids.length)
      if (ids.length === 5) poisonedId ??= ids[0]
      if (poisoned && poisonedId !== undefined && ids.includes(poisonedId)) {
        return Promise.resolve({ kind: "generated", json: "{truncated" })
      }
      return Promise.resolve({ kind: "generated", json: factJson(ids) })
    },
  }

  // When: the first run fails on the poisoned leaf and a second run follows with it healthy.
  await runConsolidation(engine, { extractor, classifier: classifier() })
  const factsAfterFailure = await factCount()
  const dayCacheAfterFailure = await cacheCount()
  poisoned = false
  run = 1
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the failed run commits nothing, and the retry only re-requests the leaves that failed.
  expect(factsAfterFailure).toBe(0)
  expect(dayCacheAfterFailure).toBe(0)
  expect(sizesByRun[0]).toEqual([8, 8, 5, 3, 2, 2, 1, 1, 1])
  expect(sizesByRun[1]).toEqual([5])
  expect(await factCount()).toBe(21)
  expect(await cacheCount()).toBe(1)
})

test("committing a day clears its leaf cache", async () => {
  // Given: a day whose extraction succeeds outright.
  const extractor: FactExtractor = {
    extractFacts: (prompt) =>
      Promise.resolve({ kind: "generated", json: factJson(promptEventIds(prompt)) }),
  }

  // When: the day commits.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the resume buffer is gone because the day fingerprint now short-circuits it.
  const leaves = await engine.db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM meta WHERE strpos(key, 'consolidate-leaf:') = 1",
  )
  expect(leaves.rows).toEqual([{ count: 0 }])
  expect(await cacheCount()).toBe(1)
})

test("all-invalid derived facts are dropped without retrying or rolling back the raw day", async () => {
  // Given: the provider returns a valid batch contract whose only projection has an invalid timezone-less datetime.
  let calls = 0
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      calls += 1
      const rawEventId = promptEventIds(prompt)[0]
      if (rawEventId === undefined) return Promise.resolve({ kind: "failed", reason: "missing fixture id" })
      return Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          memoryFacts: [{
            id: "fact_invalid_datetime",
            kind: "experience",
            statement: "派生时间缺少时区",
            validFrom: "2023-03-02T00:00:00",
            sources: [{ rawEventId }],
          }],
        }),
      })
    },
  }

  // When: the raw day is consolidated.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the invalid projection is isolated while the authoritative raw day commits exactly once.
  expect(calls).toBe(1)
  expect(await factCount()).toBe(0)
  expect(await cacheCount()).toBe(1)
  expect((await readConsolidationProgress(engine)).lastError).toBeUndefined()
})

test("consolidation persists only relations whose endpoints survive the durable fact gate", async () => {
  // Given: one extractor batch emits two grounded facts and their episode edge.
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      const rawEventId = promptEventIds(prompt)[0]
      if (rawEventId === undefined) return Promise.resolve({ kind: "failed", reason: "missing fixture id" })
      return Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          memoryFacts: [
            {
              id: "fact_consolidated_subject",
              kind: "experience",
              statement: "The user completed the activity.",
              sources: [{ rawEventId, quote: "completed the activity" }],
            },
            {
              id: "fact_consolidated_object",
              kind: "place",
              statement: "The activity happened at North Market.",
              sources: [{ rawEventId, quote: "at North Market" }],
            },
          ],
          episodeRelations: [
            {
              subjectFactId: "fact_consolidated_subject",
              predicate: "happened at",
              objectFactId: "fact_consolidated_object",
              sources: [{ rawEventId, quote: "completed the activity" }],
            },
          ],
        }),
      })
    },
  }

  // When: the consolidation day commits.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: facts and the independent relation projection are all persisted.
  expect(await factCount()).toBe(2)
  const relations = await engine.db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM episode_relations WHERE tenant = $1",
    [engine.tenant],
  )
  expect(relations.rows).toEqual([{ count: 1 }])
})

test("repeated malformed output fails closed without partial facts or fingerprint", async () => {
  // Given: one source keeps its containing batch malformed while sibling batches succeed.
  await addNotes(20)
  let malformedCalls = 0
  let poisonedId: string | undefined
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      const ids = promptEventIds(prompt)
      poisonedId ??= ids[0]
      if (poisonedId !== undefined && ids.includes(poisonedId)) {
        malformedCalls += 1
        return Promise.resolve({ kind: "generated", json: "{still-truncated" })
      }
      return Promise.resolve({
        kind: "generated",
        json: factJson(ids, { statement: "兄弟批次本身有效" }),
      })
    },
  }

  // When: the poisoned leaf splits all the way down to the single offending event.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: the whole day remains uncommitted and can be retried cleanly later.
  expect(malformedCalls).toBe(4)
  expect(await factCount()).toBe(0)
  expect(await cacheCount()).toBe(0)
})

test("large days use bounded micro-batches before committing atomically", async () => {
  // Given: one day has 21 public events and the provider truncates output for
  // any request containing more than eight events.
  await addNotes(20)
  const promptSizes: number[] = []
  const extractor: FactExtractor = {
    extractFacts: (prompt) => {
      const ids = promptEventIds(prompt)
      promptSizes.push(ids.length)
      if (ids.length > 8) return Promise.resolve({ kind: "generated", json: "{truncated" })
      return Promise.resolve({
        kind: "generated",
        json: factJson(ids),
      })
    },
  }

  // When: consolidation extracts the full day.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: no oversized request is sent, every event is recovered, and the day commits once.
  expect(Math.max(...promptSizes)).toBe(8)
  expect(await factCount()).toBe(21)
  expect(await cacheCount()).toBe(1)
})

test("micro-batch facts merge in source order when later batches complete first", async () => {
  // Given: a 20-event day requires three bounded batches, which finish out of
  // order and emit the same stable fact id.
  await addNotes(19)
  let firstBatchDelayed = false
  let releaseFirst: (() => void) | undefined
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const extractor: FactExtractor = {
    extractFacts: async (prompt) => {
      const ids = promptEventIds(prompt)
      if (ids.length > 8) return { kind: "generated", json: "{truncated" }
      const rawEventId = ids.at(-1)
      if (rawEventId === undefined) return { kind: "failed", reason: "missing fixture id" }
      if (ids.length === 8 && !firstBatchDelayed) {
        firstBatchDelayed = true
        await firstGate
      }
      if (ids.length === 4) releaseFirst?.()
      return {
        kind: "generated",
        json: factJson([rawEventId], {
          id: "fact_deterministic_merge",
          statement: `batch_${ids.length}`,
        }),
      }
    },
  }

  // When: all three batches run concurrently.
  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Then: source order, not completion timing, determines the merged winner.
  const stored = await engine.db.query<{ readonly statement: string }>(
    "SELECT statement FROM facts WHERE id = $1",
    [consolidationFactId(consolidationPartition(undefined), "fact_deterministic_merge")],
  )
  expect(stored.rows[0]?.statement).toBe("batch_4")
  expect(await cacheCount()).toBe(1)
})

test("overlaps fact batches but persists only after the extraction wave completes", async () => {
  // Given: 41 events require six micro-batches, all held behind one deterministic gate.
  await addNotes(40)
  let calls = 0
  let active = 0
  let maxActive = 0
  let releaseExtraction: (() => void) | undefined
  const extractionGate = new Promise<void>((resolve) => {
    releaseExtraction = resolve
  })
  let markFirstStarted: (() => void) | undefined
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve
  })
  const extractor: FactExtractor = {
    extractFacts: async () => {
      calls += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      markFirstStarted?.()
      await extractionGate
      active -= 1
      return { kind: "generated", json: '{"memoryFacts":[]}' }
    },
  }

  // When: consolidation reaches fact extraction but the model calls remain blocked.
  const running = runConsolidation(engine, { extractor, classifier: classifier() })
  await firstStarted
  await Promise.resolve()
  const callsWhileBlocked = calls
  const factsWhileBlocked = await factCount()
  const cacheWhileBlocked = await cacheCount()
  releaseExtraction?.()
  await running

  // Then: all safe slots overlap, while persistence waits and runs after extraction.
  expect(callsWhileBlocked).toBe(3)
  expect(maxActive).toBe(3)
  expect(factsWhileBlocked).toBe(0)
  expect(cacheWhileBlocked).toBe(0)
  expect(await cacheCount()).toBe(1)
})

test("caps fact extraction concurrency globally across concurrent days", async () => {
  // Given: three days each need three micro-batches, which would otherwise multiply
  // the per-day and per-batch limits into nine simultaneous provider calls.
  await addNotes(21, "2026-07-01T10:00:00.000Z")
  await addNotes(21, "2026-07-02T10:00:00.000Z")
  await addNotes(21, "2026-07-03T10:00:00.000Z")
  let calls = 0
  let active = 0
  let maxActive = 0
  let releaseExtraction: (() => void) | undefined
  const extractionGate = new Promise<void>((resolve) => {
    releaseExtraction = resolve
  })
  let markFirstStarted: (() => void) | undefined
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve
  })
  const extractor: FactExtractor = {
    extractFacts: async () => {
      calls += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      markFirstStarted?.()
      await extractionGate
      active -= 1
      return { kind: "generated", json: '{"memoryFacts":[]}' }
    },
  }

  // When: all three day workers reach their extraction batches together.
  const running = runConsolidation(engine, { extractor, classifier: classifier() })
  await firstStarted
  await Promise.resolve()
  const callsWhileBlocked = calls
  releaseExtraction?.()
  await running

  // Then: one run-wide budget, rather than each day, owns the three slots.
  expect(callsWhileBlocked).toBe(3)
  expect(maxActive).toBe(3)
})

test("a source entry deleted or rewritten during distillation leaves the day unwritten and without a fingerprint", async () => {
  // The only source entry is purged while the model is generating; a tombstone behaves the same.
  const extractor: FactExtractor = {
    extractFacts: async (prompt) => {
      const ids = promptEventIds(prompt)
      await engine.db.query("UPDATE entries SET deleted = TRUE, updated_at = now() WHERE id = ANY($1::text[])", [ids])
      return { kind: "generated", json: factJson(ids) }
    },
  }

  await runConsolidation(engine, { extractor, classifier: classifier() })

  // Statements generated from the deleted text are not written back, and the day is not recorded as consolidated.
  expect(await factCount()).toBe(0)
  const fingerprints = await engine.db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM meta WHERE key LIKE 'consolidate:%' OR key LIKE 'consolidate-guard:%'",
  )
  expect(fingerprints.rows[0]?.count).toBe(0)
})

test("a source entry that gets a new version during distillation does not store statements of the old version", async () => {
  const extractor: FactExtractor = {
    extractFacts: async (prompt) => {
      const ids = promptEventIds(prompt)
      for (const id of ids) {
        await engine.db.query(
          "INSERT INTO versions (id, entry_id, status) VALUES ($1, $2, 'published')",
          [`ver_newer_${id}`, id],
        )
        await engine.db.query(
          "UPDATE entries SET current_version_id = $2, latest_version_id = $2, updated_at = now() WHERE id = $1",
          [id, `ver_newer_${id}`],
        )
      }
      return { kind: "generated", json: factJson(ids) }
    },
  }

  await runConsolidation(engine, { extractor, classifier: classifier() })

  expect(await factCount()).toBe(0)
})
