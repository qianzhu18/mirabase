/**
 * Production driver: node-postgres against PostgreSQL.
 *
 * This is the only production file that imports `pg`; the rest of the engine uses `Db` and `Transaction` from
 * `@mirabase/database`.
 *
 * A transaction must be pinned to one connection. `pool.query()` may use a different backend each time, so sending
 * `BEGIN`, the statements and `COMMIT` to the pool separately loses atomicity without any error. `transaction()`
 * therefore checks out one client with `pool.connect()`, sends the whole `BEGIN → work → COMMIT` to it and releases it
 * at the end. Top-level `query()` uses `pool.query()`: it has autocommit semantics and must not fall into an open
 * transaction. `db-pg.test.ts` guards this.
 *
 * Transaction-mode poolers do not support named prepared statements. node-postgres uses a named statement only when the
 * query config has a `name`, which happens only with `MIRABASE_DB_PREPARED`; otherwise parameterized queries use
 * unnamed statements, which poolers forward.
 */

import { createHash } from "node:crypto"

import { Client, Pool, types } from "pg"
import type { ClientBase, PoolClient, PoolConfig } from "pg"

import type { PgConnectionConfig, PgPoolConfig } from "./db-config.js"
import { DEFAULT_CONNECT_TIMEOUT_MS, resolveRuntimePgConfig } from "./db-config.js"
import type { Db, QueryResult, Queryable } from "@mirabase/database"
import { assertLexicalIndexUsable, checkLexicalIndexSample } from "./db-lexical-guard.js"
import { lexicalIndexEnabled } from "../recall/lexical-index-switch.js"
import { assertRowLevelSecurityActive } from "./db-rls-guard.js"
import { currentTenantScope, createPooledDatabase, createSessionDatabase } from "@mirabase/database"
// Imports the runner directly, not migrations/index: that barrel also exports the migration command, which uses the
// connection wrappers here, so going through it would create an import cycle.
import { assertSchemaIsCurrent } from "../migrations/runner.js"
import { log } from "../observability/logger.js"
import { observeDbPoolWait } from "../observability/db-pool-metrics.js"
import { recordPoolWaitSample, registerPoolStats } from "../observability/runtime-metrics.js"

/**
 * Parses int8 as a JS number. node-postgres returns it as a string by default, and code that reads `count(*)` without
 * `::int` would get "3" instead of 3. Counts and ids in this code base stay far below 2^53. Idempotent; the test
 * infrastructure calls it too.
 */
export function configurePgTypeParsers(): void {
  types.setTypeParser(types.builtins.INT8, Number)
}

configurePgTypeParsers()

/**
 * Maps a node-postgres result to rows. The driver returns an array for multiple statements and a single object for one.
 */
function rowsOf(result: unknown): readonly unknown[] {
  if (typeof result === "object" && result !== null && "rows" in result && Array.isArray(result.rows)) {
    return result.rows
  }
  // No fallback to an empty array: an unexpected shape means the driver changed, and returning no rows would disguise
  // that as an empty result.
  throw new TypeError(`unexpected node-postgres result shape: ${typeof result}`)
}

const MAX_CACHED_STATEMENT_NAMES = 4096
const statementNames = new Map<string, string>()

/**
 * Returns the name of a named statement: a hash of the SQL text. node-postgres parses a name once per connection and
 * then only binds, so PostgreSQL does not parse and plan again; planning is expensive with row-level security policies.
 * The same text always gets the same name, and a collision makes the driver fail rather than use the wrong plan.
 */
function statementName(sql: string): string {
  const known = statementNames.get(sql)
  if (known !== undefined) return known
  const name = `m_${createHash("sha1").update(sql).digest("hex").slice(0, 24)}`
  // The name depends only on the text, so it is cached to avoid hashing kilobytes of SQL per statement. The SQL of the
  // engine is a finite set of constants; the cache is cleared when full.
  if (statementNames.size >= MAX_CACHED_STATEMENT_NAMES) statementNames.clear()
  statementNames.set(sql, name)
  return name
}

/**
 * Maximum parameter count for a named statement, and maximum number of named statements per connection. A named
 * statement stays on the server until the connection closes, and each distinct SQL text holds a parse tree and a plan.
 * Batched writes build `VALUES` lists whose text varies with the row count, so statements with many parameters are not
 * named.
 *
 * Names on a connection are kept in LRU order: when full, the least recently used one is evicted and the new statement
 * is still named. Evicted names are removed from the server with `DEALLOCATE` the next time the connection is borrowed
 * (`borrow`), before it is handed to the caller, when no statement is in flight and no transaction is open; if that
 * fails the connection is discarded. Names are never reused: a text that is evicted and used again gets a name with a
 * new serial, so the record of parsed names in the driver (`parsedStatements`) cannot disagree with the server.
 */
export const MAX_PREPARED_PARAMS = 32
export const MAX_PREPARED_PER_CONNECTION = 128

type ConnectionStatements = {
  /** Hash of the text to its current name on this connection. Map order is recency order, oldest first. */
  readonly names: Map<string, string>
  /** Evicted names not yet removed from the server. */
  readonly evicted: string[]
  serial: number
}

/** Named statements per connection. The entry goes away with the connection object. */
const statementsOnConnection = new WeakMap<ClientBase, ConnectionStatements>()

function preparedNameFor(client: ClientBase, sql: string, paramCount: number): string | undefined {
  if (paramCount > MAX_PREPARED_PARAMS) return undefined
  const key = statementName(sql)
  let state = statementsOnConnection.get(client)
  if (state === undefined) {
    state = { names: new Map(), evicted: [], serial: 0 }
    statementsOnConnection.set(client, state)
  }
  const known = state.names.get(key)
  if (known !== undefined) {
    state.names.delete(key)
    state.names.set(key, known)
    return known
  }
  if (state.names.size >= MAX_PREPARED_PER_CONNECTION) {
    const oldest = state.names.entries().next().value
    if (oldest !== undefined) {
      state.names.delete(oldest[0])
      state.evicted.push(oldest[1])
    }
  }
  state.serial += 1
  const name = `${key}_${state.serial.toString(36)}`
  state.names.set(key, name)
  return name
}

/**
 * The two driver-internal tables (`connection.parsedStatements` and `submittedNamedStatements` in node-postgres 8).
 * Returns undefined when the shape differs.
 */
function driverStatementTables(client: ClientBase): { readonly parsed: object; readonly submitted: object } | undefined {
  const connection: unknown = Reflect.get(client, "connection")
  if (typeof connection !== "object" || connection === null) return undefined
  const parsed: unknown = Reflect.get(connection, "parsedStatements")
  const submitted: unknown = Reflect.get(connection, "submittedNamedStatements")
  if (typeof parsed !== "object" || parsed === null || typeof submitted !== "object" || submitted === null) return undefined
  return { parsed, submitted }
}

/**
 * Removes evicted names from the server before the connection is borrowed, in one round trip. Only names the driver
 * recorded as parsed are removed: a statement that failed to parse does not exist on the server and `DEALLOCATE` would
 * fail. Returns false when the connection must not be used again: the removal failed, so server and driver may disagree
 * about its statements.
 */
async function deallocateEvicted(client: ClientBase): Promise<boolean> {
  const state = statementsOnConnection.get(client)
  if (state === undefined || state.evicted.length === 0) return true
  const evicted = state.evicted.splice(0)
  const tables = driverStatementTables(client)
  // When the driver shape is not recognized, all names are removed: a failure discards the connection, which is better
  // than statements accumulating on the server.
  const names = tables === undefined ? evicted : evicted.filter((name) => Reflect.has(tables.parsed, name))
  if (names.length > 0) {
    try {
      await client.query(names.map((name) => `DEALLOCATE "${name}"`).join("; "))
    } catch (error) {
      log.warn("db.deallocate_failed", { count: names.length }, error)
      return false
    }
  }
  if (tables !== undefined) {
    for (const name of evicted) {
      Reflect.deleteProperty(tables.parsed, name)
      Reflect.deleteProperty(tables.submitted, name)
    }
  }
  return true
}

/**
 * Reports whether the named statements on this connection can no longer be used and the statement did not execute:
 * - `0A000 cached plan must not change result type`: the table changed after the statement was prepared (a rolling
 *   upgrade added a column and `SELECT *` changed shape).
 * - `26000` (prepared statement does not exist): the driver believes it prepared the statement but the server no longer
 *   has it. When parameter serialization fails on the client, node-postgres has the server close the statement but
 *   still remembers it.
 * In both cases the connection state is broken: the connection is discarded, and a top-level single statement retries
 * once on a new one (`retryOnFreshConnection` in `@mirabase/database`).
 */
export function isStalePreparedPlan(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false
  return error.code === "26000" || isPlanResultChange(error)
}

/**
 * The table changed after statements were prepared: every connection that prepared statements before then is equally
 * stale.
 */
function isPlanResultChange(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "0A000"
    && "message" in error && typeof error.message === "string"
    && error.message.includes("cached plan must not change result type")
}

async function runQuery<Row>(
  client: ClientBase,
  sql: string,
  params?: readonly unknown[],
  prepared = false,
): Promise<QueryResult<Row>> {
  // `values` must not be passed as an explicit undefined, or node-postgres uses the extended protocol for a statement
  // that should use the simple protocol. Statements with parameters use the extended protocol anyway and get a name
  // when `prepared` is set (`MIRABASE_DB_PREPARED`).
  if (params === undefined) return { rows: (await client.query({ text: sql })).rows }
  const name = prepared ? preparedNameFor(client, sql, params.length) : undefined
  const result = await client.query(name === undefined ? { text: sql, values: [...params] } : { name, text: sql, values: [...params] })
  return { rows: result.rows }
}

async function runExec(client: ClientBase, sql: string): Promise<readonly QueryResult[]> {
  const raw: unknown = await client.query(sql)
  const entries = Array.isArray(raw) ? raw : [raw]
  return entries.map((entry) => ({ rows: rowsOf(entry) }))
}

/** Wraps a client as a `Queryable`. This is the transaction handle. */
function clientQueryable(client: ClientBase, prepared = false): Queryable {
  return {
    query: (sql, params) => runQuery(client, sql, params, prepared),
    exec: (sql) => runExec(client, sql),
  }
}

/** pg handles only connections and result mapping; same-connection coordination belongs to the database package. */
export function createClientDb(client: ClientBase, close: () => Promise<void>): Db {
  return createSessionDatabase(clientQueryable(client), close, { currentScope: currentTenantScope })
}

/**
 * When the server drops a checked-out connection (`pg_terminate_backend`, failover, idle timeout), node-postgres emits
 * `error` on the client. The pool listens only on idle connections, so without a listener Node treats the event as an
 * uncaught exception and the process exits, although the running query receives the same error anyway. Each client
 * therefore gets a log-only listener the first time it is checked out.
 */
const errorWatched = new WeakSet<ClientBase>()

function watchCheckedOutErrors(client: ClientBase): void {
  if (errorWatched.has(client)) return
  errorWatched.add(client)
  client.on("error", (error: Error) => log.warn("db.checked_out_client_error", undefined, error))
}

/**
 * Reads a `statement_timeout` assignment out of SQL text: `SET [LOCAL|SESSION] statement_timeout = 900000`,
 * `... TO '15min'`. Returns milliseconds (0 = no limit), or undefined when the text sets nothing. Used by the
 * client-side watchdog to follow the limits the engine raises for one transaction (tenant purge, digests).
 */
export function statementTimeoutSetBy(sql: string): number | undefined {
  // Each whitespace run has exactly one quantifier that can take it, so the match is linear (ReDoS gate).
  const match = /\bSET\s+(?:LOCAL\s+|SESSION\s+)?statement_timeout\s*(?:=|TO)\s*(?:'\s*)?(\d+)(?:\s*(ms|s|min|h)\b)?/iu.exec(sql)
  if (match === null) return undefined
  const value = Number(match[1])
  const unit = (match[2] ?? "ms").toLowerCase()
  const factor = unit === "h" ? 3_600_000 : unit === "min" ? 60_000 : unit === "s" ? 1000 : 1
  return value * factor
}

/**
 * Ends a connection whose peer stopped answering, without waiting for it: `end()` of a pipelined client waits for the
 * in-flight statements to drain, which never happens when the server is gone. Destroying the socket rejects the
 * pending statements with "Connection terminated" and makes the client unqueryable, so the pool discards it.
 */
function destroyConnection(client: ClientBase): void {
  const connection: unknown = Reflect.get(client, "connection")
  const stream: unknown = typeof connection === "object" && connection !== null ? Reflect.get(connection, "stream") : undefined
  if (typeof stream === "object" && stream !== null && typeof Reflect.get(stream, "destroy") === "function") {
    (stream as { destroy: (error?: Error) => void }).destroy(new Error("database connection watchdog: no answer from the server"))
    return
  }
  void (client as Client).end().catch(() => {})
}

export type PoolDbOptions = {
  readonly pipelined?: boolean
  readonly prepared?: boolean
  /**
   * `statement_timeout` of the pool's connections (milliseconds) and the watchdog grace past it. With both set and the
   * grace above 0, a statement that is still unanswered `statementTimeoutMs + clientTimeoutGraceMs` after it was sent
   * destroys its connection. The server should have cancelled it long before, so the peer is gone; without the
   * watchdog the wait ends only at the kernel's TCP retransmission timeout (about 15 minutes), holding a pool slot the
   * whole time. A transaction that raises its own limit (`SET LOCAL statement_timeout`) raises the watchdog with it;
   * 0 there turns it off for the rest of that checkout.
   */
  readonly statementTimeoutMs?: number
  readonly clientTimeoutGraceMs?: number
}

export function createPoolDb(pool: Pool, options: PoolDbOptions = {}): Db {
  const prepared = options.prepared === true
  const grace = options.clientTimeoutGraceMs ?? 0
  const watchdogBase = options.statementTimeoutMs !== undefined && options.statementTimeoutMs > 0 && grace > 0
    ? options.statementTimeoutMs
    : undefined
  // Stale-plan generation: once any connection hits a result-type change, the table has changed and every connection
  // that prepared statements before then is stale. Each connection records the generation of its first checkout; a
  // connection from an older generation is discarded at checkout, so a retry does not land on another stale connection.
  //
  // Only a connection of the current generation advances the generation. Older connections are discarded anyway, and
  // letting them advance it would discard freshly created connections on every wave.
  let staleGeneration = 0
  const bornIn = new WeakMap<ClientBase, number>()
  const borrow = async (): Promise<PoolClient> => {
    for (let attempt = 0; ; attempt += 1) {
      const client = await pool.connect()
      watchCheckedOutErrors(client)
      const born = bornIn.get(client)
      if (born === undefined) {
        bornIn.set(client, staleGeneration)
        return client
      }
      const current = !prepared || born >= staleGeneration || attempt > pool.options.max + 1
      if (current && (!prepared || await deallocateEvicted(client))) return client
      client.release(true)
    }
  }
  // In-use, idle and waiting connection counts for the runtime metrics (`observability/runtime-metrics.ts`), read from
  // the pool's own counters without touching the database.
  registerPoolStats(() => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }))
  return createPooledDatabase({
    connect: async () => {
      // Connection wait time is recorded separately (`mirabase_db_pool_wait_seconds`, registered only for the developer
      // API): when the pool is full requests queue here, and no SQL timing includes it.
      const started = performance.now()
      const client = await borrow()
      const waited = (performance.now() - started) / 1000
      observeDbPoolWait(waited)
      recordPoolWaitSample(waited)
      const queryable = clientQueryable(client, prepared)
      // The cached statement plans on this connection are stale: it is discarded on release.
      let stale = false
      // Statement limit in effect on this checkout, for the watchdog. A checkout is one transaction or one statement,
      // so a `SET LOCAL` raise lasts exactly as long as this closure.
      let limitMs = watchdogBase
      const guarded = <T>(sql: string, start: () => Promise<T>): Promise<T> => {
        if (watchdogBase === undefined) return start()
        const raised = statementTimeoutSetBy(sql)
        const limit = limitMs
        const running = start()
        if (raised !== undefined) limitMs = raised === 0 ? undefined : raised
        if (limit === undefined) return running
        const timer = setTimeout(() => {
          stale = true
          log.error("db.client_watchdog_fired", { waited_ms: limit + grace })
          destroyConnection(client)
        }, limit + grace)
        timer.unref()
        return running.finally(() => clearTimeout(timer))
      }
      const watch = <T>(running: Promise<T>): Promise<T> => running.catch((error: unknown) => {
        if (prepared && isStalePreparedPlan(error)) {
          stale = true
          // 26000 concerns only this connection (driver and server disagree) and does not mean the table changed: only
          // this connection is discarded.
          const born = bornIn.get(client)
          if (isPlanResultChange(error) && born !== undefined && born >= 0) staleGeneration = Math.max(staleGeneration, born + 1)
          bornIn.set(client, -1)
        }
        throw error
      })
      return {
        query: (sql, params) => watch(guarded(sql, () => queryable.query(sql, params))),
        exec: (sql) => watch(guarded(sql, () => queryable.exec(sql))),
        release: (poisoned?: boolean) => client.release(poisoned === true || stale),
      }
    },
    close: () => pool.end(),
  }, {
    currentScope: currentTenantScope,
    onRollbackError: (error) => log.error("db.rollback_failed", undefined, error),
    ...(options.pipelined === true ? { pipelinedStatements: true } : {}),
    ...(prepared ? { retryOnFreshConnection: isStalePreparedPlan } : {}),
  })
}

/**
 * A session connection used only to receive `LISTEN` notifications.
 *
 * It is not a `Db`: notifications are an event stream on a connection, not a query result. It also offers no `query` on
 * purpose: behind it is one dedicated connection outside the pool, which must not become a second database handle.
 *
 * The type lives here to keep `db-pg.ts` the only production file that imports `pg`.
 */
export type NotificationConnection = {
  /**
   * Subscribes to a channel. When it returns, `LISTEN` is in effect on the server. The callback receives the payload;
   * an empty payload is an empty string.
   */
  readonly listen: (channel: string, onNotification: (payload: string) => void) => Promise<void>
  /**
   * Calls back once when the connection closes (closed by the server, network failure, `pg_terminate_backend` or
   * `close`). Notifications are not queued while disconnected, so the caller must reconnect and check for missed work.
   */
  readonly onClosed: (handler: () => void) => void
  /** Idempotent and never throws: an error on the shutdown path would mask the real cause. */
  readonly close: () => Promise<void>
}

/**
 * A `LISTEN` channel name cannot be a parameter and is concatenated into SQL, so the allowed values are restricted
 * here.
 */
const SAFE_CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * Opens a dedicated connection for `LISTEN`.
 *
 * `keepAlive`: the connection may stay silent for hours and a NAT or load balancer may drop it silently; keepalive lets
 * the kernel detect the dead connection so that the reconnect logic can run.
 *
 * `connectionTimeoutMillis`: without it the handshake can wait forever, which would stall the reconnect loop and the
 * stop on process exit. It reuses the pool default rather than a separate environment variable.
 */
/**
 * Liveness probe of the `LISTEN` connection. Keepalive alone finds a dead peer only after the kernel's probe count
 * (often more than ten minutes), and during a failover the old server can vanish without a reset, so the connection
 * looks open while notifications go nowhere. Every `intervalMs` a `SELECT 1` is sent; no answer within `timeoutMs`
 * destroys the connection, which fires `onClosed` and the caller's reconnect.
 */
export type NotificationPing = { readonly intervalMs: number; readonly timeoutMs: number }
export const DEFAULT_NOTIFICATION_PING: NotificationPing = { intervalMs: 60_000, timeoutMs: 15_000 }

export async function connectPgNotificationConnection(
  config: PgConnectionConfig,
  ping: NotificationPing | undefined = DEFAULT_NOTIFICATION_PING,
): Promise<NotificationConnection> {
  const client = new Client({
    connectionString: config.url,
    application_name: config.applicationName,
    ...(config.options === "" ? {} : { options: config.options }),
    keepAlive: true,
    connectionTimeoutMillis: DEFAULT_CONNECT_TIMEOUT_MS,
  })
  await client.connect()

  let closed = false
  const closedHandlers: (() => void)[] = []
  const markClosed = (): void => {
    if (closed) return
    closed = true
    for (const handler of closedHandlers.splice(0)) handler()
  }
  // Without a listener node-postgres raises connection-level errors as uncaught exceptions and the process dies, while
  // a broken wake-up channel should only degrade to polling.
  client.on("error", (error: unknown) => {
    log.error("db.notify_client_error", undefined, error)
    markClosed()
  })
  client.on("end", markClosed)

  if (ping !== undefined) {
    let probing = false
    const interval = setInterval(() => {
      if (closed) {
        clearInterval(interval)
        return
      }
      if (probing) return
      probing = true
      const deadline = setTimeout(() => {
        log.error("db.notify_ping_timeout", { timeout_ms: ping.timeoutMs })
        destroyConnection(client)
        markClosed()
      }, ping.timeoutMs)
      deadline.unref()
      client.query("SELECT 1").then(
        () => undefined,
        // A failed probe on a live socket is reported by the connection's own error and end events.
        () => undefined,
      ).finally(() => {
        clearTimeout(deadline)
        probing = false
      })
    }, ping.intervalMs)
    interval.unref()
    closedHandlers.push(() => clearInterval(interval))
  }

  return {
    listen: async (channel, onNotification) => {
      if (!SAFE_CHANNEL.test(channel)) throw new Error(`invalid LISTEN channel name: ${JSON.stringify(channel)}`)
      client.on("notification", (message) => {
        // The connection subscribes to one channel, but the check is free: with a second channel, a missing check would
        // silently accept its events.
        if (message.channel === channel) onNotification(message.payload ?? "")
      })
      await client.query(`LISTEN ${channel}`)
    },
    onClosed: (handler) => {
      if (closed) {
        handler()
        return
      }
      closedHandlers.push(handler)
    },
    close: async () => {
      if (closed) return
      markClosed()
      try {
        await client.end()
      } catch (error) {
        log.error("db.notify_client_close_failed", undefined, error)
      }
    },
  }
}

/**
 * Opens a direct connection from the config. Used by the migration command and the test infrastructure; the runtime
 * uses the pool.
 *
 * The handshake is bounded: the node-postgres Client defaults to `connectionTimeoutMillis = 0`, and a peer that accepts
 * TCP but never advances TLS or authentication would block `connect()` forever. The timeout covers only the handshake
 * (until ReadyForQuery), not later long DDL. On failure the half-open connection is closed before throwing.
 */
export async function connectPgClient(config: PgConnectionConfig): Promise<Client> {
  const client = new Client({
    connectionString: config.url,
    application_name: config.applicationName,
    ...(config.options === "" ? {} : { options: config.options }),
    connectionTimeoutMillis: config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
  })
  try {
    await client.connect()
  } catch (error) {
    await client.end().catch(() => {})
    throw error
  }
  return client
}

/**
 * Creates the connection pool from the config. It does not connect: node-postgres connects lazily on the first query.
 *
 * `options` (startup GUCs) is passed as its own field rather than in the connection string, where spaces would need
 * escaping.
 */
/** First keepalive probe after this much silence on a pooled connection. */
const POOL_KEEPALIVE_INITIAL_DELAY_MS = 30_000

export function createPgPool(config: PgPoolConfig): Pool {
  // `pipeline` is a client option of node-postgres 8.23 that the type package (8.21) does not declare yet, so it goes
  // through an object type that declares it.
  const options: PoolConfig & { readonly pipeline?: boolean } = {
    connectionString: config.url,
    application_name: config.applicationName,
    ...(config.options === "" ? {} : { options: config.options }),
    max: config.poolSize,
    ...(config.poolMin === undefined ? {} : { min: config.poolMin }),
    connectionTimeoutMillis: config.connectTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    // TCP keepalive on pooled connections too, not only the LISTEN one: a connection kept idle (`MIRABASE_DB_POOL_MIN`)
    // across a database failover is otherwise found dead only by the next statement sent on it.
    keepAlive: true,
    keepAliveInitialDelayMillis: POOL_KEEPALIVE_INITIAL_DELAY_MS,
    ...(config.pipeline === true ? { pipeline: true } : {}),
  }
  const pool = new Pool(options)
  // The pool emits 'error' when the server drops an idle connection. Without a listener Node treats it as an uncaught
  // exception and the process exits.
  pool.on("error", (error: unknown) => log.error("db.pool_client_error", undefined, error))
  return pool
}

/**
 * Opens `MIRABASE_DB_POOL_MIN` connections concurrently at startup and returns them. The `min` of the pool only stops
 * idle closing below that number and does not create connections itself. The default 0 does nothing.
 */
async function warmPool(pool: Pool, count: number): Promise<void> {
  if (count <= 0) return
  const clients = await Promise.all(Array.from({ length: count }, () => pool.connect()))
  for (const client of clients) client.release()
}

/**
 * Production implementation of `openDb`. It does not run migrations: they are a separate deployment step
 * (`migrate.ts`), because several nodes starting together would migrate concurrently.
 *
 * The ledger is verified at open instead: a database that is behind fails with both version numbers and the command to
 * run, rather than serving with a partial schema.
 */
export async function openPgDb(handle?: string): Promise<Db> {
  if (handle !== undefined) {
    throw new Error(
      `openDb(${JSON.stringify(handle)}): Postgres has no "data directory"; `
        + "the database is chosen by the connection string. Only the test harness still passes this argument (as a stable key for an isolated schema)",
    )
  }
  const config: PgPoolConfig = resolveRuntimePgConfig(process.env)
  const pool = createPgPool(config)
  const db = createPoolDb(pool, {
    pipelined: config.pipeline === true,
    prepared: config.prepared === true,
    ...(config.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: config.statementTimeoutMs }),
    ...(config.clientTimeoutGraceMs === undefined ? {} : { clientTimeoutGraceMs: config.clientTimeoutGraceMs }),
  })
  try {
    await warmPool(pool, config.poolMin ?? 0)
    await assertSchemaIsCurrent(db)
    // Verifies that the tenant isolation policies from migration 0031 actually apply to this database role. A superuser
    // or BYPASSRLS role silently bypasses every policy, so this is checked at open.
    await assertRowLevelSecurityActive(db)
    // Lexeme side table (migration 0128): read policy, sync triggers, function grants and index. A defect in any of
    // them raises no request error and only loses results, slows retrieval down or widens what can be read, so it is
    // also checked at open.
    await assertLexicalIndexUsable(db)
    // Once the shape is right, the data is sampled. A failed sample does not block startup: it writes a database-wide
    // marker and lexical retrieval falls back to the statement that does not use the side table. Skipped when
    // `MIRABASE_LEXICAL_INDEX` is off: reads do not use the side table, and computing keys for the sample would insert
    // rows into the ordinal table.
    if (lexicalIndexEnabled(process.env)) {
      const distrusted = await checkLexicalIndexSample(db)
      if (distrusted !== undefined) log.error("db.lexical_index_distrusted", { reason: distrusted })
    }
    return db
  } catch (error) {
    await db.close()
    throw error
  }
}

/**
 * Opens the dedicated connection for lexeme side table maintenance (`recall/lexeme-removals.ts`), using the direct
 * connection from `resolveLexemeMaintenancePgConfig`; a transaction pool supports neither the session lock nor `SET`.
 * The session takes a session-level advisory lock so that only one process runs a round at a time, runs
 * `VACUUM (VERBOSE) chunk_lexemes` (which cannot run in a transaction, while every pooled statement is wrapped in one)
 * and returns each server message with its detail. `close` releases the lock with the connection.
 *
 * In a two-role deployment the runtime role needs MAINTAIN on the table (PostgreSQL 17 and later; granted by
 * `migrations/deploy.ts`).
 */
export async function openLexemeMaintenanceSession(config: PgConnectionConfig, signal?: AbortSignal): Promise<LexemeMaintenanceSession> {
  if (signal?.aborted === true) throw new Error("lexical maintenance aborted before it started")
  const client = await connectPgClient(config)
  const messages: string[] = []
  client.on("notice", (notice) => { messages.push(`${notice.message ?? ""}\n${notice.detail ?? ""}`) })
  // On shutdown the connection is closed without waiting: the server cancels the vacuum, which can be interrupted and
  // resumed later, and the lock is released.
  const abort = (): void => { void client.end().catch(() => {}) }
  signal?.addEventListener("abort", abort, { once: true })
  return {
    async tryLock() {
      const row = (await client.query<{ readonly locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext('mirabase.lexeme_removals'), hashtext(current_schema())) AS locked")).rows[0]
      return row?.locked === true
    },
    async unlock() {
      const row = (await client.query<{ readonly unlocked: boolean }>(
        "SELECT pg_advisory_unlock(hashtext('mirabase.lexeme_removals'), hashtext(current_schema())) AS unlocked")).rows[0]
      // False means the lock and the unlock ran on different server connections (the URL is a transaction pool) and the
      // lock was left elsewhere.
      if (row?.unlocked !== true) throw new Error("lexical maintenance: advisory unlock found no lock held by this session (is the URL a transaction pooler?)")
    },
    async vacuum() {
      messages.length = 0
      // Vacuuming a large table can take far longer than the statement timeout.
      await client.query("SET statement_timeout = 0")
      await client.query("VACUUM (VERBOSE) chunk_lexemes")
      return [...messages]
    },
    async close() {
      signal?.removeEventListener("abort", abort)
      await client.end().catch(() => {})
    },
  }
}

export type LexemeMaintenanceSession = {
  /** Single-flight lock for a round: returns false while another process is running one. */
  readonly tryLock: () => Promise<boolean>
  readonly unlock: () => Promise<void>
  readonly vacuum: () => Promise<readonly string[]>
  readonly close: () => Promise<void>
}
