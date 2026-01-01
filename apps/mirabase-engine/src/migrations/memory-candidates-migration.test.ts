import { expect, test } from "vitest"

import { openDb } from "../db/db.js"

test("memory candidates migration creates tenant/principal-owned governance state", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly column_name: string; readonly is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'memory_candidates'
        ORDER BY ordinal_position`,
    )
    expect(columns.rows.map((row) => `${row.column_name}:${row.is_nullable}`)).toEqual([
      "id:NO",
      "tenant:NO",
      "principal_id:NO",
      "title:NO",
      "content:NO",
      "source_reference:YES",
      "supporting_entry_ids:NO",
      "status:NO",
      "idempotency_key:NO",
      "confirmed_entry_id:YES",
      "confirmed_version_id:YES",
      "confirmed_job_id:YES",
      "governance_note:YES",
      "created_at:NO",
      "updated_at:NO",
      "confirmed_at:YES",
    ])

    const indexes = await db.query<{ readonly indexname: string }>(
      `SELECT indexname
         FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'memory_candidates'`,
    )
    expect(new Set(indexes.rows.map((row) => row.indexname))).toEqual(
      new Set([
        "memory_candidates_pkey",
        "memory_candidates_tenant_principal_idempotency_key_key",
        "memory_candidates_tenant_status_ix",
        "memory_candidates_principal_ix",
      ]),
    )
  } finally {
    await db.close()
  }
})
