/**
 * Characterization tests for the platform facts the tenant scope design depends on: why `SET LOCAL` in an explicit
 * transaction is used instead of a session-level `SET`, and why defined policies do not imply enforced policies. If
 * this file fails after a PostgreSQL or driver upgrade, the design has to change, not the assertions.
 */

import { Client, Pool } from "pg"
import { expect, test } from "vitest"

import { openDb } from "./db.js"
import { probeRowLevelSecurity } from "./db-rls-guard.js"
import { runAcrossAllTenants } from "@mirabase/database"
import { TEST_APP_PG_URL, TEST_PG_URL, connectTestPgAdmin, quoteIdent } from "../testing/pg-test-config.js"

test("a session-level SET stays on the connection for the next borrower", async () => {
  const pool = new Pool({ connectionString: TEST_APP_PG_URL, max: 1 })
  try {
    const first = await pool.connect()
    await first.query("SET mirabase.tenant = 'alpha'")
    first.release()

    // The next borrower from the same pool still sees the value, which in production leaks one request's tenant to the
    // next. A transaction-mode pooler would instead lose it.
    const second = await pool.connect()
    const leaked = await second.query<{ readonly value: string | null }>(
      "SELECT current_setting('mirabase.tenant', true) AS value",
    )
    second.release()

    expect(leaked.rows[0]?.value).toBe("alpha")
  } finally {
    await pool.end()
  }
})

test("SET LOCAL lives only inside the transaction and resets after COMMIT", async () => {
  const client = new Client({ connectionString: TEST_APP_PG_URL })
  await client.connect()
  try {
    await client.query("BEGIN")
    await client.query("SET LOCAL mirabase.tenant = 'beta'")
    const inside = await client.query<{ readonly value: string | null }>(
      "SELECT current_setting('mirabase.tenant', true) AS value",
    )
    await client.query("COMMIT")
    const after = await client.query<{ readonly value: string | null }>(
      "SELECT current_setting('mirabase.tenant', true) AS value",
    )

    expect(inside.rows[0]?.value).toBe("beta")
    // Resets to the empty string, not 'beta'. This is why a scope never stays on a connection.
    expect(after.rows[0]?.value).toBe("")
  } finally {
    await client.end()
  }
})

test("BEGIN and SET LOCAL combine into one simple query", async () => {
  const client = new Client({ connectionString: TEST_APP_PG_URL })
  await client.connect()
  try {
    await client.query("BEGIN; SET LOCAL mirabase.tenant = 'gamma'")
    const inside = await client.query<{ readonly value: string | null }>(
      "SELECT current_setting('mirabase.tenant', true) AS value",
    )
    await client.query("COMMIT")
    expect(inside.rows[0]?.value).toBe("gamma")
  } finally {
    await client.end()
  }
})

test("a superuser bypasses RLS even with FORCE", async () => {
  const db = await openDb()
  try {
    await runAcrossAllTenants("test-seed", () =>
      db.query(
        `INSERT INTO entries (id, tenant, input_hash, source_type, tier, write_intent)
         VALUES ('e-su', 'tenant-su', 'h', 'api', 'knowledge', 'append')`,
      ),
    )
    const schema = await db.query<{ readonly schema: string }>("SELECT current_schema() AS schema")
    const name = schema.rows[0]?.schema
    if (name === undefined) throw new Error("current_schema() returned no row")

    const constrained = await probeRowLevelSecurity(db)
    expect(constrained.superuser).toBe(false)
    expect(constrained.active).toBe(true)

    // The superuser sees every row of the same table under the same policy without any scope.
    const superuser = await connectTestPgAdmin()
    try {
      await superuser.query(`SET search_path TO ${quoteIdent(name)}, extensions`)
      const active = await superuser.query<{ readonly active: boolean }>(
        "SELECT row_security_active('entries'::regclass) AS active",
      )
      const rows = await superuser.query<{ readonly id: string }>("SELECT id FROM entries")

      expect(active.rows[0]?.active).toBe(false)
      expect(rows.rows.map((row) => row.id)).toEqual(["e-su"])
    } finally {
      await superuser.end()
    }

    // The two connection strings must name different roles, or the assertions above compare a role with itself.
    expect(TEST_APP_PG_URL).not.toBe(TEST_PG_URL)
  } finally {
    await db.close()
  }
})
