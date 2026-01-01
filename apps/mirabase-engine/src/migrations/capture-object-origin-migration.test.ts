import { expect, test } from "vitest"

import { openDb } from "../db/db.js"

async function seedVersion(db: Awaited<ReturnType<typeof openDb>>, suffix: string): Promise<string> {
  await db.query(
    `INSERT INTO entries (id, tenant, source_type, input_hash, tier, write_intent)
     VALUES ($1, 'tenant-acme', 'markdown', $2, 'knowledge', 'append')`,
    [`ent_${suffix}`, `hash_${suffix}`],
  )
  await db.query("INSERT INTO versions (id, entry_id, status) VALUES ($1, $2, 'accepted')", [
    `ver_${suffix}`,
    `ent_${suffix}`,
  ])
  return `ver_${suffix}`
}

test("a capture can have only an external object reference and no local L0 path", async () => {
  const db = await openDb()
  try {
    const versionId = await seedVersion(db, "obj")

    await db.query(
      `INSERT INTO captures (id, version_id, kind, object_ref, meta)
       VALUES ('cap_obj', $1, 'file', 't/acme/u/upl_1', '{"kind":"file"}'::jsonb)`,
      [versionId],
    )

    const row = await db.query<{ readonly l0_path: string | null; readonly object_ref: string | null }>(
      "SELECT l0_path, object_ref FROM captures WHERE id = 'cap_obj'",
    )
    expect(row.rows[0]).toEqual({ l0_path: null, object_ref: "t/acme/u/upl_1" })
  } finally {
    await db.close()
  }
})

test("a capture has exactly one original: both columns empty or both set are rejected", async () => {
  const db = await openDb()
  try {
    const versionId = await seedVersion(db, "ck")

    const neither = db.query(
      "INSERT INTO captures (id, version_id, kind) VALUES ('cap_none', $1, 'file')",
      [versionId],
    )
    const both = db.query(
      `INSERT INTO captures (id, version_id, kind, l0_path, object_ref)
       VALUES ('cap_both', $1, 'file', 'files/abc', 't/acme/u/upl_2')`,
      [versionId],
    )

    // Enforced by the database so that no read site has to decide which original is real.
    await expect(neither).rejects.toThrow()
    await expect(both).rejects.toThrow()
  } finally {
    await db.close()
  }
})

test("the external object reference has its own partial index", async () => {
  const db = await openDb()
  try {
    const indexes = await db.query<{ readonly indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'captures'`,
    )

    // The shared-reference check in `release-objects.ts` runs on every delete and must not scan the whole table.
    expect(indexes.rows.map((row) => row.indexname)).toContain("captures_object_ref_ix")
  } finally {
    await db.close()
  }
})
