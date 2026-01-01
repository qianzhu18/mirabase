import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import type { EventClassifier, FactExtractor } from "../adapters/llm.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { runConsolidation } from "./consolidate.js"
import { consolidationCacheTenantMarker } from "./consolidation-partition.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntry, updateEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

// The guard fingerprint covers everything except the text (including `entries.updated_at`), so an unchanged day skips
// hashing every text. These tests check that the guard short-circuits the expensive path and restores itself on caches
// written before it existed, and that every input still invalidates: text, model, correction, classification tags, and
// the day's set of entries.

let engine: Engine
let l0Dir: string
let entryId: string

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-dirty-days-"))
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
  const created = await createEntry(engine, {
    input: { kind: "content", content: "记住：本周完成脏天判定验证" },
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

// An extractor that counts its calls, to tell whether consolidation distilled again.
function countingExtractor(): { extractor: FactExtractor; calls: () => number } {
  let calls = 0
  return {
    extractor: {
      extractFacts: () => {
        calls += 1
        return Promise.resolve({ kind: "generated", json: '{"memoryFacts":[]}' })
      },
    },
    calls: () => calls,
  }
}

const MODEL_A = { LLM_PROVIDER: "fixture", LLM_MODEL: "model-a" }

async function metaKeys(prefix: string): Promise<string[]> {
  const result = await engine.db.query<{ readonly key: string }>(
    "SELECT key FROM meta WHERE key LIKE $1 ORDER BY key",
    [`${prefix}%`],
  )
  return result.rows.map((row) => row.key)
}

async function guardValue(): Promise<string | undefined> {
  const result = await engine.db.query<{ readonly value: string }>(
    "SELECT value FROM meta WHERE key LIKE 'consolidate-guard:%'",
  )
  return result.rows[0]?.value
}

test("a successful run stores the guard with the real fingerprint and a repeat run does not distill again", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)

  // Both keys exist; the guard key has its own prefix and is not counted as a real fingerprint.
  expect(await metaKeys("consolidate:")).toHaveLength(1)
  expect(await metaKeys("consolidate-guard:")).toHaveLength(1)

  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })

  expect(calls()).toBe(1)
})

test("a cache without a valid guard still hits the real fingerprint and gets its guard restored", async () => {
  // Make the guard stale, as in a cache written before the guard existed.
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)
  const original = await guardValue()
  await engine.db.query("UPDATE meta SET value = 'stale' WHERE key LIKE 'consolidate-guard:%'")

  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })

  // The guard misses, the real fingerprint hits, and the guard is restored.
  expect(calls()).toBe(1)
  expect(await guardValue()).toBe(original)
})

test("a changed text forces distillation again", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)

  // Replace the text and update `updated_at` as the publish path does.
  await engine.db.query(
    `UPDATE documents SET content = $1
      WHERE version_id = (SELECT current_version_id FROM entries WHERE id = $2)`,
    ["记住：本周完成的其实是另一件事", entryId],
  )
  await engine.db.query("UPDATE entries SET updated_at = now() WHERE id = $1", [entryId])
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })

  expect(calls()).toBe(2)
})

test("the real fingerprint still decides when only updated_at changes", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)

  // Only `updated_at` changes, as when a later stage writes back to the entry without changing the text.
  await engine.db.query("UPDATE entries SET updated_at = now() WHERE id = $1", [entryId])
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })

  // The guard misses but the real fingerprint still matches, so the model is not called again.
  expect(calls()).toBe(1)
})

test("publishing a new version advances entries.updated_at", async () => {
  const before = await engine.db.query<{ readonly updated_at: string; readonly version: string }>(
    "SELECT updated_at, current_version_id AS version FROM entries WHERE id = $1",
    [entryId],
  )
  const baseVersionId = before.rows[0]?.version
  if (baseVersionId === undefined) throw new Error("entry has no current version")

  await updateEntry(
    engine,
    entryId,
    {
      operation: "replace",
      base_version_id: baseVersionId,
      input: { kind: "content", content: "记住：改成了新的正文，会开新版本" },
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine)

  // The guard relies on this: publishing a new version always advances `updated_at`. Otherwise the guard would hit
  // after a text change.
  const after = await engine.db.query<{ readonly updated_at: string; readonly version: string }>(
    "SELECT updated_at, current_version_id AS version FROM entries WHERE id = $1",
    [entryId],
  )
  expect(after.rows[0]?.version).not.toBe(before.rows[0]?.version)
  expect(new Date(after.rows[0]?.updated_at ?? 0).getTime()).toBeGreaterThan(
    new Date(before.rows[0]?.updated_at ?? 0).getTime(),
  )
})

test("a new model or a new correction forces distillation again", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)

  await runConsolidation(engine, {
    extractor,
    classifier: classifier(),
    env: { LLM_PROVIDER: "fixture", LLM_MODEL: "model-b" },
  })
  expect(calls()).toBe(2)

  // Back to model A, with a correction.
  await runConsolidation(engine, {
    extractor,
    classifier: classifier(),
    env: MODEL_A,
    correction: "把待办和备忘分开",
  })
  expect(calls()).toBe(3)
})

test("changed classification tags force distillation again", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)

  await engine.db.query(
    "UPDATE event_tags SET topics = $1 WHERE entry_id = $2",
    [JSON.stringify(["缓存", "验证"]), entryId],
  )

  // The classifier still returns the original tags in this round; otherwise it would write the change back.
  const stableClassifier: EventClassifier = {
    classifyEvents: () =>
      Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          tags: [{ rawEventId: entryId, collection: "notes", topics: ["缓存", "验证"] }],
        }),
      }),
  }
  await runConsolidation(engine, { extractor, classifier: stableClassifier, env: MODEL_A })

  expect(calls()).toBe(2)
})

test("a new entry on the same day forces distillation of that day again", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)

  const second = await createEntry(engine, {
    input: { kind: "content", content: "记住：还要复核脏天边界" },
    source: { source_type: "note" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  await processUntilIdle(engine)
  const bothClassifier: EventClassifier = {
    classifyEvents: () =>
      Promise.resolve({
        kind: "generated",
        json: JSON.stringify({
          tags: [
            { rawEventId: entryId, collection: "notes", topics: ["缓存"] },
            { rawEventId: second.entry_id, collection: "notes", topics: ["缓存"] },
          ],
        }),
      }),
  }
  await runConsolidation(engine, { extractor, classifier: bothClassifier, env: MODEL_A })

  expect(calls()).toBe(2)
})

test("the cache keys carry the tenant, and keys written before that are adopted only when they hold this run's value", async () => {
  const { extractor, calls } = countingExtractor()
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)
  // `meta` has no tenant column: the tenant is in the key, so another tenant's run on the same partition and day neither
  // reads nor overwrites these rows, and tenant deletion finds them.
  const marker = `${consolidationCacheTenantMarker(engine.tenant)}:`
  const scoped = [...await metaKeys("consolidate:"), ...await metaKeys("consolidate-guard:")]
  expect(scoped).toHaveLength(2)
  expect(scoped.every((key) => key.includes(marker))).toBe(true)

  // As written by the previous release: the same values under keys without the tenant.
  await engine.db.query("UPDATE meta SET key = replace(key, $1, ':') WHERE strpos(key, $1) > 0", [marker])
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(1)
  const adopted = [...await metaKeys("consolidate:"), ...await metaKeys("consolidate-guard:")]
  expect(adopted.filter((key) => key.includes(marker))).toHaveLength(1)
  expect(adopted.filter((key) => key.startsWith("consolidate-guard:") && !key.includes(marker))).toEqual([])

  // An old key holding another value (another tenant's day under the shared `default` partition) is never adopted.
  await engine.db.query("DELETE FROM meta WHERE strpos(key, 'consolidate') = 1")
  const day = scoped.find((key) => key.startsWith("consolidate-guard:"))!.replace(marker, ":")
  await engine.db.query("INSERT INTO meta (key, value) VALUES ($1, 'another-tenant-guard')", [day])
  await runConsolidation(engine, { extractor, classifier: classifier(), env: MODEL_A })
  expect(calls()).toBe(2)
  expect((await engine.db.query<{ value: string }>("SELECT value FROM meta WHERE key = $1", [day])).rows).toEqual([{ value: "another-tenant-guard" }])
})
