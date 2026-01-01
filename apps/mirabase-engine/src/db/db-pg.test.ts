import type { Pool } from "pg"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import {
  connectPgClient,
  createClientDb,
  createPgPool,
  createPoolDb,
  openPgDb,
} from "./db-pg.js"
import { runMigrations } from "../migrations/runner.js"
import { MigrationsPendingError } from "../migrations/types.js"
import type { ScratchSchema } from "../testing/pg-scratch-schema.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"
import { TEST_APP_PG_URL } from "../testing/pg-test-config.js"

// The node-postgres pool does not guarantee that separate queries use the same backend connection, while
// `transaction(cb)` must pin `BEGIN → work → COMMIT` to one client. A wrong implementation raises no error: BEGIN opens
// an empty transaction, the statements autocommit and atomicity is lost silently. These tests therefore assert facts
// the database can observe: transaction ids and the visibility of uncommitted rows.

let scratch: ScratchSchema
let pool: Pool
let db: Db

/** At least 2 connections: with one, whether a top-level query falls into the transaction cannot be tested. */
const POOL_SIZE = 4

beforeEach(async () => {
  scratch = await createScratchSchema("driver")
  // Uses the production pool factory, so that startup GUCs and the idle-connection error handler are exercised too.
  pool = createPgPool({
    ...scratch.config,
    poolSize: POOL_SIZE,
    connectTimeoutMs: 10_000,
    idleTimeoutMs: 30_000,
  })
  db = createPoolDb(pool)
  await db.query("CREATE TABLE pin_probe (id TEXT PRIMARY KEY)")
})

afterEach(async () => {
  await db.close()
  await scratch.drop()
})

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let settle: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    settle = resolve
  })
  return { promise, resolve: () => settle() }
}

async function backendPidOf(queryable: { query: Db["query"] }): Promise<number> {
  const result = await queryable.query<{ readonly pid: number }>("SELECT pg_backend_pid() AS pid")
  const pid = result.rows[0]?.pid
  if (pid === undefined) throw new Error("pg_backend_pid() returned no row")
  return pid
}

async function currentXid(queryable: { query: Db["query"] }): Promise<string> {
  const result = await queryable.query<{ readonly xid: string }>("SELECT pg_current_xact_id()::text AS xid")
  const xid = result.rows[0]?.xid
  if (xid === undefined) throw new Error("pg_current_xact_id() returned no row")
  return xid
}

describe("transaction pinning of the pooled Db", () => {
  test("two statements in a transaction get the same transaction id", async () => {
    const [first, second] = await db.transaction(async (tx) => [await currentXid(tx), await currentXid(tx)])

    // This alone does not prove pinning: without it BEGIN returns the client to the pool with an open transaction, and
    // the next statement often gets the same client. The visibility test below is the real criterion.
    expect(first).toBe(second)
  })

  test("negative control: two top-level statements get different transaction ids", async () => {
    const first = await currentXid(db)
    const second = await currentXid(db)

    expect(first).not.toBe(second)
  })

  test("a top-level query does not see the writes of an uncommitted transaction", async () => {
    const inserted = deferred()
    const held = deferred()
    let transactionPid: number | undefined
    const running = db.transaction(async (tx) => {
      transactionPid = await backendPidOf(tx)
      await tx.query("INSERT INTO pin_probe (id) VALUES ('inside')")
      inserted.resolve()
      await held.promise
      throw new Error("deliberate rollback")
    })
    // No sleep: the test waits for the transaction to signal that it has written.
    await inserted.promise

    const seen = await db.query<{ readonly id: string }>("SELECT id FROM pin_probe")
    const outsidePid = await backendPidOf(db)

    // No rows are visible. A visible row would mean the query got the same client and ran inside the transaction,
    // without any error.
    expect(seen.rows).toEqual([])
    // The transaction holds its connection exclusively; the outside query gets another backend.
    expect(outsidePid).not.toBe(transactionPid)

    held.resolve()
    await expect(running).rejects.toThrow("deliberate rollback")
    const after = await db.query<{ readonly id: string }>("SELECT id FROM pin_probe")
    expect(after.rows).toEqual([])
  })

  test("concurrent transactions each hold their own connection", async () => {
    const concurrency = POOL_SIZE
    const results = await Promise.all(
      Array.from({ length: concurrency }, () =>
        db.transaction(async (tx) => {
          const first = await currentXid(tx)
          await tx.query("SELECT pg_sleep(0.01)")
          const second = await currentXid(tx)
          return { first, second }
        }),
      ),
    )

    // Each transaction is consistent internally and all ids differ, so they ran concurrently.
    for (const { first, second } of results) expect(first).toBe(second)
    expect(new Set(results.map((entry) => entry.first)).size).toBe(concurrency)
  })

  test("a failed transaction returns its connection to the pool and later queries work", async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.query("INSERT INTO pin_probe (id) VALUES ('doomed')")
        await tx.query("SELECT * FROM does_not_exist")
      }),
    ).rejects.toThrow()

    await db.query("INSERT INTO pin_probe (id) VALUES ('after')")
    const rows = await db.query<{ readonly id: string }>("SELECT id FROM pin_probe ORDER BY id")
    expect(rows.rows.map((row) => row.id)).toEqual(["after"])
  })

  test("exec runs multi-statement DDL and returns one result per statement", async () => {
    const results = await db.exec("CREATE TABLE exec_probe (id INT); INSERT INTO exec_probe VALUES (7); SELECT id FROM exec_probe")

    expect(results.at(-1)?.rows).toEqual([{ id: 7 }])
  })
})

describe("production openDb", () => {
  test("rejects a handle: the database is chosen by the connection string, not a data directory", async () => {
    await expect(openPgDb("/tmp/whatever")).rejects.toThrow(/Postgres has no "data directory"/)
  })

  test("opens a migrated database and can read and write", async () => {
    const client = await connectPgClient(scratch.config)
    const migrated = createClientDb(client, () => client.end())
    // `openPgDb` requires a complete ledger (see `assertSchemaIsCurrent`): install the schema the way the migration
    // command does. That installs into an empty schema only, so the probe table of this suite goes first.
    await migrated.query("DROP TABLE pin_probe")
    await runMigrations(migrated)
    await migrated.close()

    const restore = stubDatabaseEnv(scratch.schema)
    try {
      const production = await openPgDb()
      try {
        const rows = await production.query<{ readonly name: string }>("SELECT current_schema() AS name")
        expect(rows.rows[0]?.name).toBe(scratch.schema)
        await production.query("SELECT count(*) FROM collections")
      } finally {
        await production.close()
      }
    } finally {
      restore()
    }
  })

  test("an unmigrated database fails at open instead of serving with a partial schema", async () => {
    const restore = stubDatabaseEnv(scratch.schema)
    try {
      await expect(openPgDb()).rejects.toBeInstanceOf(MigrationsPendingError)
    } finally {
      restore()
    }
  })
})

/** Points the environment variables read by the production open at a schema and returns a restore function. */
function stubDatabaseEnv(schema: string): () => void {
  const previousUrl = process.env["MIRABASE_DATABASE_URL"]
  const previousSchema = process.env["MIRABASE_DB_SCHEMA"]
  // Uses the application role subject to RLS, as in production: `openPgDb` verifies that RLS is effective, and a
  // superuser connection fails that check.
  process.env["MIRABASE_DATABASE_URL"] = TEST_APP_PG_URL
  process.env["MIRABASE_DB_SCHEMA"] = `${schema},extensions`
  return () => {
    if (previousUrl === undefined) delete process.env["MIRABASE_DATABASE_URL"]
    else process.env["MIRABASE_DATABASE_URL"] = previousUrl
    if (previousSchema === undefined) delete process.env["MIRABASE_DB_SCHEMA"]
    else process.env["MIRABASE_DB_SCHEMA"] = previousSchema
  }
}

test("connection wait time is recorded in the histogram when the pool is exhausted", async () => {
  const { renderPrometheus } = await import("../observability/metrics.js")
  const { enableDbPoolWaitMetric } = await import("../observability/db-pool-metrics.js")
  enableDbPoolWaitMetric()
  const count = (): number => Number(/^mirabase_db_pool_wait_seconds_count (\d+)$/mu.exec(renderPrometheus())?.[1] ?? 0)
  const sum = (): number => Number(/^mirabase_db_pool_wait_seconds_sum ([\d.e+-]+)$/mu.exec(renderPrometheus())?.[1] ?? 0)
  const before = { count: count(), sum: sum() }
  // All connections are held, so one more query has to wait.
  const gate = deferred()
  const holders = Array.from({ length: POOL_SIZE }, () => db.transaction(async (tx) => {
    await tx.query("SELECT 1")
    await gate.promise
  }))
  await new Promise((resolve) => setTimeout(resolve, 50))
  const waiting = db.query("SELECT 1")
  await new Promise((resolve) => setTimeout(resolve, 120))
  gate.resolve()
  await Promise.all([...holders, waiting])
  expect(count() - before.count).toBe(POOL_SIZE + 1)
  // The queued query waited at least the hundred or so milliseconds the holders kept their connections.
  expect(sum() - before.sum).toBeGreaterThan(0.1)
})
