import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, test } from "vitest"

import type { Queryable } from "@mirabase/database"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { chunkIndexText } from "@mirabase/lexical"
import { createHashEmbedder, type Embedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry, updateEntry } from "../entries/entries.js"
import { storeBlobBytes } from "../entries/l0.js"
import type { Engine } from "../engine.js"
import { createEngine, withEngineTenant } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { reprocessEntry } from "../processing/reprocess.js"
import { readReusableVectors, REUSE_TWIN_CHUNKS_SQL, REUSE_TWIN_VERSIONS_SQL } from "./stage-index.js"

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ title: "URL", content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

type RecordingEmbedder = Embedder & { readonly embedded: string[] }

function recordingEmbedder(): RecordingEmbedder {
  const inner = createHashEmbedder()
  const embedded: string[] = []
  return {
    model: inner.model,
    embedded,
    embed(texts, kind, signal) {
      if (kind === "document") embedded.push(...texts)
      return inner.embed(texts, kind, signal)
    },
  }
}

let root: string | undefined
let engine: Engine | undefined
let embedder: RecordingEmbedder

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { recursive: true, force: true })
  engine = undefined
  root = undefined
})

async function start(): Promise<void> {
  root = mkdtempSync(join(tmpdir(), "mirabase-index-reuse-"))
  embedder = recordingEmbedder()
  engine = await createEngine(
    // Summaries and classification are off: only the index stage is under test.
    { l0Dir: join(root, "l0"), env: { MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY: "off" } },
    {
      parsers: parsers(),
      embedder,
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
}

/**
 * Each paragraph exceeds the chunker's target length, so each is one chunk and editing a paragraph changes one chunk.
 */
function paragraphs(count: number, changed?: number): string {
  return Array.from({ length: count }, (_, index) =>
    `${index === changed ? "【改过】" : ""}第${index + 1}段。${"这一段讲一件具体的事，句子完整。".repeat(40)}`,
  ).join("\n\n")
}

/** `title` goes through write metadata: it is stored in provenance and parse uses it as `documents.title`. */
async function write(content: string, key: string, title?: string): Promise<string> {
  const receipt = await createEntry(
    engine!,
    {
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: key,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
    title === undefined ? undefined : { title },
  )
  return receipt.entry_id
}

async function rewrite(entryId: string, content: string, title?: string): Promise<string> {
  const current = await engine!.db.query<{ latest_version_id: string }>(
    "SELECT latest_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  const receipt = await updateEntry(
    engine!,
    entryId,
    {
      operation: "replace",
      base_version_id: current.rows[0]!.latest_version_id,
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
    title === undefined ? undefined : { title },
  )
  if (receipt === undefined) throw new Error("update produced no receipt")
  return receipt.version_id
}

async function searchRows(versionId: string): Promise<{ chunks: number; embeddings: number; centroids: number }> {
  const result = await engine!.db.query<{ chunks: number; embeddings: number; centroids: number }>(
    `SELECT (SELECT count(*)::int FROM chunks WHERE version_id = $1) AS chunks,
            (SELECT count(*)::int FROM embeddings e JOIN chunks c ON c.id = e.chunk_id WHERE c.version_id = $1) AS embeddings,
            (SELECT count(*)::int FROM doc_embeddings WHERE version_id = $1) AS centroids`,
    [versionId],
  )
  return result.rows[0]!
}

test("a new version with one paragraph changed embeds only that chunk and reuses the previous version's vectors for the rest", async () => {
  await start()
  const entryId = await write(paragraphs(6), "reuse-1")
  await processUntilIdle(engine!)
  const firstRound = embedder.embedded.length
  expect(firstRound).toBeGreaterThanOrEqual(6)

  await rewrite(entryId, paragraphs(6, 3))
  await processUntilIdle(engine!)
  const secondRound = embedder.embedded.slice(firstRound)
  expect(secondRound.length).toBeGreaterThan(0)
  expect(secondRound.length).toBeLessThan(firstRound)
  expect(secondRound.every((text) => text.includes("【改过】"))).toBe(true)

  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  const rows = await searchRows(current.rows[0]!.current_version_id)
  expect(rows.chunks).toBeGreaterThanOrEqual(6)
  expect(rows.embeddings).toBe(rows.chunks)
})

test("after publish, versions that are neither current nor latest keep no chunks, vectors or centroids", async () => {
  await start()
  const entryId = await write(paragraphs(3), "prune-1")
  await processUntilIdle(engine!)
  const v1 = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  const firstVersion = v1.rows[0]!.current_version_id
  expect((await searchRows(firstVersion)).chunks).toBeGreaterThan(0)

  const secondVersion = await rewrite(entryId, paragraphs(3, 1))
  await processUntilIdle(engine!)
  expect(await searchRows(firstVersion)).toEqual({ chunks: 0, embeddings: 0, centroids: 0 })
  const current = await searchRows(secondVersion)
  expect(current.chunks).toBeGreaterThan(0)
  expect(current.embeddings).toBe(current.chunks)
  expect(current.centroids).toBe(1)

  // The text of old versions (documents) is not deleted: version history still reads it.
  const documents = await engine!.db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM documents WHERE version_id = $1",
    [firstVersion],
  )
  expect(documents.rows[0]?.count).toBe(1)
})

test("the current version keeps its retrieval data while a new version is still processing", async () => {
  await start()
  const entryId = await write(paragraphs(2), "prune-2")
  await processUntilIdle(engine!)
  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  const published = current.rows[0]!.current_version_id
  await rewrite(entryId, paragraphs(2, 0))
  // The worker does not run: the new version stays at accepted and the current version remains the one retrieval
  // serves.
  expect((await searchRows(published)).chunks).toBeGreaterThan(0)
})

test("a new version with only the title changed is embedded in full, because the index text includes the title", async () => {
  await start()
  const content = paragraphs(4)
  const entryId = await write(content, "reuse-title-1", "旧标题")
  await processUntilIdle(engine!)
  const firstRound = embedder.embedded.length
  expect(firstRound).toBeGreaterThanOrEqual(4)
  expect(embedder.embedded.every((text) => text.startsWith("旧标题\n"))).toBe(true)

  const secondVersion = await rewrite(entryId, content, "新标题")
  await processUntilIdle(engine!)
  const secondRound = embedder.embedded.slice(firstRound)

  expect(secondRound).toHaveLength(firstRound)
  expect(secondRound.every((text) => text.startsWith("新标题\n"))).toBe(true)
  const rows = await searchRows(secondVersion)
  expect(rows.chunks).toBe(firstRound)
  expect(rows.embeddings).toBe(rows.chunks)
})

test("an explicit reprocess does not reuse old vectors and embeds the whole unchanged text again", async () => {
  await start()
  const entryId = await write(paragraphs(4), "reuse-reprocess-1")
  await processUntilIdle(engine!)
  const firstRound = embedder.embedded.length
  expect(firstRound).toBeGreaterThanOrEqual(4)

  // Same original and parameters: the chunk text is identical to the previous version, so by index text alone
  // everything could be reused.
  const reprocess = await reprocessEntry(engine!, entryId, { idempotency_key: "reuse-reprocess-once" })
  expect(reprocess.cacheHit).toBe(false)
  const target = await engine!.db.query<{ target_version_id: string }>(
    "SELECT target_version_id FROM reprocess_requests WHERE id = $1",
    [reprocess.reprocessId],
  )
  expect(target.rows[0]?.target_version_id).toBe(reprocess.targetVersionId)
  await processUntilIdle(engine!)

  const secondRound = embedder.embedded.slice(firstRound)
  expect(secondRound).toHaveLength(firstRound)
  expect([...secondRound].sort()).toEqual([...embedder.embedded.slice(0, firstRound)].sort())

  const current = await engine!.db.query<{ current_version_id: string }>(
    "SELECT current_version_id FROM entries WHERE id = $1",
    [entryId],
  )
  expect(current.rows[0]?.current_version_id).toBe(reprocess.targetVersionId)
  const rows = await searchRows(reprocess.targetVersionId)
  expect(rows.chunks).toBe(firstRound)
  expect(rows.embeddings).toBe(rows.chunks)
})

async function writeFile(target: Engine, bytes: Uint8Array, key: string): Promise<string> {
  const fileId = await storeBlobBytes(target.l0, bytes, "text/plain", "same.txt")
  const receipt = await createEntry(
    target,
    {
      input: { kind: "file", file_id: fileId },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: key,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  return receipt.entry_id
}

test("a second file with identical bytes in the same tenant reuses the first file's vectors, while another tenant's identical bytes are embedded", async () => {
  await start()
  const bytes = new TextEncoder().encode(paragraphs(5))
  const first = await writeFile(engine!, bytes, "twin-1")
  await processUntilIdle(engine!)
  const firstRound = embedder.embedded.length
  expect(firstRound).toBeGreaterThanOrEqual(5)

  const second = await writeFile(engine!, bytes, "twin-2")
  await processUntilIdle(engine!)
  expect(second).not.toBe(first)
  expect(embedder.embedded.length).toBe(firstRound)
  const current = await engine!.db.query<{ current_version_id: string }>("SELECT current_version_id FROM entries WHERE id = $1", [second])
  const rows = await searchRows(current.rows[0]!.current_version_id)
  expect(rows.chunks).toBe(firstRound)
  expect(rows.embeddings).toBe(rows.chunks)

  const other = withEngineTenant(engine!, "tenant_twin_other")
  await writeFile(other, bytes, "twin-other-1")
  await processUntilIdle(engine!)
  expect(embedder.embedded.length).toBe(firstRound * 2)
})

test("with three originals of identical bytes only one copy's vectors are read, and the next is read only when that copy was embedded by another model", async () => {
  await start()
  const bytes = new TextEncoder().encode(paragraphs(5))
  const twins: string[] = []
  for (const key of ["three-1", "three-2", "three-3"]) twins.push(await writeFile(engine!, bytes, key))
  await processUntilIdle(engine!)
  const fourth = await writeFile(engine!, bytes, "three-4")
  const version = (await engine!.db.query<{ readonly id: string }>("SELECT id FROM versions WHERE entry_id = $1", [fourth])).rows[0]!.id
  const chunks = (await engine!.db.query<{ readonly text: string }>(
    "SELECT c.text FROM chunks c JOIN entries e ON e.id = c.entry_id AND e.id = $1 ORDER BY c.seq", [twins[0]])).rows.map((row) => row.text)
  expect(chunks.length).toBeGreaterThanOrEqual(5)
  const title = (await engine!.db.query<{ readonly title: string | null }>(
    "SELECT d.title FROM documents d JOIN versions v ON v.id = d.version_id AND v.entry_id = $1", [twins[0]])).rows[0]!.title
  /**
   * Counts how many times the statement that reads the original's chunks runs and how many rows it returns in total.
   */
  const counting = (): { readonly db: Queryable; readonly reads: number[] } => {
    const reads: number[] = []
    return {
      reads,
      db: {
        query: async <Row>(sql: string, params?: unknown[]) => {
          const result = await engine!.db.query<Row>(sql, params)
          if (sql === REUSE_TWIN_CHUNKS_SQL) reads.push(result.rows.length)
          return result
        },
        exec: (sql: string) => engine!.db.exec(sql),
      },
    }
  }
  const input = {
    entryId: fourth, versionId: version, tenant: engine!.tenant, model: embedder.model, dimension: 1024,
    texts: chunks, indexTexts: chunks.map((text) => chunkIndexText(title, text)),
  }
  const first = counting()
  const reusable = await readReusableVectors(first.db, input)
  expect(reusable.size).toBe(chunks.length)
  expect(first.reads).toEqual([chunks.length])
  // The first copy read is changed to one embedded by another model: it cannot cover the chunks, so the next copy is
  // read and no result is missing.
  const order = (await engine!.db.query<{ readonly id: string }>(REUSE_TWIN_VERSIONS_SQL, [version, engine!.tenant])).rows.map((row) => row.id)
  expect(order).toHaveLength(3)
  await engine!.db.query("UPDATE embeddings SET model = 'another-model' WHERE chunk_id IN (SELECT id FROM chunks WHERE version_id = $1)", [order[0]])
  const second = counting()
  expect((await readReusableVectors(second.db, input)).size).toBe(chunks.length)
  expect(second.reads).toEqual([0, chunks.length])
  // Through the whole pipeline, the fourth copy embeds no chunk.
  const before = embedder.embedded.length
  await processUntilIdle(engine!)
  expect(embedder.embedded.length).toBe(before)
})
