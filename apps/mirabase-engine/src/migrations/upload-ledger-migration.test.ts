import { expect, test } from "vitest"

import { openDb } from "../db/db.js"

test("upload ledger migration creates the tenant/principal-owned pending-upload record", async () => {
  const db = await openDb()
  try {
    const columns = await db.query<{ readonly column_name: string; readonly is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'upload_ledger'
        ORDER BY ordinal_position`,
    )

    // The three ids that are filled in on completion are nullable.
    expect(columns.rows.map((row) => `${row.column_name}:${row.is_nullable}`)).toEqual([
      "id:NO",
      "tenant:NO",
      "principal_id:NO",
      "object_ref:YES",
      "library_id:NO",
      "operation:NO",
      "source_type:NO",
      "title:NO",
      "file_name:NO",
      "media_type:NO",
      "content_length:NO",
      "checksum_sha256:NO",
      "target_entry_id:YES",
      "target_base_version_id:YES",
      "correction_reason:YES",
      "status:NO",
      "idempotency_key:NO",
      "completion_idempotency_key:YES",
      "entry_id:YES",
      "version_id:YES",
      "job_id:YES",
      "expires_at:NO",
      "created_at:NO",
      "updated_at:NO",
      "multipart_upload_id:YES",
      "transfer_mode:NO",
      "cleanup_claim_token:YES",
      "cleanup_claim_expires_at:YES",
      "cleanup_attempts:NO",
      "cleanup_last_error:YES",
      "cleanup_next_attempt_at:NO",
      "cleanup_terminal_at:YES",
      "cleanup_terminal_reason:YES",
      "completion_receipt:YES",
      "unused_origin:NO",
      "target_path:YES",
      "target_branch_id:YES",
      "target_mode:YES",
    ])
  } finally {
    await db.close()
  }
})

test("upload ledger migration names the idempotency constraint and the orphan sweep index", async () => {
  const db = await openDb()
  try {
    const indexes = await db.query<{ readonly indexname: string }>(
      `SELECT indexname
         FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'upload_ledger'`,
    )
    const constraints = await db.query<{ readonly conname: string }>(
      `SELECT conname
         FROM pg_constraint
        WHERE conrelid = format('%I.upload_ledger', current_schema())::regclass
          AND contype = 'u'
          AND pg_get_constraintdef(oid) = 'UNIQUE (tenant, principal_id, idempotency_key)'`,
    )

    // The idempotency constraint is named explicitly (PostgreSQL auto names are built from columns and truncated at 63
    // characters), and orphan reclaim has its own composite index.
    expect(new Set(indexes.rows.map((row) => row.indexname))).toEqual(
      new Set([
        "upload_ledger_pkey",
        "upload_ledger_tenant_principal_idempotency_key_key",
        "upload_ledger_orphan_ix",
        "upload_ledger_expired_cleanup_claim_ix",
      ]),
    )
    expect(constraints.rows.map((row) => row.conname)).toEqual([
      "upload_ledger_tenant_principal_idempotency_key_key",
    ])
  } finally {
    await db.close()
  }
})

test("upload ledger migration refuses a completed row that has no object reference", async () => {
  // A row marked completed before it was signed, so the object store holds no bytes for it.
  const db = await openDb()
  try {
    const insert = db.query(
      `INSERT INTO upload_ledger (
         id, tenant, principal_id, library_id, operation, source_type, title,
         file_name, media_type, content_length, checksum_sha256, status,
         idempotency_key, expires_at
       ) VALUES (
         'upl_bad', 'tenant-acme', 'principal-alice', 'lib_1', 'create', 'pdf', 'T',
         'a.pdf', 'application/pdf', 42, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
         'completed', 'key-1', now()
       )`,
    )

    await expect(insert).rejects.toThrow()
  } finally {
    await db.close()
  }
})

test("upload ledger migration requires a base version for every non-create operation", async () => {
  const db = await openDb()
  try {
    const insert = db.query(
      `INSERT INTO upload_ledger (
         id, tenant, principal_id, library_id, operation, source_type, title,
         file_name, media_type, content_length, checksum_sha256,
         idempotency_key, expires_at
       ) VALUES (
         'upl_bad2', 'tenant-acme', 'principal-alice', 'lib_1', 'replace', 'pdf', 'T',
         'a.pdf', 'application/pdf', 42, 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
         'key-2', now()
       )`,
    )

    // An upload without a write target is rejected: it would have nowhere to go on completion.
    await expect(insert).rejects.toThrow()
  } finally {
    await db.close()
  }
})
