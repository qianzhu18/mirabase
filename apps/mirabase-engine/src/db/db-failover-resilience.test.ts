import { createServer, connect as connectTcp, type Server, type Socket } from "node:net"

import type { Pool } from "pg"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { runInTenantScope, type Db } from "@mirabase/database"
import { connectPgNotificationConnection, createPgPool, createPoolDb, statementTimeoutSetBy } from "./db-pg.js"
import type { ScratchSchema } from "../testing/pg-scratch-schema.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"
import { TEST_APP_PG_URL } from "../testing/pg-test-config.js"

// What a database failover looks like from the client: the server stops answering without a reset. Before the
// watchdog a statement sent into that silence waited for the kernel's TCP retransmission timeout (about 15 minutes),
// holding its pool slot, and a LISTEN connection kept "listening" to nothing.

describe("statementTimeoutSetBy", () => {
  test("reads the limit a transaction sets, in any unit, and ignores other statements", () => {
    expect(statementTimeoutSetBy("SET LOCAL statement_timeout = 900000")).toBe(900_000)
    expect(statementTimeoutSetBy("set local statement_timeout to '15min'")).toBe(900_000)
    expect(statementTimeoutSetBy("SET statement_timeout = '2s'")).toBe(2000)
    expect(statementTimeoutSetBy("SET SESSION statement_timeout = 0")).toBe(0)
    expect(statementTimeoutSetBy("SET LOCAL lock_timeout = '2s'")).toBeUndefined()
    expect(statementTimeoutSetBy("SELECT 1")).toBeUndefined()
  })
})

describe("client-side watchdog on pooled connections", () => {
  let scratch: ScratchSchema
  let pool: Pool
  let db: Db

  beforeEach(async () => {
    scratch = await createScratchSchema("watchdog")
    pool = createPgPool({ ...scratch.config, poolSize: 2, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000 })
    // The server here has no statement_timeout, so a long pg_sleep stands in for a server that never answers.
    db = createPoolDb(pool, { statementTimeoutMs: 300, clientTimeoutGraceMs: 200 })
  })

  afterEach(async () => {
    await db.close()
    await scratch.drop()
  })

  test("a statement unanswered past timeout + grace destroys its connection; the pool replaces it", async () => {
    const started = performance.now()
    const failure = await db.query("SELECT pg_sleep(5)").catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(performance.now() - started).toBeLessThan(3000)
    const after = await db.query<{ readonly one: number }>("SELECT 1 AS one")
    expect(after.rows).toEqual([{ one: 1 }])
  })

  test("a transaction that raises its own statement_timeout raises the watchdog with it", async () => {
    const result = await runInTenantScope("tenant_a", () => db.transaction(async (tx) => {
      await tx.query("SET LOCAL statement_timeout = 5000")
      await tx.query("SELECT pg_sleep(0.8)")
      return (await tx.query<{ readonly one: number }>("SELECT 1 AS one")).rows
    }))
    expect(result).toEqual([{ one: 1 }])
  })

  test("the watchdog fails a transaction cleanly: no half-open connection goes back to the pool", async () => {
    const failure = await runInTenantScope("tenant_a", () => db.transaction(async (tx) => {
      await tx.query("SELECT pg_sleep(5)")
    })).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    // Both slots must still be usable: the broken one was discarded, not recycled.
    const rows = await Promise.all([db.query("SELECT 1 AS one"), db.query("SELECT 2 AS two")])
    expect(rows.map((item) => item.rows)).toEqual([[{ one: 1 }], [{ two: 2 }]])
  })
})

/** A TCP relay to PostgreSQL that can go silent in both directions, like a server that vanished without a reset. */
async function startFreezableRelay(target: URL): Promise<{ readonly port: number; freeze: () => void; close: () => Promise<void> }> {
  const sockets: Socket[] = []
  let frozen = false
  const server: Server = createServer((inbound) => {
    const outbound = connectTcp(Number(target.port || "5432"), target.hostname)
    sockets.push(inbound, outbound)
    inbound.on("data", (chunk) => { if (!frozen) outbound.write(chunk) })
    outbound.on("data", (chunk) => { if (!frozen) inbound.write(chunk) })
    inbound.on("error", () => outbound.destroy())
    outbound.on("error", () => inbound.destroy())
    inbound.on("close", () => outbound.destroy())
    outbound.on("close", () => inbound.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("relay has no port")
  return {
    port: address.port,
    freeze: () => { frozen = true },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test("a LISTEN connection whose server goes silent is closed by its ping, so the caller reconnects", async () => {
  const target = new URL(TEST_APP_PG_URL)
  const relay = await startFreezableRelay(target)
  try {
    const url = new URL(TEST_APP_PG_URL)
    url.hostname = "127.0.0.1"
    url.port = String(relay.port)
    const connection = await connectPgNotificationConnection(
      { url: url.toString(), options: "", applicationName: "mirabase-ping-test" },
      { intervalMs: 100, timeoutMs: 300 },
    )
    await connection.listen("mirabase_ping_test", () => {})
    const closed = new Promise<number>((resolve) => connection.onClosed(() => resolve(performance.now())))
    const frozenAt = performance.now()
    relay.freeze()
    const closedAt = await Promise.race([closed, new Promise<number>((resolve) => setTimeout(() => resolve(-1), 5000))])
    expect(closedAt).toBeGreaterThan(0)
    expect(closedAt - frozenAt).toBeLessThan(2000)
    await connection.close()
  } finally {
    await relay.close()
  }
})
