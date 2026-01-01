import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Db } from "../db/db.js"
import { createEngine, type Engine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { backfillLegacyLineage } from "./lineage-backfill.js"
import { findArtifact, readArtifactGraph } from "./lineage.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"

let db: Db
let engine: Engine
let l0Dir: string
/**
 * URLs fetched by the snapshot stage. A URL entry enqueues a snapshot job; it is stubbed so these tests never touch
 * DNS.
 */
let snapshotFetches: string[]

const RAW_SENTINEL = "RAW-LINEAGE-CANARY-4f5674"
const SECRET_SENTINEL = "api_key=SECRET-LINEAGE-CANARY"

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: () =>
      Promise.resolve({ content: `${RAW_SENTINEL} ${SECRET_SENTINEL}`, format: "text", title: "Lineage fixture" }),
    parseImage: () => Promise.resolve({ content: RAW_SENTINEL, format: "text" }),
    parsePdf: () => Promise.resolve({ content: RAW_SENTINEL, format: "text" }),
    parseAudio: () => Promise.resolve({ content: RAW_SENTINEL, format: "text" }),
    parseRecord: () => Promise.resolve({ content: RAW_SENTINEL, format: "text" }),
    parseEvent: () => Promise.resolve({ content: RAW_SENTINEL, format: "text" }),
  }
}

beforeEach(async () => {
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-lineage-"))
  snapshotFetches = []
  engine = await createEngine(
    { l0Dir, env: {} },
    {
      parsers: parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      // `.test` is a reserved domain (RFC 6761), so a real fetch could only fail. The stub returns the same result:
      // nothing fetched, no snapshot node.
      snapshotter: {
        fetchPageHtml: (url) => {
          snapshotFetches.push(url)
          return Promise.reject(new Error(`fetch failed: ${url}`))
        },
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  db = engine.db
})

afterEach(async () => {
  await db.close()
  rmSync(l0Dir, { force: true, recursive: true })
})

test("creates the complete lineage schema when an engine database opens", async () => {
  // Given: a fresh engine database migrated during open.
  const expectedRelations = [
    "artifact_derivations",
    "artifact_invalidations",
    "artifacts",
    "backfill_checkpoints",
    "processing_cache",
    "processing_dependencies",
    "processing_runs",
  ]

  // When: the lineage relations of this database are listed.
  const relations = await db.query<{ readonly tablename: string }>(
    `SELECT tablename
       FROM pg_tables
      WHERE schemaname = current_schema()
        AND tablename IN (
          'artifact_derivations',
          'artifact_invalidations',
          'artifacts',
          'backfill_checkpoints',
          'processing_cache',
          'processing_dependencies',
          'processing_runs'
        )
      ORDER BY tablename`,
  )

  // Then: every Task 3 structural relation exists.
  expect(relations.rows.map((row) => row.tablename)).toEqual(expectedRelations)
})

test("records a recursive capture to publication graph without raw or secret material", async () => {
  // Given: one URL capture whose normalized body contains canaries.
  const created = await createEntry(engine, {
    input: { kind: "url", url: "https://example.test/lineage" },
    source: { source_type: "website" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)

  // When: the real worker materializes and publishes every queued stage.
  await processUntilIdle(engine)
  const capture = await db.query<{ readonly id: string }>(
    "SELECT id FROM captures WHERE version_id = $1",
    [created.version_id],
  )
  const captureId = capture.rows[0]?.id
  if (captureId === undefined) throw new Error("capture fixture missing")
  const root = await findArtifact(db, { kind: "capture", sourceTable: "captures", sourceId: captureId })
  if (root === undefined) throw new Error("capture artifact missing")
  const graph = await readArtifactGraph(db, root)
  const storedRows = await db.query<{ readonly value: string }>(
    `SELECT row_to_json(lineage_row)::text AS value
       FROM (
         SELECT id, tenant, entry_id, version_id, job_id, operation, status,
                input_hash, output_hash, processor_name, processor_version,
                model_id, config_hash, error_code
           FROM processing_runs
         UNION ALL
         SELECT id, tenant, entry_id, version_id, NULL, kind, boundary,
                content_hash, NULL, source_table, source_id, media_type,
                model_id, NULL
           FROM artifacts
       ) lineage_row`,
  )

  // Then: the snapshot stage fetched through the injected stub, never the network.
  expect(snapshotFetches).toEqual(["https://example.test/lineage"])
  // Then: all L0/L1/L2 boundaries are linked, and lineage stores hashes only.
  expect(graph.nodes.map(({ boundary, kind }) => ({ boundary, kind }))).toEqual([
    { boundary: "l0_raw", kind: "capture" },
    { boundary: "l2_index", kind: "chunk" },
    { boundary: "l1_normalized", kind: "document" },
    { boundary: "l2_index", kind: "embedding" },
    { boundary: "l2_index", kind: "publication" },
  ])
  const serialized = storedRows.rows.map((row) => row.value).join("\n")
  expect(serialized).not.toContain(RAW_SENTINEL)
  expect(serialized).not.toContain(SECRET_SENTINEL)
}, 15_000)

test("keeps legacy backfill counts and hash stable on rerun", async () => {
  // Given: one fully materialized capture eligible for deterministic backfill.
  await createEntry(engine, {
    input: { kind: "content", content: "stable backfill fixture" },
    source: { source_type: "note" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  await processUntilIdle(engine)

  // When: backfill completes and is invoked again against the same checkpoint.
  const first = await backfillLegacyLineage(engine)
  const before = await db.query<{ readonly artifacts: number; readonly derivations: number; readonly runs: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM artifacts) AS artifacts,
       (SELECT COUNT(*)::int FROM artifact_derivations) AS derivations,
       (SELECT COUNT(*)::int FROM processing_runs) AS runs`,
  )
  const rerun = await backfillLegacyLineage(engine)
  const after = await db.query<{ readonly artifacts: number; readonly derivations: number; readonly runs: number }>(
    `SELECT
       (SELECT COUNT(*)::int FROM artifacts) AS artifacts,
       (SELECT COUNT(*)::int FROM artifact_derivations) AS derivations,
       (SELECT COUNT(*)::int FROM processing_runs) AS runs`,
  )

  // Then: no duplicate rows appear and the terminal checkpoint hash is stable.
  expect(first).toMatchObject({ processed: 1, totalProcessed: 1, completed: true })
  expect(rerun).toEqual({ processed: 0, totalProcessed: 1, completed: true, stateHash: first.stateHash })
  expect(after.rows[0]).toEqual(before.rows[0])
}, 15_000)
