import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Db } from "../db/db.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle, reembedStaleEmbeddings } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

// The easiest mistake in batched re-embedding is pairing a chunk with another chunk's vector: nothing fails and
// retrieval silently turns to noise, so these tests assert that each chunk gets its own vector.

let l0Dir: string
let engine: Engine

const STALE_MODEL = "stale-v0"

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text", title: text.slice(0, 8) }),
    parseUrl: () => Promise.resolve({ content: "", format: "text" }),
    parseImage: () => Promise.resolve({ content: "", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "", format: "text" }),
    parseAudio: () => Promise.resolve({ content: "", format: "text" }),
    parseRecord: () => Promise.resolve({ content: "", format: "text" }),
    parseEvent: () => Promise.resolve({ content: "", format: "text" }),
  }
}

/**
 * Records all top-level SQL; statements inside a transaction are issued by PGlite's own tx and do not pass through
 * here.
 */
function recordingDb(db: Db, sink: string[]): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)
      if (typeof value !== "function") return value
      const method = value as (...args: unknown[]) => unknown
      if (property !== "query") return method.bind(target)
      return (...args: unknown[]): unknown => {
        const sql = args[0]
        if (typeof sql === "string") sink.push(sql)
        return method.apply(target, args)
      }
    },
  })
}

async function ingest(content: string): Promise<string> {
  const created = await createEntry(
    engine,
    { input: { kind: "content", content }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine)
  return created.entry_id
}

async function chunkVectors(): Promise<Map<string, string>> {
  const rows = await engine.db.query<{ readonly chunk_id: string; readonly vec: string }>(
    "SELECT chunk_id, array_to_json(vec_f32)::text AS vec FROM embeddings",
  )
  return new Map(rows.rows.map((row) => [row.chunk_id, row.vec]))
}

// `vec_f32` is the only vector column, so the check is that every row has it filled: if the write path skipped it,
// projection and materialization would get NULL vectors.
async function rowsMissingVecF32(table: "embeddings" | "doc_embeddings"): Promise<number> {
  const rows = await engine.db.query<{ readonly n: number }>(
    `SELECT COUNT(*)::int AS n FROM ${table}
      WHERE vec_f32 IS NULL OR array_length(vec_f32, 1) IS DISTINCT FROM 1024`,
  )
  return rows.rows[0]?.n ?? -1
}

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-reembed-"))
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
})

afterEach(async () => {
  await engine.db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("does not touch the centroid table when nothing is stale", async () => {
  await ingest("重嵌短路：全部已经是当前模型")

  const statements: string[] = []
  const observed: Engine = { ...engine, db: recordingDb(engine.db, statements) }
  const reembedded = await reembedStaleEmbeddings(observed)

  // Only probes for stale centroids; the full-table aggregate UPDATE is never issued. (The sweep of memory cue rows left
  // by deleted entries is a statement of its own, on `memory_cue_embeddings`.)
  expect(reembedded).toBe(0)
  expect(statements.filter((sql) => sql.includes("UPDATE doc_embeddings"))).toEqual([])
  expect(statements.filter((sql) => sql.includes("EXISTS") && !sql.includes("memory_cue_embeddings"))).toHaveLength(1)
  expect(await rowsMissingVecF32("embeddings")).toBe(0)
  expect(await rowsMissingVecF32("doc_embeddings")).toBe(0)
})

test("batched re-embedding gives each chunk its own vector", async () => {
  for (let index = 0; index < 5; index += 1) {
    await ingest(`重嵌批量第 ${index} 条：向量必须回到当前模型空间且不许串位`)
  }
  const before = await chunkVectors()
  expect(before.size).toBeGreaterThan(4)
  await engine.db.query("UPDATE embeddings SET model = $1", [STALE_MODEL])
  await engine.db.query("UPDATE doc_embeddings SET model = $1", [STALE_MODEL])

  // The batch size is smaller than the total to force several batches.
  const reembedded = await reembedStaleEmbeddings(engine, 2)

  // The hash embedder is deterministic, so unchanged vectors mean none was misplaced.
  expect(reembedded).toBe(before.size)
  const after = await chunkVectors()
  expect(after.size).toBe(before.size)
  for (const [chunkId, vec] of before) expect(after.get(chunkId)).toBe(vec)
  const models = await engine.db.query<{ readonly model: string }>(
    "SELECT DISTINCT model FROM embeddings UNION SELECT DISTINCT model FROM doc_embeddings",
  )
  expect(models.rows).toEqual([{ model: engine.embedder.model }])
  expect(await rowsMissingVecF32("embeddings")).toBe(0)
  expect(await rowsMissingVecF32("doc_embeddings")).toBe(0)
})

test("centroids are recomputed only for affected versions", async () => {
  const staleEntry = await ingest("重嵌范围：这条是旧空间")
  await ingest("重嵌范围：这条已经是新空间，不该被重写")
  const staleVersion = await engine.db.query<{ readonly id: string }>(
    "SELECT id FROM versions WHERE entry_id = $1",
    [staleEntry],
  )
  const staleVersionId = staleVersion.rows[0]?.id ?? ""
  await engine.db.query("UPDATE embeddings SET model = $1 WHERE chunk_id IN (SELECT id FROM chunks WHERE version_id = $2)", [
    STALE_MODEL,
    staleVersionId,
  ])
  await engine.db.query("UPDATE doc_embeddings SET model = $1 WHERE version_id = $2", [
    STALE_MODEL,
    staleVersionId,
  ])
  const centroidsBefore = await engine.db.query<{ readonly version_id: string; readonly vec: string }>(
    "SELECT version_id, array_to_json(vec_f32)::text AS vec FROM doc_embeddings ORDER BY version_id",
  )

  await reembedStaleEmbeddings(engine, 4)

  // The hash embedder is deterministic, so recomputed values equal the originals; this guards against the narrowed
  // range missing the row that needs recomputing.
  const centroidsAfter = await engine.db.query<{
    readonly version_id: string
    readonly model: string
    readonly vec: string
  }>("SELECT version_id, model, array_to_json(vec_f32)::text AS vec FROM doc_embeddings ORDER BY version_id")
  expect(centroidsAfter.rows.map((row) => row.model)).toEqual([engine.embedder.model, engine.embedder.model])
  expect(centroidsAfter.rows.map((row) => row.vec)).toEqual(centroidsBefore.rows.map((row) => row.vec))
  expect(await rowsMissingVecF32("doc_embeddings")).toBe(0)
})
