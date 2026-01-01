import type { Queryable } from "./database.js"
import type { TenantScope } from "../domain/tenant-scope.js"

/** A connection lent by the outer driver; `release(true)` must destroy a connection whose state is unknown. */
export type PooledConnection = Queryable & { release(poisoned?: boolean): void }
export type ConnectionPool = {
  connect(): Promise<PooledConnection>
  close(): Promise<void>
}
export type TransactionEnvironment = {
  currentScope(): TenantScope | undefined
  onRollbackError(error: unknown): void
  /**
   * Whether connections pipeline (`pipeline: true` in node-postgres). When on, a scoped top-level statement sends BEGIN
   * with the tenant assignment, the statement and COMMIT at once, in one round trip instead of three (`pipelinedScoped`
   * in `transactions.ts`). Off by default.
   */
  readonly pipelinedStatements?: boolean
  /**
   * Returns true when the error means the statement never ran and is safe to retry on another connection (for example a
   * cached plan made stale by a schema change). A scoped top-level statement is then retried once on a fresh
   * connection; transactions are never retried because the callback may have had other effects. Without it nothing is
   * retried.
   */
  readonly retryOnFreshConnection?: (error: unknown) => boolean
}
