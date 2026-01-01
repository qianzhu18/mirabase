import type { Pool } from "pg"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { runInTenantScope, type Db } from "@mirabase/database"
import { MAX_PREPARED_PARAMS, MAX_PREPARED_PER_CONNECTION, createPgPool, createPoolDb, isStalePreparedPlan } from "./db-pg.js"
import type { ScratchSchema } from "../testing/pg-scratch-schema.js"
import { createScratchSchema } from "../testing/pg-scratch-schema.js"

// With `MIRABASE_DB_PREPARED=on` parameterized statements are named and parsed once per connection. Results must match
// the unprepared path. When the table definition changes after preparation, a top-level statement retries on another
// connection; a transaction fails and discards its connection.

let scratch: ScratchSchema
let pool: Pool
let db: Db

const open = (options: { readonly pipelined?: boolean; readonly poolSize?: number } = {}): void => {
  pool = createPgPool({ ...scratch.config, poolSize: options.poolSize ?? 1, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000, ...(options.pipelined === true ? { pipeline: true } : {}) })
  db = createPoolDb(pool, { prepared: true, ...(options.pipelined === true ? { pipelined: true } : {}) })
}

beforeEach(async () => {
  scratch = await createScratchSchema("prepared")
})

afterEach(async () => {
  await db.close()
  await scratch.drop()
})

const scoped = <T>(work: () => Promise<T>): Promise<T> => runInTenantScope("tenant_a", work)

describe("named statements", () => {
  test("returns the same results as the unprepared path and prepares each SQL text once per connection", async () => {
    open()
    await db.query("CREATE TABLE prep_probe (id TEXT PRIMARY KEY, n INT)")
    await db.query("INSERT INTO prep_probe VALUES ('a', 1), ('b', 2)")
    for (let index = 0; index < 3; index += 1) {
      const rows = await scoped(() => db.query<{ readonly id: string; readonly n: number }>("SELECT id, n FROM prep_probe WHERE n >= $1 ORDER BY id", [1]))
      expect(rows.rows).toEqual([{ id: "a", n: 1 }, { id: "b", n: 2 }])
    }
    const prepared = await scoped(() => db.query<{ readonly statement: string }>(
      "SELECT statement FROM pg_prepared_statements WHERE statement LIKE $1", ["%FROM prep_probe WHERE n >= $1%"]))
    expect(prepared.rows).toHaveLength(1)
  })

  test("a statement without parameters still uses the simple protocol and may hold several statements", async () => {
    open()
    const results = await db.exec("CREATE TABLE prep_multi (id INT); INSERT INTO prep_multi VALUES (7); SELECT id FROM prep_multi")
    expect(results.at(-1)?.rows).toEqual([{ id: 7 }])
  })

  test("a top-level statement retries on another connection after the table definition changes", async () => {
    open()
    await db.query("CREATE TABLE prep_shape (id TEXT PRIMARY KEY)")
    await db.query("INSERT INTO prep_shape VALUES ('a')")
    const read = (): Promise<{ readonly rows: readonly Record<string, unknown>[] }> =>
      scoped(() => db.query("SELECT * FROM prep_shape WHERE id = $1", ["a"]))
    expect((await read()).rows).toEqual([{ id: "a" }])
    await db.query("ALTER TABLE prep_shape ADD COLUMN note TEXT")
    expect((await read()).rows).toEqual([{ id: "a", note: null }])
  })

  test("retries after a table definition change with pipelining and named statements both on", async () => {
    open({ pipelined: true })
    await db.query("CREATE TABLE prep_pipe (id TEXT PRIMARY KEY)")
    await db.query("INSERT INTO prep_pipe VALUES ('a')")
    const read = (): Promise<{ readonly rows: readonly Record<string, unknown>[] }> =>
      scoped(() => db.query("SELECT * FROM prep_pipe WHERE id = $1", ["a"]))
    expect((await read()).rows).toEqual([{ id: "a" }])
    await db.query("ALTER TABLE prep_pipe ADD COLUMN note TEXT")
    expect((await read()).rows).toEqual([{ id: "a", note: null }])
  })

  test("a transaction that hits a changed table definition fails and discards its connection", async () => {
    open()
    await db.query("CREATE TABLE prep_tx (id TEXT PRIMARY KEY)")
    await db.query("INSERT INTO prep_tx VALUES ('a')")
    await scoped(() => db.transaction((tx) => tx.query("SELECT * FROM prep_tx WHERE id = $1", ["a"])))
    await db.query("ALTER TABLE prep_tx ADD COLUMN note TEXT")
    const failed = await scoped(() => db.transaction((tx) => tx.query("SELECT * FROM prep_tx WHERE id = $1", ["a"]))).catch((error: unknown) => error)
    expect(isStalePreparedPlan(failed)).toBe(true)
    const rows = await scoped(() => db.transaction((tx) => tx.query("SELECT * FROM prep_tx WHERE id = $1", ["a"])))
    expect(rows.rows).toEqual([{ id: "a", note: null }])
  })
})

const preparedCount = (): Promise<number> =>
  scoped(() => db.query<{ readonly c: number }>("SELECT count(*)::int AS c FROM pg_prepared_statements WHERE $1::int = 1", [1]))
    .then((result) => result.rows[0]?.c ?? 0)

describe("cap on named statements per connection", () => {
  test("a VALUES list with many parameters is not named, so the statement count per connection stays bounded", async () => {
    open()
    await db.query("CREATE TABLE many (id INT PRIMARY KEY, tenant TEXT)")
    for (let rows = 1; rows <= 300; rows += 1) {
      const tuples = Array.from({ length: rows }, (_, i) => `($${String(i * 2 + 1)}::int, $${String(i * 2 + 2)})`).join(", ")
      const params = Array.from({ length: rows }, (_, i) => [i + 1, "t"]).flat()
      await scoped(() => db.query(`INSERT INTO many (id, tenant) VALUES ${tuples} ON CONFLICT (id) DO NOTHING`, params))
    }
    // Two columns per row: 1 to 16 rows (32 parameters) are named, larger ones are not. The extra one is the counting
    // query itself.
    expect(await preparedCount()).toBe(MAX_PREPARED_PARAMS / 2 + 1)
    expect((await pool.query("SELECT count(*)::int AS c FROM many")).rows[0]).toEqual({ c: 300 })
  })

  test("evicts the least recently used statement past the cap and deallocates it on the server", async () => {
    open()
    let connects = 0
    pool.on("connect", () => { connects += 1 })
    const hot = "SELECT $1::int * 2 AS v"
    for (let i = 0; i < MAX_PREPARED_PER_CONNECTION * 3; i += 1) {
      const result = await scoped(() => db.query<{ readonly v: number }>(`SELECT $1::int + ${String(i)} AS v`, [1]))
      expect(result.rows).toEqual([{ v: i + 1 }])
      if (i % 16 === 0) expect((await scoped(() => db.query<{ readonly v: number }>(hot, [i]))).rows).toEqual([{ v: i * 2 }])
    }
    const named = await scoped(() => db.query<{ readonly statement: string }>(
      "SELECT statement FROM pg_prepared_statements WHERE $1::int = 1", [1]))
    const texts = named.rows.map((row) => row.statement)
    expect(texts).toContain(hot)
    expect(texts).toContain(`SELECT $1::int + ${String(MAX_PREPARED_PER_CONNECTION * 3 - 1)} AS v`)
    expect(texts.length).toBeLessThanOrEqual(MAX_PREPARED_PER_CONNECTION + 1)
    expect(connects).toBe(1)
    // The driver's own record of the name is removed too, so it does not grow with evictions.
    const client = await pool.connect()
    try {
      const parsed: unknown = Reflect.get(Reflect.get(client, "connection") ?? {}, "parsedStatements")
      expect(Object.keys(parsed ?? {}).length).toBeLessThanOrEqual(MAX_PREPARED_PER_CONNECTION + 2)
    } finally {
      client.release()
    }
  })

  test("an evicted name from a failed parse or a rolled-back transaction does not discard the connection", async () => {
    open()
    let connects = 0
    pool.on("connect", () => { connects += 1 })
    await db.query("CREATE TABLE ev (id INT PRIMARY KEY)")
    await expect(scoped(() => db.query("SELECT * FROM ev_missing WHERE id = $1", [1]))).rejects.toMatchObject({ code: "42P01" })
    await expect(scoped(() => db.transaction(async (tx) => {
      await tx.query("SELECT id FROM ev WHERE id = $1", [1])
      throw new Error("roll back")
    }))).rejects.toThrow("roll back")
    for (let i = 0; i < MAX_PREPARED_PER_CONNECTION + 10; i += 1) await scoped(() => db.query(`SELECT $1::int + ${String(i)} AS v`, [1]))
    expect((await scoped(() => db.query("SELECT id FROM ev WHERE id = $1", [1]))).rows).toEqual([])
    expect(connects).toBe(1)
  })
})

describe.each([false, true])("eviction under concurrency (pipelined=%s)", (pipelined) => {
  test("eight concurrent callers cycling 300 texts over two connections never get 26000", async () => {
    open({ pipelined, poolSize: 2 })
    const errors: string[] = []
    let next = 0
    const lane = async (): Promise<void> => {
      while (next < 1500) {
        const i = next
        next += 1
        const variant = (i * 7) % 300
        try {
          const result = await scoped(() => db.query<{ readonly v: number }>(`SELECT $1::int + ${String(variant)} AS v`, [i]))
          if (result.rows[0]?.v !== i + variant) errors.push(`wrong:${String(i)}`)
        } catch (error) {
          errors.push(error instanceof Error && "code" in error ? String(error.code) : String(error))
        }
      }
    }
    await Promise.all(Array.from({ length: 8 }, lane))
    expect(errors).toEqual([])
    expect(pool.totalCount).toBeLessThanOrEqual(2)
  })

  test("200 concurrent statements in one transaction survive eviction and reuse of evicted texts", async () => {
    open({ pipelined })
    const values = await scoped(() => db.transaction(async (tx) => Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const variant = i % 150
      const result = await tx.query<{ readonly v: number }>(`SELECT $1::int + ${String(variant)} AS v`, [i])
      return result.rows[0]?.v === i + variant
    }))))
    expect(values.every(Boolean)).toBe(true)
    for (let i = 0; i < 150; i += 1) {
      expect((await scoped(() => db.query<{ readonly v: number }>(`SELECT $1::int + ${String(i)} AS v`, [1]))).rows).toEqual([{ v: i + 1 }])
    }
  })
})

describe.each([false, true])("after a parameter fails to serialize on the client (pipelined=%s)", (pipelined) => {
  test("later statements on the same connection run without a persistent 26000", async () => {
    open({ pipelined })
    const sql = "SELECT $1::text AS v"
    const outcomes: string[] = []
    const run = async (value: unknown): Promise<void> => {
      try {
        const result = await scoped(() => db.query<{ readonly v: string }>(sql, [value]))
        outcomes.push(`ok:${String(result.rows[0]?.v)}`)
      } catch (error) {
        outcomes.push(error instanceof Error && "code" in error ? `err:${String(error.code)}` : "err:client")
      }
    }
    await run("a")
    await run({ toJSON() { throw new Error("unserialisable") } })
    await run("b")
    await run("c")
    expect(outcomes).toEqual(["ok:a", "err:client", "ok:b", "ok:c"])
  })
})

describe.each([false, true])("table definition changes after all four pooled connections prepared the statement (pipelined=%s)", (pipelined) => {
  test("reads and writes stop hitting 0A000 and a non-retried write inserts exactly one row", async () => {
    open({ pipelined, poolSize: 4 })
    await db.exec("CREATE TABLE st (id TEXT PRIMARY KEY); INSERT INTO st VALUES ('a'); CREATE TABLE st_log (id SERIAL PRIMARY KEY, who TEXT)")
    const readSql = "SELECT st.* FROM st, (SELECT pg_sleep(0.05)) s WHERE id = $1"
    const writeSql = "WITH s AS (SELECT pg_sleep(0.05)), ins AS (INSERT INTO st_log (who) VALUES ($1) RETURNING *) SELECT ins.*, st.* FROM ins, st, s"
    await Promise.all(Array.from({ length: 4 }, () => scoped(() => db.query(readSql, ["a"]))))
    await Promise.all(Array.from({ length: 4 }, (_, i) => scoped(() => db.query(writeSql, [`warm${String(i)}`]))))
    expect(pool.totalCount).toBe(4)
    await db.query("ALTER TABLE st ADD COLUMN note TEXT")
    for (let i = 0; i < 6; i += 1) {
      expect((await scoped(() => db.query(readSql, ["a"]))).rows).toEqual([{ id: "a", note: null }])
    }
    await Promise.all(Array.from({ length: 4 }, (_, i) => scoped(() => db.query(writeSql, [`rewarm${String(i)}`]))))
    await db.query("ALTER TABLE st ADD COLUMN note2 TEXT")
    for (let i = 0; i < 6; i += 1) await scoped(() => db.query(writeSql, [`w${String(i)}`]))
    const written = (await pool.query<{ readonly who: string; readonly c: number }>(
      "SELECT who, count(*)::int AS c FROM st_log WHERE who ~ '^w[0-9]' GROUP BY who ORDER BY who")).rows
    expect(written).toEqual(Array.from({ length: 6 }, (_, i) => ({ who: `w${String(i)}`, c: 1 })))
  })
})

describe("the generation advances only once", () => {
  test("three old transactions failing across an ALTER do not discard new connections in later waves", async () => {
    open({ poolSize: 6 })
    await db.exec("CREATE TABLE k (id TEXT PRIMARY KEY); INSERT INTO k VALUES ('a')")
    const sql = "SELECT k.* FROM k, (SELECT pg_sleep(0.03)) s WHERE id = $1"
    await Promise.all(Array.from({ length: 6 }, () => scoped(() => db.query(sql, ["a"]))))
    let connects = 0
    pool.on("connect", () => { connects += 1 })
    const gates: (() => void)[] = []
    const held = Array.from({ length: 3 }, () => scoped(() => db.transaction(async (tx) => {
      await tx.query("SELECT $1::int AS one", [1])
      await new Promise<void>((resolve) => gates.push(resolve))
      return tx.query(sql, ["a"])
    })).then(() => "ok", (error: unknown) => isStalePreparedPlan(error) ? "stale" : String(error)))
    await expect.poll(() => gates.length).toBe(3)
    await db.query("ALTER TABLE k ADD COLUMN note TEXT")
    const waves: number[] = []
    for (let wave = 0; wave < 4; wave += 1) {
      const before = connects
      const rows = await Promise.all(Array.from({ length: 3 }, () => scoped(() => db.query(sql, ["a"]))))
      expect(rows.map((result) => result.rows)).toEqual(Array.from({ length: 3 }, () => [{ id: "a", note: null }]))
      waves.push(connects - before)
      gates.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    expect(await Promise.all(held)).toEqual(["stale", "stale", "stale"])
    // Only the first wave replaces three connections. Advancing the generation once per failed transaction would create
    // 12.
    expect(waves).toEqual([3, 0, 0, 0])
  })

  test("26000 discards only the connection that hit it", async () => {
    open({ poolSize: 4 })
    const sql = "SELECT $1::text AS v, pg_sleep(0.03)"
    await Promise.all(Array.from({ length: 4 }, () => scoped(() => db.query(sql, ["warm"]))))
    let connects = 0
    pool.on("connect", () => { connects += 1 })
    await expect(scoped(() => db.query(sql, [{ toJSON() { throw new Error("unserialisable") } }]))).rejects.toThrow("unserialisable")
    // The server closed the statements on this connection, so its next use gets 26000 and retries on another
    // connection.
    for (let wave = 0; wave < 3; wave += 1) {
      const rows = await Promise.all(Array.from({ length: 4 }, () => scoped(() => db.query<{ readonly v: string }>(sql, ["x"]))))
      expect(rows.map((result) => result.rows[0]?.v)).toEqual(["x", "x", "x", "x"])
    }
    expect(connects).toBeLessThanOrEqual(1)
  })

  test("a stale plan inside the caller's own transaction is reported to the caller, the callback runs once and nothing is written", async () => {
    open({ poolSize: 2 })
    await db.exec("CREATE TABLE gt (id TEXT PRIMARY KEY); INSERT INTO gt VALUES ('a'); CREATE TABLE gt_log (id SERIAL PRIMARY KEY, who TEXT)")
    const sql = "SELECT * FROM gt WHERE id = $1"
    await scoped(() => db.transaction(async (tx) => tx.query(sql, ["a"])))
    await db.query("ALTER TABLE gt ADD COLUMN note TEXT")
    let attempts = 0
    const outcome = await scoped(() => db.transaction(async (tx) => {
      attempts += 1
      await tx.query("INSERT INTO gt_log (who) VALUES ($1)", ["tx"])
      return tx.query(sql, ["a"])
    })).then(() => "ok", (error: unknown) => isStalePreparedPlan(error) ? "stale" : String(error))
    expect(outcome).toBe("stale")
    expect(attempts).toBe(1)
    expect((await pool.query("SELECT count(*)::int AS n FROM gt_log")).rows).toEqual([{ n: 0 }])
  })
})
