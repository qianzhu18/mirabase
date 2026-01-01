import type { Pool } from "pg"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { runInTenantScope, type Db } from "@mirabase/database"
import { createPgPool, createPoolDb } from "./db-pg.js"
import { recordRoundTrips } from "../testing/round-trips.js"
import type { ScratchSchema } from "../testing/pg-scratch-schema.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"

// With `MIRABASE_DB_PIPELINE=on` a scoped top-level statement sends `BEGIN; SET LOCAL`, the statement and `COMMIT` in
// one flush. The assertions here are facts the database itself can observe.

let scratch: ScratchSchema
let pool: Pool
let db: Db

beforeEach(async () => {
  scratch = await createScratchSchema("pipeline")
  pool = createPgPool({ ...scratch.config, poolSize: 4, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000, pipeline: true })
  db = createPoolDb(pool, { pipelined: true })
  await db.query("CREATE TABLE pipe_probe (id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT current_setting('mirabase.tenant', true))")
  await db.query(`CREATE TABLE pipe_deferred (id TEXT, CONSTRAINT pipe_deferred_uq UNIQUE (id) DEFERRABLE INITIALLY DEFERRED)`)
})

afterEach(async () => {
  await db.close()
  await scratch.drop()
})

const scoped = <T>(tenant: string, work: () => Promise<T>): Promise<T> => runInTenantScope(tenant, work)

describe("pipelined scoped statement", () => {
  test("the statement runs inside the scope and reads the caller's tenant setting", async () => {
    const result = await scoped("tenant_a", () => db.query<{ readonly t: string }>("SELECT current_setting('mirabase.tenant', true) AS t"))
    // If COMMIT were sent before the statement, the statement would run in autocommit and the setting would be empty.
    expect(result.rows).toEqual([{ t: "tenant_a" }])
  })

  test("sends three messages in order: BEGIN with the scope, the statement, COMMIT", async () => {
    const recorder = recordRoundTrips()
    try {
      await scoped("tenant_a", () => db.query("SELECT 1"))
      expect(recorder.take().map((trip) => trip.sql)).toEqual(["BEGIN; SET LOCAL mirabase.tenant = 'tenant_a'", "SELECT 1", "COMMIT"])
    } finally {
      recorder.stop()
    }
  })

  test("commits the write so another connection reads it with the scoped tenant", async () => {
    await scoped("tenant_a", () => db.query("INSERT INTO pipe_probe (id) VALUES ('one')"))
    const rows = await pool.query<{ readonly id: string; readonly tenant: string }>("SELECT id, tenant FROM pipe_probe")
    expect(rows.rows).toEqual([{ id: "one", tenant: "tenant_a" }])
  })

  test("a failing statement throws its own error, ends the transaction and leaves the connection usable", async () => {
    await expect(scoped("tenant_a", () => db.query("SELECT * FROM does_not_exist"))).rejects.toMatchObject({ code: "42P01" })
    const before = pool.totalCount
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      scoped(`tenant_${String(index)}`, () => db.query<{ readonly t: string; readonly open: boolean }>(
        "SELECT current_setting('mirabase.tenant', true) AS t, pg_current_xact_id_if_assigned() IS NULL AS open",
      ))))
    expect(results.map((result) => result.rows[0]?.t)).toEqual(Array.from({ length: 8 }, (_, index) => `tenant_${String(index)}`))
    expect(pool.totalCount).toBeGreaterThanOrEqual(before)
  })

  test("a failing COMMIT on a deferred constraint throws the commit error and rolls the write back", async () => {
    await expect(scoped("tenant_a", () => db.query("INSERT INTO pipe_deferred (id) VALUES ('dup'), ('dup')"))).rejects.toMatchObject({ code: "23505" })
    const rows = await pool.query("SELECT id FROM pipe_deferred")
    expect(rows.rows).toEqual([])
    await scoped("tenant_a", () => db.query("INSERT INTO pipe_deferred (id) VALUES ('ok')"))
    expect((await pool.query("SELECT id FROM pipe_deferred")).rows).toEqual([{ id: "ok" }])
  })

  test("concurrent statements each keep their own scope", async () => {
    const tenants = Array.from({ length: 40 }, (_, index) => `tenant_${String(index % 7)}_${String(index)}`)
    const seen = await Promise.all(tenants.map((tenant) =>
      scoped(tenant, () => db.query<{ readonly t: string }>("SELECT current_setting('mirabase.tenant', true) AS t, pg_sleep(0.002)"))))
    expect(seen.map((result) => result.rows[0]?.t)).toEqual(tenants)
  })

  test("a transaction still runs statement by statement and rolls back as a whole on failure", async () => {
    await expect(scoped("tenant_a", () => db.transaction(async (tx) => {
      await tx.query("INSERT INTO pipe_probe (id) VALUES ('doomed')")
      await tx.query("SELECT * FROM does_not_exist")
    }))).rejects.toThrow()
    expect((await pool.query("SELECT id FROM pipe_probe")).rows).toEqual([])
  })

  test("on one reused connection a statement without a scope never inherits the previous statement's tenant", async () => {
    // One connection, so every statement lands on the connection the scoped one just used, including after a failure
    // inside the pipelined transaction. `SET LOCAL` ends with the transaction; an unscoped statement reads no tenant and
    // so sees no rows of any tenant.
    const single = createPgPool({ ...scratch.config, poolSize: 1, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000, pipeline: true })
    const one = createPoolDb(single, { pipelined: true })
    try {
      const unscopedTenant = async () => (await one.query<{ readonly t: string | null }>("SELECT current_setting('mirabase.tenant', true) AS t")).rows[0]?.t ?? ""
      await scoped("tenant_a", () => one.query("SELECT 1"))
      expect(await unscopedTenant()).toBe("")
      await expect(scoped("tenant_b", () => one.query("SELECT * FROM does_not_exist"))).rejects.toMatchObject({ code: "42P01" })
      expect(await unscopedTenant()).toBe("")
      await expect(scoped("tenant_c", () => one.query("INSERT INTO pipe_deferred (id) VALUES ('x'), ('x')"))).rejects.toMatchObject({ code: "23505" })
      expect(await unscopedTenant()).toBe("")
      expect(single.totalCount).toBe(1)
    } finally {
      await one.close()
    }
  })

  test("an unscoped statement is sent as one message without a transaction", async () => {
    const recorder = recordRoundTrips()
    try {
      await db.query("SELECT 2")
      expect(recorder.take().map((trip) => trip.sql)).toEqual(["SELECT 2"])
    } finally {
      recorder.stop()
    }
  })
})
