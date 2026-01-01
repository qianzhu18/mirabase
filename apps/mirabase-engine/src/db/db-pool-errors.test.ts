import { Client, type Pool } from "pg"
import { afterEach, beforeEach, expect, test } from "vitest"

import { runInTenantScope, type Db } from "@mirabase/database"
import { createPgPool, createPoolDb } from "./db-pg.js"
import type { ScratchSchema } from "../testing/pg-scratch-schema.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"

// Without an `error` listener on the client, vitest reports the event as an unhandled error and the whole file fails.

let scratch: ScratchSchema
let pool: Pool
let db: Db

beforeEach(async () => {
  scratch = await createScratchSchema("poolerr")
  pool = createPgPool({ ...scratch.config, poolSize: 2, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000 })
  db = createPoolDb(pool)
})

afterEach(async () => {
  await db.close()
  await scratch.drop()
})

test("a query on a connection the server drops gets an error, the process stays up and later statements work", async () => {
  const admin = new Client({ connectionString: scratch.config.url })
  await admin.connect()
  try {
    const running = runInTenantScope("tenant_a", () => db.transaction(async (tx) => {
      await tx.query("SELECT pg_sleep(0.3) /*victim*/")
    })).catch((error: unknown) => error)
    let pid: number | undefined
    for (let i = 0; i < 400 && pid === undefined; i += 1) {
      const found = await admin.query<{ readonly pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE query LIKE '%/*victim*/%' AND state = 'active' AND pid <> pg_backend_pid()")
      pid = found.rows[0]?.pid
    }
    expect(pid).toBeDefined()
    await admin.query("SELECT pg_terminate_backend($1)", [pid])
    expect(await running).toBeInstanceOf(Error)
    const after = await runInTenantScope("tenant_a", () => db.query<{ readonly t: string }>("SELECT current_setting('mirabase.tenant', true) AS t"))
    expect(after.rows).toEqual([{ t: "tenant_a" }])
  } finally {
    await admin.end()
  }
})
