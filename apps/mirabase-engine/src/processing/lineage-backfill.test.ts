import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { afterEach, expect, test } from "vitest"

import { createEngine, type Engine } from "../engine.js"
import { bindDbToScope } from "@mirabase/database"
import type { Db } from "@mirabase/database"
import { L0Store } from "../entries/l0.js"
import { hashParts } from "./lineage-hash.js"
import { backfillLegacyLineage } from "./lineage-backfill.js"

let engine: Engine | undefined
let root: string | undefined

/**
 * A cross-tenant handle for fixture inserts and assertions. The backfill spans tenants, while `engine.db` is bound to
 * the process tenant and RLS would reject or hide rows of other tenants.
 */
function admin(): Db {
  if (engine === undefined) throw new Error("fixture: engine not created yet")
  return bindDbToScope(engine.db, { kind: "all", reason: "lineage-backfill-test" })
}

afterEach(async () => {
  await engine?.db.close()
  if (root !== undefined) rmSync(root, { force: true, recursive: true })
  engine = undefined
  root = undefined
})

async function seedVersion(versionId: string, suffix: string, tenant = "tenant_local"): Promise<void> {
  if (engine === undefined || root === undefined) throw new Error("fixture is not initialized")
  const entryId = `entry-${suffix}`
  const captureId = `capture-${suffix}`
  const documentId = `document-${suffix}`
  const chunkId = `chunk-${suffix}`
  const capturePath = `captures/${captureId}.txt`
  const snapshotPath = `snapshots/${versionId}.html`
  const l0 = new L0Store(join(root, "l0"))
  await l0.put(capturePath, `RAW-${suffix}`, { kind: "content", version_id: versionId })
  await l0.put(snapshotPath, `<html>RAW-${suffix}</html>`, { kind: "snapshot", version_id: versionId })
  await admin().query(
    `INSERT INTO entries (id, tenant, source_type, input_hash, write_intent)
     VALUES ($1, $3, 'api', $2, 'publish')`,
    [entryId, hashParts(["entry", entryId]), tenant],
  )
  await admin().query(
    `INSERT INTO versions (id, entry_id, status, capture_id, published_at)
     VALUES ($1, $2, 'published', $3, now())`,
    [versionId, entryId, captureId],
  )
  await admin().query(
    `INSERT INTO captures (id, version_id, kind, l0_path, meta)
     VALUES ($1, $2, 'content', $3, '{"mime":"api_key=SECRET-LINEAGE-CANARY"}'::jsonb)`,
    [captureId, versionId, capturePath],
  )
  await admin().query(
    `INSERT INTO documents (id, version_id, title, content, content_format)
     VALUES ($1, $2, $3, $4, 'text')`,
    [documentId, versionId, `Title ${suffix}`, `Document ${suffix}`],
  )
  await admin().query(
    `INSERT INTO chunks (id, entry_id, version_id, document_id, seq, text, fts)
     VALUES ($1, $2, $3, $4, 0, $5, to_tsvector('simple', $5))`,
    [chunkId, entryId, versionId, documentId, `Chunk ${suffix}`],
  )
  await admin().query(
    `INSERT INTO embeddings (chunk_id, model, vec_f32)
     VALUES ($1, 'qa-model', $2::real[])`,
    [chunkId, `{${new Array(1024).fill("0").join(",")}}`],
  )
}

test("resumes one-version transactions with stable idempotent state", async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-backfill-"))
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  await seedVersion("version-a", "a")
  await seedVersion("version-b", "b")

  const interrupted = await backfillLegacyLineage(engine, { maxVersions: 1 })
  expect(interrupted).toMatchObject({ processed: 1, totalProcessed: 1, completed: false })
  expect((await admin().query<{ readonly count: number }>("SELECT COUNT(*)::int AS count FROM artifacts")).rows[0]?.count).toBe(6)

  await engine.db.close()
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} })
  const resumed = await backfillLegacyLineage(engine)
  expect(resumed).toMatchObject({ processed: 1, totalProcessed: 2, completed: true })
  const rerun = await backfillLegacyLineage(engine)
  expect(rerun).toEqual({ processed: 0, totalProcessed: 2, completed: true, stateHash: resumed.stateHash })
  expect((await admin().query<{ readonly count: number }>("SELECT COUNT(*)::int AS count FROM artifacts")).rows[0]?.count).toBe(12)
  const serialized = (
    await admin().query<{ readonly value: string }>(
      "SELECT row_to_json(a)::text AS value FROM artifacts a UNION ALL SELECT row_to_json(r)::text FROM processing_runs r",
    )
  ).rows.map((row) => row.value).join("\n")
  expect(serialized).not.toContain("RAW-a")
  expect(serialized).not.toContain("RAW-b")
  expect(serialized).not.toContain("SECRET-LINEAGE-CANARY")
}, 30000)

test("the backfill covers all tenants and keeps a cursor per tenant", async () => {
  // The process tenant is a third value, and two tenants each have one existing version. The version id of alpha sorts
  // after that of beta: with a shared `cursor_version_id`, finishing alpha would move the cursor past beta's version,
  // which would then be skipped silently.
  root = mkdtempSync(join(tmpdir(), "mirabase-lineage-tenancy-"))
  engine = await createEngine({
    dataDir: join(root, "db"),
    l0Dir: join(root, "l0"),
    env: { MIRABASE_TENANT: "tenant_process" },
  })
  await seedVersion("ver_ffff0001", "alpha", "tenant_alpha")
  await seedVersion("ver_00000001", "beta", "tenant_beta")

  const result = await backfillLegacyLineage(engine)

  expect(result).toMatchObject({ processed: 2, totalProcessed: 2, completed: true })
  const perVersion = await admin().query<{ readonly version_id: string; readonly count: number }>(
    "SELECT version_id, COUNT(*)::int AS count FROM artifacts GROUP BY version_id ORDER BY version_id",
  )
  expect(perVersion.rows).toEqual([
    { version_id: "ver_00000001", count: 6 },
    { version_id: "ver_ffff0001", count: 6 },
  ])
}, 30000)
