import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import type { DayPromptEntry } from "./consolidation-facts.js"
import { extractDayFacts, MAX_LEAF_EVENTS, type DayExtractionOptions } from "./consolidation-extraction.js"
import { consolidationFactId } from "./consolidation-partition.js"

let root: string
let engine: Engine
let day = 0

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-extraction-"))
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: { MIRABASE_AUTO_CLASSIFY: "off", MIRABASE_AUTO_SUMMARIZE: "off" } },
    { embedder: createHashEmbedder(), reranker: createNoopReranker(), answerer: createNoopAnswerProvider() },
  )
})

afterAll(async () => {
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
})

const DESCRIPTOR = {
  provider: "test",
  model: "test",
  config: { primary_base_url: "", primary_temperature: "", fallback_base_url: "", fallback_model: "", fallback_temperature: "" },
}

/**
 * `count` events, packed into leaves of `MAX_LEAF_EVENTS`. Each call uses a new date so the leaf caches stay
 * independent.
 */
function entries(count: number): { readonly date: string; readonly list: readonly DayPromptEntry[] } {
  day += 1
  const date = `2026-09-${String(day).padStart(2, "0")}`
  return {
    date,
    list: Array.from({ length: count }, (_unused, index) => ({
      event: { id: `evt_${day}_${index}`, capturedAt: `${date}T08:00:00.000Z`, content: { text: `第 ${index} 条记录` } },
      attribution: undefined,
      memoryConfirmed: true,
    })),
  }
}

/** A global semaphore with one slot, the same shape as `acquireExtractionSlot` in consolidation. */
function singleSlot(): () => Promise<() => void> {
  let busy = false
  const waiters: (() => void)[] = []
  const release = (): void => {
    const next = waiters.shift()
    if (next === undefined) busy = false
    else next()
  }
  return async () => {
    if (!busy) {
      busy = true
      return release
    }
    await new Promise<void>((resolve) => waiters.push(resolve))
    return release
  }
}

function options(
  extractor: FactExtractor,
  input: { readonly date: string; readonly list: readonly DayPromptEntry[] },
  isCancelled: () => boolean,
): DayExtractionOptions {
  return {
    engine,
    extractor,
    partition: "default",
    date: input.date,
    timezone: "Asia/Shanghai",
    entries: input.list,
    attributions: new Map(),
    confirmedMemoryIds: new Set(input.list.map(({ event }) => event.id)),
    descriptor: DESCRIPTOR,
    correction: "",
    acquireSlot: singleSlot(),
    isCancelled,
  }
}

/** Event ids that appear in a leaf prompt, in order of appearance. */
function leafEventIds(prompt: string): readonly string[] {
  return [...new Set(prompt.match(/evt_\d+_\d+/gu) ?? [])]
}

test("after a cancel, leaves waiting for a slot do not call the model", async () => {
  const input = entries(MAX_LEAF_EVENTS * 4)
  let cancelled = false
  let calls = 0
  const extractor: FactExtractor = {
    extractFacts: async (): Promise<ExtractionResult> => {
      calls += 1
      cancelled = true
      return { kind: "generated", json: JSON.stringify({ memoryFacts: [], episodeRelations: [] }) }
    },
  }

  const result = await extractDayFacts(options(extractor, input, () => cancelled))

  expect(calls).toBe(1)
  expect(result).toMatchObject({ kind: "failed" })
})

test("a cancel aborts the in-flight request", async () => {
  const input = entries(1)
  let cancelled = false
  let sawAbort = false
  const extractor: FactExtractor = {
    extractFacts: (_prompt, signal): Promise<ExtractionResult> =>
      new Promise((_resolve, reject) => {
        cancelled = true
        signal?.addEventListener("abort", () => {
          sawAbort = true
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"))
        })
      }),
  }

  const result = await extractDayFacts(options(extractor, input, () => cancelled))

  expect(sawAbort).toBe(true)
  expect(result).toEqual({ kind: "failed", reason: `distillation cancelled (${input.date})` })
})

test("two leaves with the same model id and different content keep both facts and rewrite relation endpoints", async () => {
  const input = entries(MAX_LEAF_EVENTS + 1)
  const extractor: FactExtractor = {
    extractFacts: async (prompt): Promise<ExtractionResult> => {
      const [eventId, otherId] = leafEventIds(prompt)
      const facts = [
        { id: "fact_task_pay_invoice", kind: "task", statement: `付第 ${eventId} 张发票`, sources: [{ rawEventId: eventId }] },
        ...(otherId === undefined
          ? []
          : [{ id: "fact_vendor", kind: "plan", statement: "联系供应商", sources: [{ rawEventId: otherId }] }]),
      ]
      const relations = otherId === undefined
        ? []
        : [{ subjectFactId: "fact_task_pay_invoice", predicate: "related_to", objectFactId: "fact_vendor", sources: [{ rawEventId: eventId, quote: "发票" }] }]
      return { kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: relations }) }
    },
  }

  const result = await extractDayFacts(options(extractor, input, () => false))
  if (result.kind !== "extracted") throw new Error(`unexpected ${JSON.stringify(result)}`)

  const pay = result.batches.flatMap((batch) => batch.facts).filter((fact) => fact.kind === "task")
  expect(pay).toHaveLength(2)
  expect(new Set(pay.map((fact) => fact.id)).size).toBe(2)
  // The last leaf in source order keeps the original id, so existing review and completion state still attaches.
  expect(pay[1]?.id).toBe(consolidationFactId("default", "fact_task_pay_invoice"))
  expect(pay[0]?.id).toMatch(/~[0-9a-f]{12}$/u)
  expect(pay.map((fact) => fact.statement)).toEqual([
    `付第 ${input.list[0]?.event.id} 张发票`,
    `付第 ${input.list[MAX_LEAF_EVENTS]?.event.id} 张发票`,
  ])
  // Every relation endpoint points at a fact that exists in its batch.
  for (const batch of result.batches) {
    const ids = new Set(batch.facts.map((fact) => fact.id))
    for (const relation of batch.relations) {
      expect(ids.has(relation.subjectFactId)).toBe(true)
      expect(ids.has(relation.objectFactId)).toBe(true)
    }
  }
})

test("two leaves with the same id and statement keep one fact with merged sources", async () => {
  const input = entries(MAX_LEAF_EVENTS + 1)
  const extractor: FactExtractor = {
    extractFacts: async (prompt): Promise<ExtractionResult> => {
      const [eventId] = leafEventIds(prompt)
      return {
        kind: "generated",
        json: JSON.stringify({
          memoryFacts: [{ id: "fact_weekly_review", kind: "plan", statement: "每周五复盘", sources: [{ rawEventId: eventId }] }],
          episodeRelations: [],
        }),
      }
    },
  }

  const result = await extractDayFacts(options(extractor, input, () => false))
  if (result.kind !== "extracted") throw new Error(`unexpected ${JSON.stringify(result)}`)

  const facts = result.batches.flatMap((batch) => batch.facts)
  expect(facts).toHaveLength(1)
  expect(facts[0]?.sources?.map((source) => source.rawEventId)).toEqual([
    input.list[0]?.event.id,
    input.list[MAX_LEAF_EVENTS]?.event.id,
  ])
})

test("three different statements with one model id and the same sources keep three distinct ids", async () => {
  const input = entries(1)
  const extractor: FactExtractor = {
    extractFacts: async (prompt): Promise<ExtractionResult> => {
      const [eventId] = leafEventIds(prompt)
      return {
        kind: "generated",
        json: JSON.stringify({
          memoryFacts: ["周一交报告", "周二开评审", "周三发版本"].map((statement) => ({
            id: "fact_week_plan", kind: "plan", statement, sources: [{ rawEventId: eventId }],
          })),
          episodeRelations: [],
        }),
      }
    },
  }

  const result = await extractDayFacts(options(extractor, input, () => false))
  if (result.kind !== "extracted") throw new Error(`unexpected ${JSON.stringify(result)}`)

  const facts = result.batches.flatMap((batch) => batch.facts)
  expect(facts.map((fact) => fact.statement)).toEqual(["周一交报告", "周二开评审", "周三发版本"])
  expect(new Set(facts.map((fact) => fact.id)).size).toBe(3)
})
