import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { chunkText } from "@mirabase/chunking"
import type { Db } from "../db/db.js"
import { createEngine, type Engine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { ftsQuery } from "@mirabase/lexical"

// The index stage writes chunks, embeddings, artifacts and derivations with multi-row INSERTs. A wrong placeholder
// offset writes values into the neighboring column and a wrong batch boundary silently drops rows, so these tests
// assert counts, alignment and read-back rather than the absence of errors.

let db: Db
let engine: Engine
let l0Dir: string

// Each paragraph carries a locatable sequence number so misplaced text can be detected. There must be enough paragraphs
// to produce enough chunks to reach the batched path.
const PARAGRAPH_COUNT = 600
const DOCUMENT_TITLE = "批量索引长文"

function longDocument(): string {
  const paragraphs = Array.from(
    { length: PARAGRAPH_COUNT },
    (_, index) =>
      `第${index}段：向量检索的召回质量取决于嵌入模型是否把语义映射到同一个空间，` +
      `分块策略按段落打包并保留重叠，这一段的编号是 ${index}。`,
  )
  return `${DOCUMENT_TITLE}\n\n${paragraphs.join("\n\n")}`
}

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text", title: DOCUMENT_TITLE }),
    parseUrl: () => Promise.resolve({ content: "", format: "text" }),
    parseImage: () => Promise.resolve({ content: "", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "", format: "text" }),
    parseAudio: () => Promise.resolve({ content: "", format: "text" }),
    parseRecord: () => Promise.resolve({ content: "", format: "text" }),
    parseEvent: () => Promise.resolve({ content: "", format: "text" }),
  }
}

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-index-batching-"))
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
    },
  )
  db = engine.db
})

afterEach(async () => {
  await db.close()
  rmSync(l0Dir, { recursive: true, force: true })
})

async function ingestLongDocument(): Promise<{ readonly versionId: string; readonly expectedChunks: number }> {
  const content = longDocument()
  const created = await createEntry(
    engine,
    { input: { kind: "content", content }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine, 200)
  const version = await db.query<{ readonly id: string; readonly status: string }>(
    "SELECT id, status FROM versions WHERE entry_id = $1 ORDER BY created_at DESC LIMIT 1",
    [created.entry_id],
  )
  const row = version.rows[0]
  expect(row).toBeDefined()
  expect(row?.status).toBe("published")
  return { versionId: row?.id ?? "", expectedChunks: chunkText(content).length }
}

async function countOf(sql: string, params: readonly unknown[]): Promise<number> {
  const result = await db.query<{ readonly n: number }>(sql, [...params])
  return result.rows[0]?.n ?? -1
}

test("a long document indexes every chunk exactly once", async () => {
  const { versionId, expectedChunks } = await ingestLongDocument()
  // The corpus must be long enough to reach the batched path.
  expect(expectedChunks).toBeGreaterThan(50)

  const chunks = await countOf("SELECT count(*)::int AS n FROM chunks WHERE version_id = $1", [versionId])
  expect(chunks).toBe(expectedChunks)

  // seq must be dense 0..n-1: a wrong offset or a dropped batch row shows up here.
  const seqs = await db.query<{ readonly seq: number }>(
    "SELECT seq FROM chunks WHERE version_id = $1 ORDER BY seq",
    [versionId],
  )
  expect(seqs.rows.map((row) => row.seq)).toEqual(Array.from({ length: expectedChunks }, (_, index) => index))
})

test("every indexed chunk gets exactly one embedding", async () => {
  const { versionId, expectedChunks } = await ingestLongDocument()

  const embeddings = await countOf(
    `SELECT count(*)::int AS n FROM embeddings e
       JOIN chunks c ON c.id = e.chunk_id
      WHERE c.version_id = $1`,
    [versionId],
  )
  expect(embeddings).toBe(expectedChunks)

  // One vector per chunk: none missing and none duplicated.
  const orphaned = await countOf(
    `SELECT count(*)::int AS n FROM chunks c
      WHERE c.version_id = $1
        AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.chunk_id = c.id)`,
    [versionId],
  )
  expect(orphaned).toBe(0)
})

test("chunk text and fts land in the right columns", async () => {
  const { versionId, expectedChunks } = await ingestLongDocument()
  const expected = chunkText(longDocument())

  const stored = await db.query<{ readonly seq: number; readonly text: string; readonly fts: string | null }>(
    "SELECT seq, text, fts::text AS fts FROM chunks WHERE version_id = $1 ORDER BY seq",
    [versionId],
  )
  expect(stored.rows).toHaveLength(expectedChunks)

  // The text must read back verbatim: with misplaced writes the counts still match and only a content comparison
  // catches it.
  expect(stored.rows.map((row) => row.text)).toEqual([...expected])

  // fts uses a placeholder wrapped in a function, to_tsvector('simple', $n); a wrong offset would feed it the
  // neighboring column, so check that every row has an index vector.
  expect(stored.rows.every((row) => (row.fts ?? "").length > 0)).toBe(true)
})

test("lineage records two artifacts and two derivations per chunk", async () => {
  const { versionId, expectedChunks } = await ingestLongDocument()

  const chunkArtifacts = await countOf(
    "SELECT count(*)::int AS n FROM artifacts WHERE version_id = $1 AND kind = 'chunk'",
    [versionId],
  )
  const embeddingArtifacts = await countOf(
    "SELECT count(*)::int AS n FROM artifacts WHERE version_id = $1 AND kind = 'embedding'",
    [versionId],
  )
  expect(chunkArtifacts).toBe(expectedChunks)
  expect(embeddingArtifacts).toBe(expectedChunks)

  const derivations = await countOf(
    `SELECT count(*)::int AS n FROM artifact_derivations d
       JOIN artifacts a ON a.id = d.output_artifact_id
      WHERE a.version_id = $1 AND d.relation IN ('chunked', 'embedded')`,
    [versionId],
  )
  expect(derivations).toBe(expectedChunks * 2)
})

// The publish stage links every embedding artifact to the publication, one edge per chunk. A batched write that drops
// some raises no error and only leaves the lineage graph incomplete.
test("publication lineage links every embedding artifact", async () => {
  const { versionId, expectedChunks } = await ingestLongDocument()

  const publications = await countOf(
    "SELECT count(*)::int AS n FROM artifacts WHERE version_id = $1 AND kind = 'publication'",
    [versionId],
  )
  expect(publications).toBe(1)

  const published = await countOf(
    `SELECT count(*)::int AS n FROM artifact_derivations d
       JOIN artifacts src ON src.id = d.input_artifact_id
      WHERE src.version_id = $1 AND src.kind = 'embedding' AND d.relation = 'published'`,
    [versionId],
  )
  expect(published).toBe(expectedChunks)

  // Every published edge must point at the single publication artifact.
  const misdirected = await countOf(
    `SELECT count(*)::int AS n FROM artifact_derivations d
       JOIN artifacts src ON src.id = d.input_artifact_id
      WHERE src.version_id = $1
        AND d.relation = 'published'
        AND d.output_artifact_id NOT IN (
          SELECT id FROM artifacts WHERE version_id = $1 AND kind = 'publication'
        )`,
    [versionId],
  )
  expect(misdirected).toBe(0)
})

test("a long document stays recallable after batched indexing", async () => {
  const { versionId } = await ingestLongDocument()
  // End-to-end check that the index is usable, through the same path retrieval uses (ftsQuery + to_tsquery('simple',
  // …)): Chinese needs the repository's own tokenizer, and plainto_tsquery finds nothing.
  const hit = await countOf(
    `SELECT count(*)::int AS n FROM chunks
      WHERE version_id = $1 AND fts @@ to_tsquery('simple', $2)`,
    [versionId, ftsQuery("向量检索")],
  )
  expect(hit).toBeGreaterThan(0)
})

// An embedding row has only three parameters, so the bind-parameter limit alone would allow over ten thousand rows per
// statement, but each row carries the text of a whole vector and one such INSERT can hit the statement timeout and roll
// back the index transaction. Embeddings therefore use a smaller row batch.
test("embedding rows are inserted in statements of at most 500 rows", async () => {
  const paragraphs = Array.from({ length: 1_200 }, (_, index) => `第${index}段 ${"字".repeat(600)}`)
  const content = `${DOCUMENT_TITLE}\n\n${paragraphs.join("\n\n")}`
  const rowsPerInsert: number[] = []
  const transaction = db.transaction.bind(db)
  db.transaction = (callback) =>
    transaction((tx) =>
      callback({
        query: (sql, params) => {
          if (/^\s*INSERT INTO embeddings\b/u.test(sql)) rowsPerInsert.push((params?.length ?? 0) / 3)
          return tx.query(sql, params)
        },
        exec: (sql) => tx.exec(sql),
      }),
    )

  const created = await createEntry(
    engine,
    { input: { kind: "content", content }, source: { source_type: "note" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  await processUntilIdle(engine, 200)
  const expectedChunks = chunkText(content).length
  expect(expectedChunks).toBeGreaterThan(1_000)

  const version = await db.query<{ readonly status: string }>(
    "SELECT status FROM versions WHERE entry_id = $1 ORDER BY created_at DESC LIMIT 1",
    [created.entry_id],
  )
  expect(version.rows[0]?.status).toBe("published")
  expect(rowsPerInsert.reduce((sum, rows) => sum + rows, 0)).toBe(expectedChunks)
  expect(Math.max(...rowsPerInsert)).toBeLessThanOrEqual(500)
})
