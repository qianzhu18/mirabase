import { AsyncLocalStorage } from "node:async_hooks"
import type { Db } from "../ports/database.js"
import { assertSafeTenant, type TenantScope } from "../domain/tenant-scope.js"

const storage = new AsyncLocalStorage<TenantScope>()

/** The scope of the current async chain, or `undefined` when none was declared (the database then shows no rows). */
export function currentTenantScope(): TenantScope | undefined {
  return storage.getStore()
}

/**
 * Runs a function in the scope of one tenant. The request path and the worker each call it once at their entry point.
 *
 * Nesting is allowed and the inner scope overrides the outer one: a cloud request starts under the process tenant and
 * narrows once authentication resolves the real tenant.
 */
export function runInTenantScope<T>(tenant: string, run: () => T): T {
  return storage.run({ kind: "tenant", tenant: assertSafeTenant(tenant) }, run)
}

// There is deliberately no `enterWith`-style setter. `AsyncLocalStorage.enterWith` called inside an awaited async
// function is invisible to the caller, whose continuation is bound to the context at the await, so such a setter would
// silently keep the outer tenant. Narrowing a tenant always goes through the callback form of `runInTenantScope`, with
// middleware wrapping the whole handler (see `cloud-api/tenant-middleware.ts`).

/**
 * Runs a function in the all-tenants scope. Keep call sites few and each one justified: this is the only opening in
 * row-level security.
 */
export function runAcrossAllTenants<T>(reason: string, run: () => T): T {
  return storage.run({ kind: "all", reason }, run)
}

export type BindDbToScopeOptions = {
  /**
   * `true` for a binding that names a tenant on purpose (`withEngineTenant`). If it is made inside an all-tenants scope
   * (a cross-tenant scan handing one row to a per-tenant helper), it narrows that scope to its tenant instead of
   * yielding to it. Without this the helper's "tenant-bound" statements ran with row-level security off, and a missing
   * `WHERE tenant = …` read or wrote every tenant.
   *
   * Only the all-tenants scope that was active when the binding was made is narrowed. An all-tenants scope declared
   * later, around a statement sent through the binding, is a deliberate cross-tenant read by code that already holds a
   * tenant view (resolving a publication of another tenant from a request) and keeps winning.
   *
   * Leave it off for a default binding (the engine's process tenant): a cross-tenant scan sends its statements through
   * that same `Db` and must keep the all-tenants scope it declared.
   */
  readonly narrowsAllTenants?: boolean
}

/**
 * Binds a `Db` to a scope: every statement sent through it runs in that scope unless an outer scope is already declared
 * (the more specific one wins, see `bindDbToTenant` in `engine.ts`).
 *
 * Bindings can nest: the outer binding runs first and sets the scope, and the inner one yields to it.
 *
 * One exception, opt-in through `narrowsAllTenants`: a tenant binding made inside an all-tenants scope does not yield
 * to that scope. A declared tenant scope is never replaced by another tenant: that would be a switch, not a narrowing.
 */
export function bindDbToScope(db: Db, scope: TenantScope, options: BindDbToScopeOptions = {}): Db {
  // Compared by identity: `runAcrossAllTenants` creates one scope object per call, so a nested or later all-tenants
  // scope is a different object and is not narrowed.
  const enclosing = currentTenantScope()
  const narrowed = options.narrowsAllTenants === true && scope.kind === "tenant" && enclosing?.kind === "all"
    ? enclosing
    : undefined
  const bind = <T>(work: () => Promise<T>): Promise<T> => {
    const current = currentTenantScope()
    return current === undefined || (narrowed !== undefined && current === narrowed) ? storage.run(scope, work) : work()
  }
  return {
    query: (sql, params) => bind(() => db.query(sql, params)),
    exec: (sql) => bind(() => db.exec(sql)),
    transaction: (callback) => bind(() => db.transaction(callback)),
    // close does not enter the scope: it closes the connection and reads no rows.
    close: () => db.close(),
  }
}
