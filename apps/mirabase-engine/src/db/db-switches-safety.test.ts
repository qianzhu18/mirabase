import { Client, type ClientConfig, type Pool } from "pg"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { runInTenantScope, runAcrossAllTenants, type Db } from "@mirabase/database"
import { createPgPool, createPoolDb } from "./db-pg.js"
import { createScratchSchema, type ScratchSchema } from "../testing/pg-scratch-schema.js"

// Safety of the two capacity switches (`MIRABASE_DB_PIPELINE`, `MIRABASE_DB_PREPARED`):
// 1. Row-level security with named statements: when one connection alternates tenants, a cached generic plan is still
//    evaluated against the current `mirabase.tenant`.
// 2. A pipelined scope does not leak to the next borrower: no GUC or transaction remains after a statement error,
//    `statement_timeout`, a cancel or a dropped connection.
// 3. When the transaction-opening step of a pipeline fails, the server rejects the following statement (25P02) instead
//    of running it without a scope.

let scratch: ScratchSchema
let pool: Pool
let db: Db

type Mode = { readonly pipelined: boolean; readonly prepared: boolean; readonly poolSize?: number; readonly extraOptions?: string }
const open = (mode: Mode): void => {
  pool = createPgPool({
    ...scratch.config,
    options: `${scratch.config.options} ${mode.extraOptions ?? ""}`.trim(),
    poolSize: mode.poolSize ?? 1, connectTimeoutMs: 10_000, idleTimeoutMs: 30_000,
    ...(mode.pipelined ? { pipeline: true } : {}),
  })
  db = createPoolDb(pool, { pipelined: mode.pipelined, prepared: mode.prepared })
}

beforeEach(async () => { scratch = await createScratchSchema("review") })
afterEach(async () => { await db.close().catch(() => undefined); await scratch.drop() })

const as = <T>(tenant: string, work: () => Promise<T>): Promise<T> => runInTenantScope(tenant, work)
const POLICY = "current_setting('mirabase.tenant', true) = '*' OR tenant = current_setting('mirabase.tenant', true)"

async function rlsTables(): Promise<void> {
  await db.exec(`
    CREATE TABLE r_parent (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, n INT NOT NULL);
    CREATE TABLE r_child (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES r_parent(id), body TEXT);
    ALTER TABLE r_parent ENABLE ROW LEVEL SECURITY; ALTER TABLE r_parent FORCE ROW LEVEL SECURITY;
    ALTER TABLE r_child ENABLE ROW LEVEL SECURITY; ALTER TABLE r_child FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON r_parent USING (${POLICY}) WITH CHECK (${POLICY});
    CREATE POLICY tenant_isolation ON r_child USING (EXISTS (SELECT 1 FROM r_parent p WHERE p.id = r_child.parent_id));
  `)
  await runAcrossAllTenants("seed", () => db.exec(`
    INSERT INTO r_parent SELECT 'a' || g, 'tenant_a', g FROM generate_series(1, 50) g;
    INSERT INTO r_parent SELECT 'b' || g, 'tenant_b', g FROM generate_series(1, 30) g;
    INSERT INTO r_child SELECT 'c' || id, id, 'x' FROM r_parent;
    ANALYZE r_parent; ANALYZE r_child;
  `))
}

describe.each([
  { pipelined: false, prepared: true },
  { pipelined: true, prepared: true },
  { pipelined: true, prepared: true, extraOptions: "-c plan_cache_mode=force_generic_plan" },
])("RLS + named statements on ONE connection (%o)", (mode) => {
  test("alternating tenants 30x: generic plan still evaluates current_setting per execution", async () => {
    open(mode)
    await rlsTables()
    const parentSql = "SELECT count(*)::int AS c, min(tenant) AS lo, max(tenant) AS hi FROM r_parent WHERE n >= $1"
    const childSql = "SELECT count(*)::int AS c FROM r_child WHERE body = $1"
    const seq = ["tenant_a", "tenant_b", "tenant_x", "tenant_a", "tenant_b"]
    for (let i = 0; i < 30; i += 1) {
      const tenant = seq[i % seq.length]!
      const p = await as(tenant, () => db.query<{ c: number; lo: string | null; hi: string | null }>(parentSql, [1]))
      const c = await as(tenant, () => db.query<{ c: number }>(childSql, ["x"]))
      const expected = tenant === "tenant_a" ? 50 : tenant === "tenant_b" ? 30 : 0
      expect(p.rows[0]!.c).toBe(expected)
      expect(c.rows[0]!.c).toBe(expected)
      if (expected > 0) expect([p.rows[0]!.lo, p.rows[0]!.hi]).toEqual([tenant, tenant])
    }
    // the cross-tenant sentinel also flips correctly on the same cached statement
    const all = await runAcrossAllTenants("r", () => db.query<{ c: number }>(parentSql, [1]))
    expect(all.rows[0]!.c).toBe(80)
    // unscoped: deny by default
    const none = await db.query<{ c: number }>(parentSql, [1])
    expect(none.rows[0]!.c).toBe(0)
    const stats = await as("tenant_a", () => db.query<{ name: string; generic_plans: number; custom_plans: number }>(
      "SELECT name, generic_plans::int, custom_plans::int FROM pg_prepared_statements WHERE statement = $1", [parentSql]))
    // A generic plan was really used, so the assertions above exercised the cached plan.
    expect(stats.rows.length).toBe(1)
    expect(stats.rows[0]!.generic_plans).toBeGreaterThan(0)
  })
})

describe("pipelined scope: no GUC / transaction leak to the next borrower (pool size 1)", () => {
  const probe = async (): Promise<{ t: string | null; xact: string; txid: string | null }> => {
    const r = await db.query<{ t: string | null; xact: string; txid: string | null }>(
      "SELECT current_setting('mirabase.tenant', true) AS t, now()::text AS xact, pg_current_xact_id_if_assigned()::text AS txid")
    return r.rows[0]!
  }
  for (const [pipelined, prepared] of [[false, false], [true, false], [true, true]] as const) {
    test(`statement error, statement_timeout, cancel, terminate (pipelined=${String(pipelined)} prepared=${String(prepared)})`, async () => {
      open({ pipelined, prepared, extraOptions: "-c statement_timeout=300" })
      await db.query("CREATE TABLE leak_probe (id TEXT PRIMARY KEY, tenant TEXT)")
      // 1. statement error
      await expect(as("tenant_a", () => db.query("SELECT * FROM missing_table WHERE x = $1", [1]))).rejects.toMatchObject({ code: "42P01" })
      expect((await probe()).t ?? "").toBe("")
      // 2. statement_timeout mid-pipeline, after a write in the same statement
      await expect(as("tenant_a", () => db.query(
        "WITH w AS (INSERT INTO leak_probe VALUES ($1, current_setting('mirabase.tenant', true)) RETURNING 1) SELECT pg_sleep(1), (SELECT count(*) FROM w)", ["t1"]))).rejects.toMatchObject({ code: "57014" })
      expect((await probe()).t ?? "").toBe("")
      expect((await runAcrossAllTenants("x", () => db.query("SELECT * FROM leak_probe"))).rows).toEqual([])
      // 3. pg_cancel_backend from outside while the scoped statement runs
      const admin = new Client({ connectionString: scratch.config.url })
      await admin.connect()
      try {
        const running = as("tenant_a", () => db.query("SELECT pg_sleep(0.25), $1::text AS v", ["c"])).catch((e: unknown) => e)
        let pid: number | undefined
        for (let i = 0; i < 200 && pid === undefined; i += 1) {
          const r = await admin.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(0.25)%' AND state = 'active'")
          pid = r.rows[0]?.pid
        }
        expect(pid).toBeDefined()
        await admin.query("SELECT pg_cancel_backend($1)", [pid])
        expect(await running).toMatchObject({ code: "57014" })
        const after = await probe()
        expect(after.t ?? "").toBe("")
        expect(after.txid).toBeNull()
        // 4. pg_terminate_backend: connection loss mid pipeline
        const dying = as("tenant_a", () => db.query("SELECT pg_sleep(0.25), $1::text AS v", ["d"])).catch((e: unknown) => e)
        pid = undefined
        for (let i = 0; i < 200 && pid === undefined; i += 1) {
          const r = await admin.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(0.25)%' AND state = 'active'")
          pid = r.rows[0]?.pid
        }
        await admin.query("SELECT pg_terminate_backend($1)", [pid])
        const err = await dying
        expect(err).toBeInstanceOf(Error)
        const fresh = await probe()
        expect(fresh.t ?? "").toBe("")
        // the scoped statement after loss is still correctly scoped
        const ok = await as("tenant_b", () => db.query<{ t: string }>("SELECT current_setting('mirabase.tenant', true) AS t, $1::int AS one", [1]))
        expect(ok.rows[0]!.t).toBe("tenant_b")
      } finally {
        await admin.end()
      }
    })
  }

  test("server-side claim: if BEGIN/SET part fails, the pipelined statement is rejected, not run unscoped", async () => {
    // raw node-postgres pipeline client mirrors pipelinedScoped with a failing scope step
    const config: ClientConfig & { readonly pipeline: boolean } = { connectionString: scratch.config.url, options: scratch.config.options, pipeline: true }
    const client = new Client(config)
    await client.connect()
    try {
      await client.query("CREATE TABLE begin_fail (id TEXT, tenant TEXT DEFAULT current_setting('mirabase.tenant', true))")
      const a = client.query("BEGIN; SET LOCAL mirabase.tenant = 'tenant_a'; SELECT 1/0")
      const b = client.query({ text: "INSERT INTO begin_fail (id) VALUES ($1)", values: ["should-not-exist"] })
      const c = client.query("COMMIT")
      const settled = await Promise.allSettled([a, b, c])
      expect(settled.map((s) => s.status)).toEqual(["rejected", "rejected", "fulfilled"])
      expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({ code: "25P02" })
      expect((await client.query("SELECT count(*)::int AS c FROM begin_fail")).rows[0].c).toBe(0)
      expect((await client.query("SELECT current_setting('mirabase.tenant', true) AS t")).rows[0].t ?? "").toBe("")
    } finally {
      await client.end()
    }
  })
})
