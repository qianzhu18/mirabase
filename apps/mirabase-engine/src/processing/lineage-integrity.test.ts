import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import { createHashEmbedder, type Embedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { EMBED_DIM } from "../db/db.js"
import { createEngine, type Engine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processOneJob, processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

const engines: Engine[] = []
const l0Directories: string[] = []

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ content: url, format: "text" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.resolve({ content: "audio", format: "text" }),
    parseRecord: () => Promise.resolve({ content: "record", format: "text" }),
    parseEvent: () => Promise.resolve({ content: "event", format: "text" }),
  }
}

async function testEngine(embedder: Embedder = createHashEmbedder()): Promise<Engine> {
  const l0Dir = mkdtempSync(join(tmpdir(), "mirabase-lineage-integrity-"))
  const engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: parsers(),
      embedder,
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
  engines.push(engine)
  l0Directories.push(l0Dir)
  return engine
}

async function seedPublishedEntry(engine: Engine): Promise<void> {
  await createEntry(engine, {
    input: { kind: "content", content: "immutable lineage fixture" },
    source: { source_type: "note" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  await processUntilIdle(engine)
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.db.close()
  for (const directory of l0Directories.splice(0)) rmSync(directory, { force: true, recursive: true })
})

test("rejects mutation of a terminal processing run", async () => {
  // Given: a published entry with succeeded processing runs.
  const engine = await testEngine()
  await seedPublishedEntry(engine)
  const run = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM processing_runs WHERE status = 'succeeded' ORDER BY id LIMIT 1",
  )
  const runId = run.rows[0]?.id
  if (runId === undefined) throw new Error("terminal run fixture missing")

  // When: a caller attempts to rewrite a terminal descriptor.
  const mutation = engine.db.query("UPDATE processing_runs SET processor_name = 'rewritten' WHERE id = $1", [runId])

  // Then: the database immutability trigger rejects the write.
  await expect(mutation).rejects.toThrow("terminal processing run is immutable")
}, 15_000)

test("rejects mutation of an artifact derivation", async () => {
  // Given: a published entry with at least one derivation edge.
  const engine = await testEngine()
  await seedPublishedEntry(engine)
  const edge = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM artifact_derivations ORDER BY id LIMIT 1",
  )
  const edgeId = edge.rows[0]?.id
  if (edgeId === undefined) throw new Error("derivation fixture missing")

  // When: a caller attempts to alter the immutable edge.
  const mutation = engine.db.query("UPDATE artifact_derivations SET relation = relation WHERE id = $1", [edgeId])

  // Then: the database immutability trigger rejects the write.
  await expect(mutation).rejects.toThrow("artifact derivation is immutable")
}, 15_000)

test("leaves no partial index or lineage when embedding shape is invalid", async () => {
  // Given: an embedder that returns the right count but the wrong dimension.
  const badEmbedder: Embedder = {
    model: "bad-shape-v1",
    embed: (texts) => Promise.resolve(texts.map(() => new Array<number>(EMBED_DIM - 1).fill(0))),
  }
  const engine = await testEngine(badEmbedder)
  const created = await createEntry(engine, {
    input: { kind: "content", content: "atomic index fixture" },
    source: { source_type: "note" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)

  // When: parse succeeds and the first index attempt fails shape validation.
  await processOneJob(engine)
  await processOneJob(engine)

  // Then: no chunk, vector, index artifact, or index derivation escaped.
  const counts = await engine.db.query<{
    readonly artifacts: number
    readonly chunks: number
    readonly derivations: number
    readonly embeddings: number
    readonly failed_runs: number
  }>(
    `SELECT
       (SELECT COUNT(*)::int FROM chunks WHERE version_id = $1) AS chunks,
       (SELECT COUNT(*)::int FROM embeddings e JOIN chunks c ON c.id = e.chunk_id WHERE c.version_id = $1) AS embeddings,
       (SELECT COUNT(*)::int FROM artifacts WHERE version_id = $1 AND kind IN ('chunk', 'embedding')) AS artifacts,
       (
         SELECT COUNT(*)::int
           FROM artifact_derivations edge
           JOIN artifacts output ON output.id = edge.output_artifact_id
          WHERE output.version_id = $1 AND output.kind IN ('chunk', 'embedding')
       ) AS derivations,
       (
         SELECT COUNT(*)::int
           FROM processing_runs
          WHERE version_id = $1 AND operation = 'index' AND status = 'failed'
       ) AS failed_runs`,
    [created.version_id],
  )
  expect(counts.rows[0]).toEqual({
    artifacts: 0,
    chunks: 0,
    derivations: 0,
    embeddings: 0,
    failed_runs: 1,
  })
}, 15_000)
