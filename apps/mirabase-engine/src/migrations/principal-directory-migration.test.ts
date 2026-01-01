import { expect, test } from "vitest"

import { CAPABILITIES } from "../access/auth/model.js"
import { openDb } from "../db/db.js"

test("principal directory migration creates the identity → principal → tenant chain", async () => {
  const db = await openDb()
  try {
    const principals = await db.query<{ readonly column_name: string; readonly is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'principals'
        ORDER BY ordinal_position`,
    )
    const identities = await db.query<{ readonly column_name: string; readonly is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'principal_identities'
        ORDER BY ordinal_position`,
    )

    expect(principals.rows.map((row) => `${row.column_name}:${row.is_nullable}`)).toEqual([
      "id:NO",
      "tenant:NO",
      "roles:NO",
      "entitlements:NO",
      "capabilities:NO",
      "created_at:NO",
      "updated_at:NO",
      // The principal that created it, nullable (a team Admin manages only the agents it created).
      "created_by:YES",
    ])
    expect(identities.rows.map((row) => `${row.column_name}:${row.is_nullable}`)).toEqual([
      "issuer:NO",
      "subject:NO",
      "principal_id:NO",
      "created_at:NO",
    ])
  } finally {
    await db.close()
  }
})

test("principal directory migration names every constraint it expects operators to reference", async () => {
  const db = await openDb()
  try {
    const constraints = await db.query<{ readonly conname: string }>(
      `SELECT conname
         FROM pg_constraint
        WHERE conrelid IN (
                format('%I.principals', current_schema())::regclass,
                format('%I.principal_identities', current_schema())::regclass
              )
          AND contype IN ('p', 'u', 'c', 'f')`,
    )

    // No auto-generated names: PostgreSQL builds them from column names and truncates at 63 characters, so operations
    // and guard tests cannot reference them.
    expect(new Set(constraints.rows.map((row) => row.conname))).toEqual(
      new Set([
        "principals_pkey",
        "principals_id_ck",
        "principals_tenant_ck",
        "principals_roles_ck",
        "principals_entitlements_ck",
        "principals_capabilities_ck",
        "principals_tenant_id_uq",
        "principal_identities_pkey",
        "principal_identities_issuer_ck",
        "principal_identities_subject_ck",
        "principal_identities_principal_id_fkey",
      ]),
    )
  } finally {
    await db.close()
  }
})

test("principal directory migration pins the capability domain to the code's Capability union", async () => {
  const db = await openDb()
  try {
    await db.query("INSERT INTO principals (id, tenant) VALUES ('p_domain', 't_domain')")

    const allKnown = db.query("UPDATE principals SET capabilities = $1 WHERE id = 'p_domain'", [
      [...CAPABILITIES],
    ])
    const invented = db.query("UPDATE principals SET capabilities = $1 WHERE id = 'p_domain'", [
      ["knowledge:read", "knowledge:delete"],
    ])

    // The value set is a CHECK, not free text: adding a capability in code requires a migration, and this test is the
    // reminder.
    await expect(allKnown).resolves.toBeDefined()
    await expect(invented).rejects.toThrow()
  } finally {
    await db.close()
  }
})

test("principal directory migration keeps one external identity pointing at one principal", async () => {
  const db = await openDb()
  try {
    await db.query("INSERT INTO principals (id, tenant) VALUES ('p_a', 't_a'), ('p_b', 't_b')")
    await db.query(
      `INSERT INTO principal_identities (issuer, subject, principal_id)
       VALUES ('https://idp.example.test', 'sub-1', 'p_a')`,
    )

    const duplicate = db.query(
      `INSERT INTO principal_identities (issuer, subject, principal_id)
       VALUES ('https://idp.example.test', 'sub-1', 'p_b')`,
    )
    // The same subject under another IdP is a different person and must be allowed.
    const otherIssuer = db.query(
      `INSERT INTO principal_identities (issuer, subject, principal_id)
       VALUES ('https://other-idp.example.test', 'sub-1', 'p_b')`,
    )

    await expect(duplicate).rejects.toThrow()
    await expect(otherIssuer).resolves.toBeDefined()
  } finally {
    await db.close()
  }
})
