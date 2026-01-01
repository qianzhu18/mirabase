import type { Db, Queryable } from "../ports/database.js"
import type { ConnectionPool, PooledConnection, TransactionEnvironment } from "../ports/connections.js"
import { tenantScopeAssignment, tenantScopeSessionAssignment } from "../domain/tenant-scope.js"

async function beginScoped(client: Queryable, environment: Pick<TransactionEnvironment, "currentScope">): Promise<void> {
  // BEGIN and SET LOCAL go in one simple query, so this is a single round trip.
  await client.exec(`BEGIN; ${tenantScopeAssignment(environment.currentScope())}`)
}

/** Transaction participants get no release/close capability; only the coordinator can commit. */
function transactionQueries(client: Queryable): Queryable {
  return { query: (sql, params) => client.query(sql, params), exec: (sql) => client.exec(sql) }
}

function createGate(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
}

/**
 * On a dedicated connection, top-level queries and transactions are queued so an autocommit statement cannot land
 * inside another transaction.
 */
export function createSessionDatabase(
  client: Queryable,
  close: () => Promise<void>,
  environment: Pick<TransactionEnvironment, "currentScope">,
): Db {
  const gate = createGate()
  let closed = false
  let sessionScope: string | undefined
  const applySessionScope = async (): Promise<void> => {
    const desired = tenantScopeSessionAssignment(environment.currentScope())
    if (desired === sessionScope) return
    await client.query(desired)
    sessionScope = desired
  }
  const topLevel = async <T>(work: () => Promise<T>): Promise<T> => {
    await applySessionScope()
    return work()
  }
  return {
    query: (sql, params) => gate(() => topLevel(() => client.query(sql, params))),
    exec: (sql) => gate(() => topLevel(() => client.exec(sql))),
    transaction: (callback) => gate(async () => {
      await beginScoped(client, environment)
      try {
        const result = await callback(transactionQueries(client))
        await client.query("COMMIT")
        return result
      } catch (error) {
        await client.query("ROLLBACK")
        throw error
      }
    }),
    // close bypasses the queue: the driver waits for in-flight statements itself, and a hung participant must not block
    // closing.
    close: async () => {
      if (closed) return
      closed = true
      await close()
    },
  }
}

async function rollbackQuietly(client: Queryable, environment: TransactionEnvironment): Promise<boolean> {
  try {
    await client.query("ROLLBACK")
    return false
  } catch (error) {
    environment.onRollbackError(error)
    return true
  }
}

/**
 * Pipelined scoped top-level statement: `BEGIN; SET LOCAL`, the statement and `COMMIT` are sent without waiting for
 * each reply; the server runs them in order, in one round trip.
 *
 * The semantics match three awaited calls and rest on server-side transaction state:
 * - BEGIN or the scope assignment fails: the transaction is aborted, the statement is rejected and `COMMIT` ends it as
 *   a rollback. The statement never runs without a scope.
 * - The statement fails: the transaction is aborted and `COMMIT` rolls back.
 * - `COMMIT` itself fails (deferred constraint, lost connection): a `ROLLBACK` follows, and if that fails the
 *   connection is discarded.
 * The first error in send order is thrown: a BEGIN error precedes a statement error.
 *
 * The order depends on all three calls reaching the driver's send queue synchronously: `beginScoped` calls `exec`
 * before its first await, and `work` is a thin wrapper over `client.query`. Do not await anything in `work` before
 * `client.query`: `COMMIT` would be sent ahead of the statement.
 */
async function pipelinedScoped<T>(
  client: PooledConnection,
  environment: TransactionEnvironment,
  work: (client: PooledConnection) => Promise<T>,
): Promise<{ readonly result: T } | { readonly error: unknown; readonly poisoned: boolean }> {
  const begin = beginScoped(client, environment)
  const statement = work(client)
  const commit = client.query("COMMIT")
  const [began, ran, committed] = await Promise.allSettled([begin, statement, commit])
  if (committed.status === "rejected") {
    const poisoned = await rollbackQuietly(client, environment)
    const error = began.status === "rejected" ? began.reason : ran.status === "rejected" ? ran.reason : committed.reason
    return { error, poisoned }
  }
  if (began.status === "rejected") return { error: began.reason, poisoned: false }
  if (ran.status === "rejected") return { error: ran.reason, poisoned: false }
  return { result: ran.value }
}

async function withPooledClient<T>(
  pool: ConnectionPool,
  environment: TransactionEnvironment,
  work: (client: PooledConnection) => Promise<T>,
): Promise<T> {
  const client = await pool.connect()
  if (environment.currentScope() === undefined) {
    try { return await work(client) } finally { client.release() }
  }
  if (environment.pipelinedStatements === true) {
    const outcome = await pipelinedScoped(client, environment, work).catch((error: unknown) => ({ error, poisoned: true }))
    client.release("poisoned" in outcome && outcome.poisoned)
    if ("error" in outcome) throw outcome.error
    return outcome.result
  }
  let poisoned = false
  try {
    await beginScoped(client, environment)
    const result = await work(client)
    await client.query("COMMIT")
    return result
  } catch (error) {
    poisoned = await rollbackQuietly(client, environment)
    throw error
  } finally {
    client.release(poisoned)
  }
}

/**
 * Top-level statement: on an error that means it did not run and is safe to retry (`retryOnFreshConnection`), retries
 * once on another connection.
 */
async function withRetryOnFreshConnection<T>(
  pool: ConnectionPool,
  environment: TransactionEnvironment,
  work: (client: PooledConnection) => Promise<T>,
): Promise<T> {
  try {
    return await withPooledClient(pool, environment, work)
  } catch (error) {
    if (environment.retryOnFreshConnection?.(error) !== true) throw error
    return withPooledClient(pool, environment, work)
  }
}

/**
 * A transaction borrows one connection for its whole duration; pooled top-level statements are independent of
 * transactions.
 */
export function createPooledDatabase(pool: ConnectionPool, environment: TransactionEnvironment): Db {
  return {
    query: (sql, params) => withRetryOnFreshConnection(pool, environment, (client) => client.query(sql, params)),
    exec: (sql) => withRetryOnFreshConnection(pool, environment, (client) => client.exec(sql)),
    transaction: async (callback) => {
      const client = await pool.connect()
      let poisoned = false
      try {
        await beginScoped(client, environment)
        const result = await callback(transactionQueries(client))
        await client.query("COMMIT")
        return result
      } catch (error) {
        poisoned = await rollbackQuietly(client, environment)
        throw error
      } finally {
        client.release(poisoned)
      }
    },
    close: () => pool.close(),
  }
}
