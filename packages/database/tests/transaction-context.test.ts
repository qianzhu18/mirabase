import { describe, expect, it } from "vitest"
import {
  bindDbToScope, createPooledDatabase, currentTenantScope,
  runAcrossAllTenants, runInTenantScope, UnsafeTenantError,
  type ConnectionPool, type Db, type PooledConnection,
} from "../src/index.js"

function deferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describe("public transaction and tenant context", () => {
  it("isolates concurrent tenant chains and restores nested scopes", async () => {
    const entered = deferred()
    const resume = deferred()
    const first = runInTenantScope("alpha", async () => {
      entered.resolve()
      await resume.promise
      expect(currentTenantScope()).toEqual({ kind: "tenant", tenant: "alpha" })
      runInTenantScope("nested", () => {
        expect(currentTenantScope()).toEqual({ kind: "tenant", tenant: "nested" })
      })
      expect(currentTenantScope()).toEqual({ kind: "tenant", tenant: "alpha" })
    })
    await entered.promise
    runInTenantScope("beta", () => {
      expect(currentTenantScope()).toEqual({ kind: "tenant", tenant: "beta" })
    })
    expect(currentTenantScope()).toBeUndefined()
    resume.resolve()
    await first
    expect(() => runInTenantScope("bad' tenant", () => undefined)).toThrow(UnsafeTenantError)
  })

  it("preserves a caller scope through bound database participants", async () => {
    const observed: unknown[] = []
    const db: Db = {
      query: async () => { observed.push(currentTenantScope()); return { rows: [] } },
      exec: async () => [],
      transaction: async (work) => work(db),
      close: async () => undefined,
    }
    const bound = bindDbToScope(db, { kind: "tenant", tenant: "bound" })
    await bound.query("read")
    await runInTenantScope("request", () => bound.transaction((tx) => tx.query("read")))
    await runAcrossAllTenants("reclaim", () => bound.query("read"))
    expect(observed).toEqual([
      { kind: "tenant", tenant: "bound" },
      { kind: "tenant", tenant: "request" },
      { kind: "all", reason: "reclaim" },
    ])
    expect(currentTenantScope()).toBeUndefined()
  })

  it("a tenant view made inside an all-tenants scope narrows that scope, and only that one", async () => {
    const observed: unknown[] = []
    const db: Db = {
      query: async () => { observed.push(currentTenantScope()); return { rows: [] } },
      exec: async () => { observed.push(currentTenantScope()); return [] },
      transaction: async (work) => work(db),
      close: async () => undefined,
    }
    // The shape `withEngineTenant` builds: an explicit tenant view over the engine's default binding.
    const base = bindDbToScope(db, { kind: "tenant", tenant: "process" })
    const viewOf = (tenant: string): Db => bindDbToScope(base, { kind: "tenant", tenant }, { narrowsAllTenants: true })
    await runAcrossAllTenants("scan", async () => {
      const view = viewOf("job-tenant")
      await base.query("scan every tenant")
      await view.query("write one tenant")
      await view.exec("write one tenant")
      await view.transaction((tx) => tx.query("write one tenant"))
      // The narrowing ends with the statement: the scan keeps its own scope.
      expect(currentTenantScope()).toEqual({ kind: "all", reason: "scan" })
      // A nested all-tenants scope is a new declaration made with the view in hand: it wins.
      await runAcrossAllTenants("lookup", () => view.query("read another tenant on purpose"))
      // A declared tenant is never replaced.
      await runInTenantScope("request", () => view.query("read"))
    })
    // A view made outside any all-tenants scope yields to one declared later (a request resolving a public resource).
    const requestView = viewOf("request-tenant")
    await requestView.query("read")
    await runAcrossAllTenants("public-lookup", () => requestView.query("read another tenant on purpose"))
    // An all-tenants binding never narrows, whatever the option says.
    const admin = await runAcrossAllTenants("fixture", async () =>
      bindDbToScope(db, { kind: "all", reason: "fixture" }, { narrowsAllTenants: true }))
    await runInTenantScope("request", () => admin.query("read"))
    expect(observed).toEqual([
      { kind: "all", reason: "scan" },
      { kind: "tenant", tenant: "job-tenant" },
      { kind: "tenant", tenant: "job-tenant" },
      { kind: "tenant", tenant: "job-tenant" },
      { kind: "all", reason: "lookup" },
      { kind: "tenant", tenant: "request" },
      { kind: "tenant", tenant: "request-tenant" },
      { kind: "all", reason: "public-lookup" },
      { kind: "tenant", tenant: "request" },
    ])
  })

  it("rolls back all participants on the borrowed connection and releases it", async () => {
    const statements: string[] = []
    const releases: boolean[] = []
    let connections = 0
    const connection: PooledConnection = {
      query: async (sql) => { statements.push(sql); return { rows: [] } },
      exec: async (sql) => { statements.push(sql); return [] },
      release: (poisoned = false) => { releases.push(poisoned) },
    }
    const pool: ConnectionPool = {
      connect: async () => { connections += 1; return connection },
      close: async () => undefined,
    }
    const db = createPooledDatabase(pool, {
      currentScope: currentTenantScope,
      onRollbackError: () => { throw new Error("rollback should succeed") },
    })
    const failure = new Error("second participant failed")
    await expect(runInTenantScope("owner", () => db.transaction(async (tx) => {
      await tx.query("records participant")
      await tx.query("jobs participant")
      throw failure
    }))).rejects.toBe(failure)
    expect(connections).toBe(1)
    expect(statements).toEqual([
      "BEGIN; SET LOCAL mirabase.tenant = 'owner'",
      "records participant", "jobs participant", "ROLLBACK",
    ])
    expect(releases).toEqual([false])
  })
})
