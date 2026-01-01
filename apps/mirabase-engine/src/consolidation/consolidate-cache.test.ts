import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, FactExtractor } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { runConsolidation } from "./consolidate.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

let engine: Engine
let l0Dir: string
let entryId: string

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-consolidate-cache-"))
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
  const created = await createEntry(engine, {
    input: { kind: "content", content: "记住：本周完成缓存失效验证" },
    source: { source_type: "note" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  entryId = created.entry_id
  await processUntilIdle(engine)
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

function classifier(): EventClassifier {
  return {
    classifyEvents: () =>
      Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          tags: [{ rawEventId: entryId, collection: "notes", topics: ["缓存"] }],
        }),
      }),
  }
}

async function cacheRows(): Promise<number> {
  const result = await engine.db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM meta WHERE key LIKE 'consolidate:%'",
  )
  return result.rows[0]?.count ?? 0
}

test("malformed and not-configured extraction outcomes never populate consolidation cache", async () => {
  // Given: an extractor that produces an invalid structured response.
  let malformedCalls = 0
  const malformed: FactExtractor = {
    extractFacts: () => {
      malformedCalls += 1
      return Promise.resolve({ kind: "generated", json: "{malformed" })
    },
  }

  // When: malformed work is repeated and then an unconfigured provider runs.
  await runConsolidation(engine, {
    extractor: malformed,
    classifier: classifier(),
    correction: "malformed-case",
  })
  await runConsolidation(engine, {
    extractor: malformed,
    classifier: classifier(),
    correction: "malformed-case",
  })
  await runConsolidation(engine, {
    extractor: { extractFacts: () => Promise.resolve({ kind: "not_configured" }) },
    classifier: classifier(),
    correction: "not-configured-case",
  })

  // Then: the single-event day cannot be split, so each run spends exactly one
  // request and fails closed; neither outcome poisons the day cache.
  expect(malformedCalls).toBe(2)
  expect(await cacheRows()).toBe(0)
})

test("identical successful consolidation hits while a model change misses", async () => {
  // Given: a successful strict extraction result.
  let calls = 0
  const extractor: FactExtractor = {
    extractFacts: () => {
      calls += 1
      return Promise.resolve({ kind: "generated", json: '{"memoryFacts":[]}' })
    },
  }
  const modelA = { LLM_PROVIDER: "fixture", LLM_MODEL: "model-a" }

  // When: model A is repeated and model B follows.
  await runConsolidation(engine, { extractor, classifier: classifier(), env: modelA })
  await runConsolidation(engine, { extractor, classifier: classifier(), env: modelA })
  await runConsolidation(engine, {
    extractor,
    classifier: classifier(),
    env: { LLM_PROVIDER: "fixture", LLM_MODEL: "model-b" },
  })

  // Then: only the identical committed fingerprint is reused.
  expect(calls).toBe(2)
  expect(await cacheRows()).toBe(1)
})
