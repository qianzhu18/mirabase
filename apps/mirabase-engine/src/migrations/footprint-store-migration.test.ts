import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "../db/db-contract.js"
import { openDb } from "../db/db.js"

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

test("fresh schema contains the durable footprint storage contract", async () => {

  // Only the current namespace is checked, so parallel schemas cannot make this pass falsely.
  const columns = await db.query<{ readonly column_name: string; readonly is_nullable: string }>(
    `SELECT column_name, is_nullable
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'footprints'
      ORDER BY ordinal_position`,
  )
  const indexes = await db.query<{ readonly indexname: string }>(
    `SELECT indexname
       FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = 'footprints'
      ORDER BY indexname`,
  )

  expect({ columns: columns.rows, indexes: indexes.rows.map((row) => row.indexname) }).toEqual({
    columns: [
      { column_name: "entry_id", is_nullable: "NO" },
      { column_name: "version_id", is_nullable: "NO" },
      { column_name: "tenant", is_nullable: "NO" },
      { column_name: "client_id", is_nullable: "NO" },
      { column_name: "session_id", is_nullable: "NO" },
      { column_name: "source_type", is_nullable: "NO" },
      { column_name: "text", is_nullable: "NO" },
      { column_name: "created_at", is_nullable: "NO" },
      { column_name: "expires_at", is_nullable: "NO" },
    ],
    indexes: ["footprints_expiry_ix", "footprints_pkey", "footprints_scope_created_ix"],
  })
})
