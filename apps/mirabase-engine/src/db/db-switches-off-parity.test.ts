import { expect, test } from "vitest"

import { runInTenantScope } from "@mirabase/database"
import { recordRoundTrips } from "../testing/round-trips.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"
import { createPgPool, createPoolDb } from "./db-pg.js"

// With all capacity switches off (the default), the pooled path must send exactly this statement sequence: a scoped
// top-level statement is `BEGIN; SET LOCAL`, the statement and `COMMIT` in three round trips, with `ROLLBACK` on
// failure; a transaction is its statements plus two; an unscoped top-level statement is one. Do not change: the
// switches must not alter the pooled path while off.

test("with all switches off the pooled path sends the original statement sequence", async () => {
  const scratch = await createScratchSchema("offparity")
  const pool = createPgPool({ ...scratch.config, poolSize: 2, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000 })
  const db = createPoolDb(pool)
  const recorder = recordRoundTrips()
  const errors: string[] = []
  const codeOf = (error: unknown): void => { errors.push(error instanceof Error && "code" in error ? String(error.code) : "?") }
  try {
    await db.query("CREATE TABLE pp (id TEXT PRIMARY KEY, n INT)")
    await runInTenantScope("t1", () => db.query("INSERT INTO pp VALUES ($1, $2)", ["a", 1]))
    await runInTenantScope("t1", () => db.query("SELECT * FROM pp WHERE id = $1", ["a"]))
    await runInTenantScope("t1", () => db.query("SELECT * FROM nope WHERE id = $1", ["a"])).catch(codeOf)
    await runInTenantScope("t1", () => db.transaction(async (tx) => { await tx.query("UPDATE pp SET n = $1", [2]); await tx.exec("SELECT 1; SELECT 2") }))
    await runInTenantScope("t1", () => db.transaction(async (tx) => { await tx.query("SELECT * FROM nope2") })).catch(codeOf)
    await db.exec("SELECT 3")
    await runInTenantScope("t1", () => db.exec("SELECT 4; SELECT 5"))
  } finally {
    recorder.stop()
  }
  const scope = "BEGIN; SET LOCAL mirabase.tenant = 't1'"
  expect(recorder.take().map((trip) => trip.sql)).toEqual([
    "CREATE TABLE pp (id TEXT PRIMARY KEY, n INT)",
    scope, "INSERT INTO pp VALUES ($1, $2)", "COMMIT",
    scope, "SELECT * FROM pp WHERE id = $1", "COMMIT",
    scope, "SELECT * FROM nope WHERE id = $1", "ROLLBACK",
    scope, "UPDATE pp SET n = $1", "SELECT 1; SELECT 2", "COMMIT",
    scope, "SELECT * FROM nope2", "ROLLBACK",
    "SELECT 3",
    scope, "SELECT 4; SELECT 5", "COMMIT",
  ])
  expect(errors).toEqual(["42P01", "42P01"])
  // A failing statement does not discard the connection: it returns to the pool after `ROLLBACK`.
  expect(pool.totalCount).toBe(1)
  expect((await db.query<{ readonly c: number }>("SELECT count(*)::int AS c FROM pg_prepared_statements")).rows).toEqual([{ c: 0 }])
  await db.close()
  await scratch.drop()
})
