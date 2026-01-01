import { expect, test } from "vitest"

import { openDb } from "../db/db.js"

test("tenant cleanup coordination has durable command and row leases plus a projection work item", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly table_name: string; readonly column_name: string }>(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND (
            (table_name = 'tenant_lifecycle_state'
              AND column_name = ANY($1::text[]))
            OR
            (table_name = ANY($2::text[])
              AND column_name = ANY($3::text[]))
          )
        ORDER BY table_name, column_name`,
      [
        ["cleanup_owner_token", "cleanup_owner_pid", "cleanup_lease_expires_at"],
        ["host_content_blob_cleanup_outbox", "tenant_deletion_cleanup_outbox"],
        ["claim_token", "claim_expires_at"],
      ],
    )
    expect(columns.rows).toEqual([
      { table_name: "host_content_blob_cleanup_outbox", column_name: "claim_expires_at" },
      { table_name: "host_content_blob_cleanup_outbox", column_name: "claim_token" },
      { table_name: "tenant_deletion_cleanup_outbox", column_name: "claim_expires_at" },
      { table_name: "tenant_deletion_cleanup_outbox", column_name: "claim_token" },
      { table_name: "tenant_lifecycle_state", column_name: "cleanup_lease_expires_at" },
      { table_name: "tenant_lifecycle_state", column_name: "cleanup_owner_pid" },
      { table_name: "tenant_lifecycle_state", column_name: "cleanup_owner_token" },
    ])

    const kind = await db.query<{ readonly definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = 'tenant_deletion_cleanup_outbox'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%kind%'`,
    )
    expect(kind.rows[0]?.definition).toContain("projection")
  } finally {
    await db.close()
  }
})
