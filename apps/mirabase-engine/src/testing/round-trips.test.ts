import type { Pool } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { runAcrossAllTenants, type Db } from "@mirabase/database"

import { connectPgClient, createClientDb, createPgPool, createPoolDb } from "../db/db-pg.js"
import { createScratchSchema, type ScratchSchema } from "./pg-scratch-schema.js"
import { pooledRoundTrips, recordRoundTrips, statementsOf, type RoundTripRecorder } from "./round-trips.js"

// The round-trip budgets (`developer-api/round-trip-budget.test.ts`) are recorded on the single-connection test
// database and converted to what the request costs on the production pool. This file checks the conversion against
// the production pool itself.

let scratch: ScratchSchema
let pool: Pool
let pooled: Db
let session: Db
let recorder: RoundTripRecorder | undefined

beforeEach(async () => {
  scratch = await createScratchSchema("roundtrips")
  pool = createPgPool({ ...scratch.config, poolSize: 2, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000 })
  pooled = createPoolDb(pool)
  const client = await connectPgClient(scratch.config)
  session = createClientDb(client, () => client.end())
})

afterEach(async () => {
  recorder?.stop()
  recorder = undefined
  await pooled.close()
  await session.close()
  await scratch.drop()
})

/** One top-level statement, then one transaction of three statements. */
async function work(db: Db): Promise<void> {
  await runAcrossAllTenants("round-trip-test", async () => {
    await db.query("SELECT 1 AS one")
    await db.transaction(async (tx) => {
      await tx.query("SELECT 2 AS two")
      await tx.query("SELECT 3 AS three")
      await tx.query("SELECT 4 AS four")
    })
  })
}

test("on the production pool a scoped statement is three round trips and a transaction is its statements plus two", async () => {
  await work(pooled)
  recorder = recordRoundTrips()
  await work(pooled)
  const trips = recorder.take()
  expect(trips.map((trip) => trip.sql.replace(/'[^']*'/gu, "'…'"))).toEqual([
    "BEGIN; SET LOCAL mirabase.tenant = '…'", "SELECT 1 AS one", "COMMIT",
    "BEGIN; SET LOCAL mirabase.tenant = '…'", "SELECT 2 AS two", "SELECT 3 AS three", "SELECT 4 AS four", "COMMIT",
  ])
  expect(trips).toHaveLength(8)
  // On the pool the conversion changes nothing: the recording is already in the production shape.
  expect(pooledRoundTrips(trips)).toBe(8)
})

test("the same work recorded on the single test connection converts to the pool's count", async () => {
  await work(session)
  recorder = recordRoundTrips()
  await work(session)
  const trips = recorder.take()
  // The top-level statement goes out bare here (the scope is set once per session), so fewer round trips are recorded.
  expect(trips.length).toBeLessThan(8)
  expect(statementsOf(trips)).toEqual(["SELECT 1 AS one", "SELECT 2 AS two", "SELECT 3 AS three", "SELECT 4 AS four"])
  expect(pooledRoundTrips(trips)).toBe(8)
})

test("a session-scope switch is not a round trip of the request on the pool", () => {
  expect(pooledRoundTrips([{ sql: "SET mirabase.tenant = '*'" }, { sql: "SELECT 1" }, { sql: "SET mirabase.tenant = 'tenant-a'" }, { sql: "SELECT 2" }])).toBe(6)
  expect(pooledRoundTrips([{ sql: "BEGIN; SET LOCAL mirabase.tenant = 'tenant-a'" }, { sql: "SELECT 1" }, { sql: "ROLLBACK" }])).toBe(3)
})

test("stopping the recorder puts the driver back", async () => {
  const first = recordRoundTrips()
  await session.query("SELECT 1 AS one")
  first.stop()
  await session.query("SELECT 1 AS one")
  expect(first.take().length).toBeGreaterThan(0)
  expect(first.take()).toEqual([])
})
