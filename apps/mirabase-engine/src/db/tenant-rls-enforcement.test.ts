/**
 * Mutation tests: SQL that deliberately omits the tenant filter, to prove the database blocks it.
 *
 * Do not fix the SQL in these cases: the wrong statements are the subject under test.
 */

import { expect, test } from "vitest"

import { openDb } from "./db.js"
import type { Db } from "@mirabase/database"
import { createClientDb } from "./db-pg.js"
import { probeRowLevelSecurity } from "./db-rls-guard.js"
import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"
import { connectTestPg } from "../testing/pg-test-config.js"

const ALICE = "tenant-alice"
const BOB = "tenant-bob"

async function currentSchemaOf(db: Db): Promise<string> {
  const result = await db.query<{ readonly schema: string }>("SELECT current_schema() AS schema")
  const schema = result.rows[0]?.schema
  if (schema === undefined) throw new Error("current_schema() returned no row")
  return schema
}

async function seedTwoTenants(db: Db): Promise<void> {
  await runAcrossAllTenants("test-seed", () =>
    db.query(
      // `tier` and `write_intent` use the default knowledge pair; the CHECK from migration 0006 requires them to match.
      `INSERT INTO entries (id, tenant, input_hash, source_type, tier, write_intent)
       VALUES ('e-alice', $1, 'h1', 'api', 'knowledge', 'append'),
              ('e-bob', $2, 'h2', 'api', 'knowledge', 'append')`,
      [ALICE, BOB],
    ),
  )
}

test("the test role is itself subject to RLS", async () => {
  const db = await openDb()
  try {
    const probe = await probeRowLevelSecurity(db)
    // A superuser or BYPASSRLS role bypasses every policy, which would make all assertions below vacuous.
    expect(probe.superuser).toBe(false)
    expect(probe.bypass_rls).toBe(false)
    expect(probe.active).toBe(true)
  } finally {
    await db.close()
  }
})

test("a SELECT without a tenant filter sees only the current tenant's rows", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)

    const leaked = await runInTenantScope(ALICE, () =>
      db.query<{ readonly id: string }>("SELECT id FROM entries ORDER BY id"),
    )

    expect(leaked.rows.map((row) => row.id)).toEqual(["e-alice"])
  } finally {
    await db.close()
  }
})

test("an UPDATE without a tenant filter cannot change another tenant's rows", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)

    await runInTenantScope(ALICE, () =>
      db.query("UPDATE entries SET source_type = 'hacked'"),
    )

    const after = await runAcrossAllTenants("test-assert", () =>
      db.query<{ readonly id: string; readonly source_type: string }>(
        "SELECT id, source_type FROM entries ORDER BY id",
      ),
    )
    expect(after.rows).toEqual([
      { id: "e-alice", source_type: "hacked" },
      { id: "e-bob", source_type: "api" },
    ])
  } finally {
    await db.close()
  }
})

test("a DELETE without a tenant filter cannot delete another tenant's rows", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)

    await runInTenantScope(ALICE, () =>
      db.query("DELETE FROM entries WHERE id = 'e-bob'"),
    )

    const survivors = await runAcrossAllTenants("test-assert", () =>
      db.query<{ readonly id: string }>("SELECT id FROM entries ORDER BY id"),
    )
    expect(survivors.rows.map((row) => row.id)).toEqual(["e-alice", "e-bob"])
  } finally {
    await db.close()
  }
})

test("an INSERT with the wrong tenant fails instead of landing under the other tenant", async () => {
  const db = await openDb()
  try {
    await expect(
      runInTenantScope(ALICE, () =>
        db.query(
          `INSERT INTO entries (id, tenant, input_hash, source_type, tier, write_intent)
           VALUES ('e-x', $1, 'h3', 'api', 'knowledge', 'append')`,
          [BOB],
        ),
      ),
    ).rejects.toThrow(/row-level security/i)
  } finally {
    await db.close()
  }
})

test("a child table without a tenant column is protected through its parent", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)
    await runAcrossAllTenants("test-seed", () =>
      db.query(
        `INSERT INTO versions (id, entry_id, status)
         VALUES ('v-alice', 'e-alice', 'published'), ('v-bob', 'e-bob', 'published')`,
      ),
    )

    const leaked = await runInTenantScope(ALICE, () =>
      // `versions` has no tenant column, so the policy resolves the tenant through `entries`.
      db.query<{ readonly id: string }>("SELECT id FROM versions ORDER BY id"),
    )
    expect(leaked.rows.map((row) => row.id)).toEqual(["v-alice"])
  } finally {
    await db.close()
  }
})

test("a connection without a declared scope sees no rows", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)
    const schema = await currentSchemaOf(db)

    // Deliberately bypasses the cross-tenant binding of the test driver (see `testing/pg-test-db.ts`): this case checks
    // the production default, so it wraps a bare connection on the same schema with the production `createClientDb`.
    const client = await connectTestPg()
    await client.query(`SET search_path TO "${schema}", extensions`)
    const unscoped = createClientDb(client, () => client.end())
    try {
      const nothing = await unscoped.query<{ readonly id: string }>("SELECT id FROM entries")
      expect(nothing.rows).toEqual([])

      // The tables are not empty: an explicit cross-tenant scope sees both rows.
      const both = await runAcrossAllTenants("test-assert", () =>
        unscoped.query<{ readonly id: string }>("SELECT id FROM entries ORDER BY id"),
      )
      expect(both.rows.map((row) => row.id)).toEqual(["e-alice", "e-bob"])
    } finally {
      await unscoped.close()
    }
  } finally {
    await db.close()
  }
})

test("the same query leaks once the policy is disabled", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)

    await runAcrossAllTenants("test-mutation", () =>
      db.query("ALTER TABLE entries DISABLE ROW LEVEL SECURITY"),
    )

    const leaked = await runInTenantScope(ALICE, () =>
      db.query<{ readonly id: string }>("SELECT id FROM entries ORDER BY id"),
    )

    // Same code and scope; without the policy both tenants' rows are returned.
    expect(leaked.rows.map((row) => row.id)).toEqual(["e-alice", "e-bob"])
  } finally {
    await db.close()
  }
})

test("the scope follows the async chain and does not stay on the connection", async () => {
  const db = await openDb()
  try {
    await seedTwoTenants(db)
    const schema = await currentSchemaOf(db)

    // Bypasses the test driver binding as well: this checks that the scope does not stay on the connection, which is
    // what `SET LOCAL` guarantees and a session-level `SET` does not.
    const client = await connectTestPg()
    await client.query(`SET search_path TO "${schema}", extensions`)
    const conn = createClientDb(client, () => client.end())
    try {
      const insideBob = await runInTenantScope(BOB, async () => {
        // No argument is passed down; the scope travels through AsyncLocalStorage.
        const rows = await conn.query<{ readonly id: string }>("SELECT id FROM entries")
        return rows.rows.map((row) => row.id)
      })
      expect(insideBob).toEqual(["e-bob"])

      const after = await conn.query<{ readonly id: string }>("SELECT id FROM entries")
      expect(after.rows).toEqual([])
    } finally {
      await conn.close()
    }
  } finally {
    await db.close()
  }
})
