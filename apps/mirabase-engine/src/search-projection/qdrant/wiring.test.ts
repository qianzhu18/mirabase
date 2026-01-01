import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import type { Engine } from "../../engine.js"
import { createEngine } from "../../engine.js"
import { FakeDenseCandidateIndex } from "../../testing/fake-search-index.js"
import { QdrantCandidateIndex } from "./candidate-index.js"
import { QdrantEntryCentroidIndex } from "./centroid-candidate-index.js"
import { QdrantProjectionStore } from "./projection-store.js"

/**
 * Wiring switch: the write and read paths share `MIRABASE_SEARCH_PROJECTION_STORE`.
 */

let root: string
const engines: Engine[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mirabase-qdrant-wiring-"))
})

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.db.close()
  rmSync(root, { recursive: true, force: true })
})

async function openEngine(env: Record<string, string | undefined>, overrides = {}): Promise<Engine> {
  const engine = await createEngine({ l0Dir: join(root, "l0"), env: { MIRABASE_EMBEDDING: "hash", ...env } }, overrides)
  engines.push(engine)
  return engine
}

test("nothing is wired by default: candidateIndex and entryCentroidCandidateIndex are undefined", async () => {
  const engine = await openEngine({})
  expect(engine.candidateIndex).toBeUndefined()
  expect(engine.entryCentroidCandidateIndex).toBeUndefined()
})

test("a Qdrant URL without the switch does not wire the read path", async () => {
  // Switching the read path to the external index must be explicit; setting `MIRABASE_QDRANT_URL` alone must not do it.
  const engine = await openEngine({ MIRABASE_QDRANT_URL: "http://127.0.0.1:6333" })
  expect(engine.searchIndex).toBeUndefined()
  expect(engine.candidateIndex).toBeUndefined()
  expect(engine.entryCentroidCandidateIndex).toBeUndefined()
})

test("the switch wires all four Qdrant ports: write and read paths for chunks and centroids", async () => {
  // Without these assertions the wiring in `createEngine` could be replaced by `undefined` and every Qdrant test would
  // still pass, because the live tests construct adapters directly. Construction does no network I/O, so the address
  // need not exist.
  const engine = await openEngine({
    MIRABASE_SEARCH_PROJECTION_STORE: "qdrant",
    MIRABASE_QDRANT_URL: "http://127.0.0.1:6333",
  })
  expect(engine.candidateIndex).toBeInstanceOf(QdrantCandidateIndex)
  expect(engine.entryCentroidCandidateIndex).toBeInstanceOf(QdrantEntryCentroidIndex)
  expect(engine.searchIndex).toBeInstanceOf(QdrantProjectionStore)
})

test("selecting qdrant without a URL fails at startup", async () => {
  await expect(openEngine({ MIRABASE_SEARCH_PROJECTION_STORE: "qdrant" })).rejects.toThrow(/MIRABASE_QDRANT_URL/)
})

test("an injected implementation does not require a URL", async () => {
  const candidateIndex = new FakeDenseCandidateIndex()
  const engine = await openEngine({}, { candidateIndex })
  expect(engine.candidateIndex).toBe(candidateIndex)
})
