import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { loseCommitAckWhen } from "../testing/commit-ack-loss.js"
import { captureOriginOf, readCaptureBytes } from "./capture-origin.js"
import { createEntry, updateEntry } from "./entries.js"

// When COMMIT takes effect but its acknowledgement is lost, the version, capture and parse job exist. Compensation must
// check whether the version was stored before deleting the original, and keep it if it was or if the check fails.

let root: string
let engine: Engine

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-commit-ack-"))
  engine = await createEngine(
    { l0Dir: join(root, "l0"), env: {} },
    { embedder: createHashEmbedder(), reranker: createNoopReranker(), answerer: createNoopAnswerProvider() },
  )
})

afterEach(async () => {
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
})

async function captureReadable(target: Engine, versionId: string): Promise<boolean> {
  const capture = await target.db.query<{ l0_path: string | null; object_ref: string | null }>(
    "SELECT l0_path, object_ref FROM captures WHERE version_id = $1",
    [versionId],
  )
  const row = capture.rows[0]
  if (row === undefined) return false
  try {
    await readCaptureBytes(target, target.tenant, captureOriginOf(row))
    return true
  } catch {
    return false
  }
}

const insertsVersion = (sql: string): boolean => /INSERT INTO versions/u.test(sql)

test("update: a lost commit acknowledgement does not delete the stored version's original", async () => {
  const created = await createEntry(
    engine,
    { input: { kind: "content", content: "第一版正文" }, source: { source_type: "note" }, options: { dedupe: false } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  const lossy = loseCommitAckWhen(engine.db, insertsVersion)
  const flaky: Engine = { ...engine, db: lossy.db }
  await expect(updateEntry(
    flaky,
    created.entry_id,
    { operation: "replace", base_version_id: created.version_id, input: { kind: "content", content: "第二版正文" } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )).rejects.toThrow("Connection terminated")
  expect(lossy.fired()).toBe(true)

  const latest = await engine.db.query<{ latest_version_id: string }>(
    "SELECT latest_version_id FROM entries WHERE id = $1",
    [created.entry_id],
  )
  const versionId = latest.rows[0]!.latest_version_id
  expect(versionId).not.toBe(created.version_id)
  expect(await captureReadable(engine, versionId)).toBe(true)
})

test("create: a lost commit acknowledgement does not delete the stored version's original", async () => {
  const lossy = loseCommitAckWhen(engine.db, insertsVersion)
  const flaky: Engine = { ...engine, db: lossy.db }
  await expect(createEntry(
    flaky,
    { input: { kind: "content", content: "只写一次的正文" }, source: { source_type: "note" }, options: { dedupe: false } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )).rejects.toThrow("Connection terminated")
  expect(lossy.fired()).toBe(true)

  const version = await engine.db.query<{ id: string }>("SELECT id FROM versions ORDER BY created_at DESC LIMIT 1")
  expect(version.rows).toHaveLength(1)
  expect(await captureReadable(engine, version.rows[0]!.id)).toBe(true)
})

function l0Files(): number {
  const dir = join(root, "l0")
  if (!existsSync(dir)) return 0
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith(".meta.json"))
    .length
}

test("a real rollback still removes the original written by this request", async () => {
  const before = l0Files()
  const failing: Engine = {
    ...engine,
    db: {
      ...engine.db,
      transaction: (callback) => engine.db.transaction(async (tx) => {
        await callback(tx)
        throw new Error("rolled back on purpose")
      }),
    },
  }
  await expect(createEntry(
    failing,
    { input: { kind: "content", content: "回滚掉的正文" }, source: { source_type: "note" }, options: { dedupe: false } },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )).rejects.toThrow("rolled back on purpose")
  expect(l0Files()).toBe(before)
})
