import { expect, test } from "vitest"

import { openDb } from "../db/db.js"
import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import {
  MEMORY_CUE_EMBEDDINGS_CHECKSUM,
  MEMORY_CUE_EMBEDDINGS_MIGRATION,
  MEMORY_CUE_EMBEDDINGS_SQL,
  MEMORY_CUE_EMBEDDINGS_VERSION,
} from "./core-memory-cue-embeddings.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

type TestDb = Awaited<ReturnType<typeof openDb>>

test("core/2 is the cue vector table, frozen and declared compatible with what an older engine does", () => {
  expect(migrationChecksum(MEMORY_CUE_EMBEDDINGS_SQL)).toBe(MEMORY_CUE_EMBEDDINGS_CHECKSUM)
  expect(CORE_MIGRATIONS[MEMORY_CUE_EMBEDDINGS_VERSION - 1]).toBe(MEMORY_CUE_EMBEDDINGS_MIGRATION)
  expect(MEMORY_CUE_EMBEDDINGS_MIGRATION.backwardCompatible).toBe(true)
  expect(backwardCompatibilityViolations(MEMORY_CUE_EMBEDDINGS_MIGRATION)).toEqual([])
  // An older engine's delete of a version cascades into this table: a trigger here would run code it does not know.
  expect(MEMORY_CUE_EMBEDDINGS_SQL).not.toMatch(/CREATE TRIGGER/iu)
})

async function seedVersion(db: TestDb, suffix: string): Promise<{ readonly entryId: string; readonly versionId: string }> {
  const entryId = `ent_cue_${suffix}`
  const versionId = `ver_cue_${suffix}`
  await db.query(
    `INSERT INTO entries (id, tenant, source_type, input_hash, tier, write_intent, memory_confirmed)
     VALUES ($1, 'tenant-cue', 'account_memory', $2, 'memory', 'confirm', TRUE)`,
    [entryId, `hash_${suffix}`],
  )
  await db.query("INSERT INTO versions (id, entry_id, status) VALUES ($1, $2, 'published')", [versionId, entryId])
  return { entryId, versionId }
}

const realArray = (length: number): string => `{${Array.from({ length }, (_unused, index) => String(index / length)).join(",")}}`

async function insertCue(db: TestDb, versionId: string, entryId: string, ordinal: number, cue: string, dims = 8): Promise<void> {
  await db.query(
    `INSERT INTO memory_cue_embeddings (tenant, version_id, ordinal, entry_id, model, cue, vec_f32)
     VALUES ('tenant-cue', $1, $2, $3, 'test-model', $4, $5::real[])`,
    [versionId, ordinal, entryId, cue, realArray(dims)],
  )
}

async function cueCount(db: TestDb): Promise<number> {
  return (await db.query<{ readonly n: number }>("SELECT count(*)::int AS n FROM memory_cue_embeddings")).rows[0]?.n ?? -1
}

test("the table has row-level security forced, bounds its rows, and loses them with their version", async () => {
  const db = await openDb()
  try {
    const flags = await db.query<{ readonly rls: boolean; readonly forced: boolean }>(
      "SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'memory_cue_embeddings'::regclass",
    )
    expect(flags.rows).toEqual([{ rls: true, forced: true }])

    const { entryId, versionId } = await seedVersion(db, "a")
    await insertCue(db, versionId, entryId, 0, "book a restaurant")
    await insertCue(db, versionId, entryId, 1, "点外卖")
    expect(await cueCount(db)).toBe(2)

    // One row per (version, ordinal); ordinals, cue length and vector length are bounded.
    await expect(insertCue(db, versionId, entryId, 1, "again")).rejects.toThrow(/memory_cue_embeddings_pkey/u)
    await expect(insertCue(db, versionId, entryId, 24, "too far")).rejects.toThrow(/memory_cue_embeddings_ordinal_ck/u)
    await expect(insertCue(db, versionId, entryId, 2, "x".repeat(61))).rejects.toThrow(/memory_cue_embeddings_cue_ck/u)
    await expect(insertCue(db, versionId, entryId, 2, "")).rejects.toThrow(/memory_cue_embeddings_cue_ck/u)
    await expect(insertCue(db, versionId, entryId, 2, "short vector", 4)).rejects.toThrow(/memory_cue_embeddings_vec_f32_dim_range_ck/u)
    await expect(insertCue(db, "ver_missing", entryId, 0, "no version")).rejects.toThrow(/memory_cue_embeddings_version_id_fkey/u)

    // Deleting the version (purge, tenant deletion, an older engine) takes the cue rows with it.
    const other = await seedVersion(db, "b")
    await insertCue(db, other.versionId, other.entryId, 0, "plan a trip")
    await db.query("DELETE FROM versions WHERE id = $1", [versionId])
    expect((await db.query("SELECT version_id, ordinal FROM memory_cue_embeddings")).rows).toEqual([{ version_id: other.versionId, ordinal: 0 }])
  } finally {
    await db.close()
  }
}, 120_000)
