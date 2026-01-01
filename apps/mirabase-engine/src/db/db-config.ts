/**
 * Configuration of production database connections.
 *
 * Runtime and migrations use two separate URLs on purpose. In the cloud the runtime goes through a transaction-mode
 * pool, where each statement may land on a different backend and a session-level advisory lock is lost or leaked.
 * Migrations therefore need a direct connection.
 *
 * GUCs go into the `options` startup parameter, never a `SET` after connecting: in a transaction-mode pool a `SET`
 * outside a transaction is lost when the connection is returned, while the pool groups connections by startup
 * parameters.
 */

/** What one connection (pooled or direct) needs. `options` is the GUC string of the startup packet. */
export type PgConnectionConfig = {
  readonly url: string
  readonly options: string
  readonly applicationName: string
  /**
   * Limit for establishing a direct connection (TCP, TLS and authentication). Defaults to `DEFAULT_CONNECT_TIMEOUT_MS`.
   * It covers only the handshake, not later statements, so long migration DDL is unaffected.
   */
  readonly connectTimeoutMs?: number
}

export type PgPoolConfig = PgConnectionConfig & {
  readonly poolSize: number
  /** Limit for acquiring a connection, including connecting. Fails instead of waiting forever. */
  readonly connectTimeoutMs: number
  readonly idleTimeoutMs: number
  /**
   * Minimum number of connections the pool keeps (`MIRABASE_DB_POOL_MIN`, default 0: all created lazily and closed when
   * idle). When above 0, that many are created at open and idle closing never goes below it, so requests under low
   * traffic do not pay for connecting. Cannot exceed the pool size.
   */
  readonly poolMin?: number
  /**
   * Enables pipelining on connections (`MIRABASE_DB_PIPELINE=on`, default off): a scoped top-level single statement
   * takes one round trip (`pipelinedScoped` in `@mirabase/database`). Statements inside a transaction still wait one by
   * one.
   */
  readonly pipeline?: boolean
  /**
   * Uses named statements for parameterized queries (`MIRABASE_DB_PREPARED=on`, default off): each SQL text is parsed
   * once per connection and PostgreSQL can reuse the plan. Only for deployments with a direct PostgreSQL connection:
   * transaction-mode poolers do not support named statements.
   */
  readonly prepared?: boolean
  /**
   * The `statement_timeout` the startup packet sets (milliseconds). The pool's client-side watchdog
   * (`createPoolDb`) is derived from it: a statement still unanswered `clientTimeoutGraceMs` after the server should
   * have cancelled it means the server is gone, not slow.
   */
  readonly statementTimeoutMs?: number
  /**
   * Grace past the statement timeout before the client gives up on a silent connection and destroys it
   * (`MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS`, default `DEFAULT_CLIENT_TIMEOUT_GRACE_MS`, 0 turns the watchdog off).
   */
  readonly clientTimeoutGraceMs?: number
}

export const RUNTIME_URL_ENV = "MIRABASE_DATABASE_URL"
export const MIGRATION_URL_ENV = "MIRABASE_MIGRATION_DATABASE_URL"
export const JOB_NOTIFY_URL_ENV = "MIRABASE_JOB_NOTIFY_DATABASE_URL"

/**
 * Default pool size. By default 4 workers each hold at most one transaction, and the read path and startup backfills
 * need a few more; 10 leaves headroom.
 *
 * A pool smaller than the worker count starves workers, so lower it together with `MIRABASE_WORKERS`.
 */
export const DEFAULT_POOL_SIZE = 10
const MAX_POOL_SIZE = 100

/**
 * Connection acquisition timeout. Connecting across the public network with TLS can take seconds on a bad network; 10
 * seconds indicates a real problem.
 */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000

/**
 * Idle timeout. Shorter than most cloud idle-disconnect policies so that the pool does not hold a connection the server
 * already closed.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000

/**
 * Server-side statement timeout. A runaway query holds a pool connection, and a full pool stalls the whole engine.
 *
 * Every runtime statement is expected to finish in seconds: batched INSERTs on the write path, full-text retrieval on
 * the read path, and checkpointed backfills. Long operations such as index builds run in the migration command on its
 * own connection, which sets no statement_timeout.
 */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 60_000

/**
 * Server-side `idle_in_transaction_session_timeout` of the runtime and migration connections. A transaction left open
 * by a process that stalled (event loop blocked, a task frozen by the orchestrator, a bug that awaits something slow
 * between statements) keeps its row and table locks and holds back vacuum on every table; the server ends such a
 * session after this long. No code path keeps a transaction idle for minutes on purpose: the longest wait inside one
 * is a vector index call (30 seconds per attempt, `search-projection/qdrant/transport.ts`).
 */
export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 300_000

/**
 * Grace of the client-side watchdog past the statement timeout in effect. The server cancels a statement at
 * `statement_timeout`; if no answer arrives this much later, the peer is gone (failover, instance replacement, a
 * silently dropped TCP flow) and only the kernel's retransmission timeout, about 15 minutes on Linux, would end the
 * wait. The watchdog destroys the connection instead so that the pool replaces it.
 */
export const DEFAULT_CLIENT_TIMEOUT_GRACE_MS = 30_000

/**
 * `lock_timeout` of the migration connection. DDL needs an ACCESS EXCLUSIVE lock, and once it queues every read and
 * write queues behind it, so one long query could freeze the product during a deployment. A failed migration that is
 * rerun is preferable.
 *
 * Set only after the advisory lock is held: waiting for an advisory lock is also subject to `lock_timeout`, and setting
 * it earlier would turn waiting for another migrating node into a failure.
 */
export const MIGRATION_LOCK_TIMEOUT_MS = 10_000

/** Loopback addresses. Any other host must declare sslmode explicitly (see `assertSslDeclared`). */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

function readPositiveInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  max: number,
): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${key}=${raw} is invalid; expected an integer from 1 to ${max} (default ${fallback})`)
  }
  return value
}

/** Like `readPositiveInt`, but `0` is allowed and means "off". */
function readNonNegativeInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: number,
  max: number,
): number {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${key}=${raw} is invalid; expected an integer from 0 (off) to ${max} (default ${fallback})`)
  }
  return value
}

/**
 * `MIRABASE_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` (default `DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS`); 0 sends nothing and
 * the server's setting applies.
 */
function idleInTransactionTimeoutOf(env: Readonly<Record<string, string | undefined>>): number {
  return readNonNegativeInt(env, "MIRABASE_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS, 3_600_000)
}

function readUrl(env: Readonly<Record<string, string | undefined>>, key: string, hint: string): string {
  const raw = env[key]?.trim()
  if (raw === undefined || raw === "") throw new Error(`${key} is not set: ${hint}`)
  return raw
}

/**
 * A non-loopback address must state sslmode in the connection string. `disable` is accepted as an explicit decision;
 * omitting it is not.
 *
 * node-postgres interprets `sslmode`. pg 8.x treats `require` as `verify-full`, while pg 9 returns to the weaker libpq
 * semantics, so write `verify-full` when certificate verification is wanted.
 */
function assertSslDeclared(url: string, key: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (error) {
    throw new Error(`${key} is not a valid connection string (expected postgres://…)`, { cause: error })
  }
  if (LOOPBACK_HOSTS.has(parsed.hostname)) return
  if (parsed.searchParams.get("sslmode") !== null) return
  throw new Error(
    `${key} points at the non-loopback host ${parsed.hostname} but the connection string has no sslmode. `
      + "a plaintext connection to a remote database must be an explicit choice: add ?sslmode=verify-full (verify the certificate) "
      + "or ?sslmode=disable (explicitly off)",
  )
}

/** Builds the startup `options` string. Values must not contain whitespace: PostgreSQL splits the string on it. */
function startupOptions(settings: ReadonlyMap<string, string>): string {
  const parts: string[] = []
  for (const [name, value] of settings) {
    if (/\s/.test(value)) throw new Error(`the value of GUC ${name} must not contain whitespace: ${JSON.stringify(value)}`)
    parts.push(`-c ${name}=${value}`)
  }
  return parts.join(" ")
}

/**
 * Maps `MIRABASE_DB_SCHEMA` to search_path. When unset the GUC is not sent and the default of the role applies. The
 * setting exists for databases whose administrator placed extensions in another schema.
 */
function resolveSearchPath(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const raw = env["MIRABASE_DB_SCHEMA"]?.trim()
  if (raw === undefined || raw === "") return undefined
  const names = raw.split(",").map((name) => name.trim()).filter((name) => name !== "")
  if (names.length === 0) throw new Error(`MIRABASE_DB_SCHEMA=${raw} is invalid: at least one schema name is required`)
  for (const name of names) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(name)) {
      throw new Error(`${JSON.stringify(name)} in MIRABASE_DB_SCHEMA is not a valid unquoted identifier`)
    }
  }
  return names.join(",")
}

/**
 * Runtime pool size (`MIRABASE_DB_POOL_SIZE`), the same number `resolveRuntimePgConfig` gives `openDb`. Exposed
 * separately for callers that need only this number without parsing the connection string.
 */
export function resolveRuntimePoolSize(env: Readonly<Record<string, string | undefined>>): number {
  return readPositiveInt(env, "MIRABASE_DB_POOL_SIZE", DEFAULT_POOL_SIZE, MAX_POOL_SIZE)
}

export function resolveRuntimePgConfig(env: Readonly<Record<string, string | undefined>>): PgPoolConfig {
  const url = readUrl(
    env,
    RUNTIME_URL_ENV,
    `the runtime connection to PostgreSQL, as a role without superuser or BYPASSRLS (docs/self-hosting.md, "Database roles"); behind a connection pooler, put the pooler address here and the direct address in ${MIGRATION_URL_ENV}`,
  )
  assertSslDeclared(url, RUNTIME_URL_ENV)

  const settings = new Map<string, string>()
  const searchPath = resolveSearchPath(env)
  if (searchPath !== undefined) settings.set("search_path", searchPath)
  const statementTimeoutMs = readPositiveInt(env, "MIRABASE_DB_STATEMENT_TIMEOUT_MS", DEFAULT_STATEMENT_TIMEOUT_MS, 3_600_000)
  settings.set("statement_timeout", String(statementTimeoutMs))
  const idleInTransaction = idleInTransactionTimeoutOf(env)
  if (idleInTransaction > 0) settings.set("idle_in_transaction_session_timeout", String(idleInTransaction))
  const jit = jitOf(env)
  if (jit !== undefined) settings.set("jit", jit)

  return {
    url,
    options: startupOptions(settings),
    applicationName: "mirabase-engine",
    poolSize: resolveRuntimePoolSize(env),
    connectTimeoutMs: readPositiveInt(
      env,
      "MIRABASE_DB_CONNECT_TIMEOUT_MS",
      DEFAULT_CONNECT_TIMEOUT_MS,
      600_000,
    ),
    idleTimeoutMs: readPositiveInt(env, "MIRABASE_DB_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS, 3_600_000),
    statementTimeoutMs,
    clientTimeoutGraceMs: readNonNegativeInt(env, "MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS", DEFAULT_CLIENT_TIMEOUT_GRACE_MS, 600_000),
    ...poolMinOf(env),
    ...(pipelineOf(env) ? { pipeline: true } : {}),
    ...(preparedOf(env, url) ? { prepared: true } : {}),
  }
}

/** Conventional ports of transaction-mode poolers: 6432 and 6543. */
const POOLER_PORTS = new Set(["6432", "6543"])

/**
 * Named statements work only on a direct PostgreSQL connection or a session-mode pool: a transaction-mode pool switches
 * backends per transaction, the statement name does not exist on the new backend, and the failure is an intermittent
 * 26000. When the runtime port looks like a pooler (6432, 6543), enabling `MIRABASE_DB_PREPARED` refuses to start; set
 * `MIRABASE_DB_PREPARED_DIRECT=on` to confirm a direct or session-mode connection. Only the port is checked, not the
 * host name: the session mode of the same pooler listens on 5432 and supports named statements.
 */
function preparedOf(env: Readonly<Record<string, string | undefined>>, url: string): boolean {
  if (!switchOf(env, "MIRABASE_DB_PREPARED")) return false
  if (switchOf(env, "MIRABASE_DB_PREPARED_DIRECT")) return true
  const port = portOf(url)
  if (port !== undefined && POOLER_PORTS.has(port)) {
    throw new Error(
      `MIRABASE_DB_PREPARED=on but port ${port} of ${RUNTIME_URL_ENV} looks like a transaction-mode pooler (no named statements); `
        + "for a direct or session-mode connection also set MIRABASE_DB_PREPARED_DIRECT=on",
    )
  }
  return true
}

function portOf(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    return parsed.searchParams.get("port") ?? (parsed.port === "" ? undefined : parsed.port)
  } catch {
    return undefined
  }
}

/**
 * `MIRABASE_DB_JIT`: `off` or `on` sets PostgreSQL's `jit` for the runtime connections; unset sends nothing and the
 * server's setting applies (on by default since PostgreSQL 12).
 *
 * JIT compiles a statement's expressions when its estimated cost passes `jit_above_cost`, on every execution, and pays
 * off only for statements that run for seconds. The retrieval statements here are estimated high (row-level-security
 * subplans multiply the estimate) and run in tens of milliseconds, so compilation is most of their time: measured on a
 * local stack on 2026-11-25, the statement that finds passages through distilled facts took about 2,500 ms with JIT and
 * 75 ms of that executing, and a `/v2` context request went from 2.8 s to 0.5 s with it off, with identical packs.
 * Migrations use their own connection and are not affected.
 */
function jitOf(env: Readonly<Record<string, string | undefined>>): "on" | "off" | undefined {
  const raw = env["MIRABASE_DB_JIT"]?.trim() ?? ""
  if (raw === "") return undefined
  if (raw === "on" || raw === "off") return raw
  throw new Error(`MIRABASE_DB_JIT=${raw} is invalid; expected on or off`)
}

function pipelineOf(env: Readonly<Record<string, string | undefined>>): boolean {
  return switchOf(env, "MIRABASE_DB_PIPELINE")
}

function switchOf(env: Readonly<Record<string, string | undefined>>, name: string): boolean {
  const raw = env[name]?.trim() ?? ""
  if (raw === "" || raw === "off") return false
  if (raw === "on") return true
  throw new Error(`${name}=${raw} is invalid; expected on or off`)
}

function poolMinOf(env: Readonly<Record<string, string | undefined>>): { readonly poolMin?: number } {
  const raw = env["MIRABASE_DB_POOL_MIN"]?.trim()
  if (raw === undefined || raw === "" || raw === "0") return {}
  const poolSize = resolveRuntimePoolSize(env)
  const min = Number(raw)
  if (!Number.isInteger(min) || min < 0 || min > poolSize) {
    throw new Error(`MIRABASE_DB_POOL_MIN=${raw} is invalid; expected an integer from 0 to MIRABASE_DB_POOL_SIZE (${String(poolSize)})`)
  }
  return { poolMin: min }
}

/**
 * Returns the loggable part of a connection string: `host:port/database`. The password never appears, so startup
 * banners and error messages must use this function instead of printing the URL.
 */
export function describePgTarget(url: string): string {
  const parsed = new URL(url)
  return `${parsed.host}/${decodeURIComponent(parsed.pathname.replace(/^\//, ""))}`
}

/**
 * Resolves the config of the dedicated direct connection for migrations.
 *
 * There is no fallback to the runtime URL. A fallback works on a single self-hosted server, but in the cloud it would
 * silently send migrations through a transaction pool, where the session lock fails and leaks intermittently. When both
 * are the same database, state the connection string twice.
 *
 * The connection sets no statement_timeout: index builds and table rewrites take minutes, and a statement cut midway
 * would restart every time. The safeguard is `lock_timeout`, set by `withMigrationLock` after the advisory lock is
 * held. It does set `idle_in_transaction_session_timeout`: a migration task that stalls between statements while
 * holding an ACCESS EXCLUSIVE lock would otherwise freeze every reader and writer until someone kills the session.
 */
export function resolveMigrationPgConfig(
  env: Readonly<Record<string, string | undefined>>,
): PgConnectionConfig {
  const url = readUrl(
    env,
    MIGRATION_URL_ENV,
    "migrations need a direct connection (a session-level advisory lock is lost on a transaction-mode pooler). "
      + `set it here explicitly even when it is the same database as ${RUNTIME_URL_ENV}`,
  )
  assertSslDeclared(url, MIGRATION_URL_ENV)

  const settings = new Map<string, string>()
  const searchPath = resolveSearchPath(env)
  if (searchPath !== undefined) settings.set("search_path", searchPath)
  const idleInTransaction = idleInTransactionTimeoutOf(env)
  if (idleInTransaction > 0) settings.set("idle_in_transaction_session_timeout", String(idleInTransaction))

  return {
    url,
    options: startupOptions(settings),
    applicationName: "mirabase-migrate",
    // Bounded handshake: without it a peer that accepts TCP but never advances TLS or authentication blocks connect
    // forever. Same setting as the runtime pool.
    connectTimeoutMs: readPositiveInt(env, "MIRABASE_DB_CONNECT_TIMEOUT_MS", DEFAULT_CONNECT_TIMEOUT_MS, 600_000),
  }
}

/**
 * Resolves the config of the direct connection for the cross-process wake-up channel (`LISTEN`). Returns undefined when
 * not configured: this is a latency optimization, and without it jobs queued by another process wait one idle backoff.
 *
 * - No fallback to `RUNTIME_URL_ENV`. In the cloud that URL is a transaction-mode pool, where `LISTEN` is either
 *   rejected or the subscription stays on a server connection that is later handed to another client, so notifications
 *   go elsewhere.
 * - No `options`. The connection only ever sends `LISTEN`, and channel names belong to no schema.
 * - A separate `application_name`, so that the connection can be found in `pg_stat_activity`.
 */
export function resolveJobNotifyPgConfig(
  env: Readonly<Record<string, string | undefined>>,
): PgConnectionConfig | undefined {
  const url = env[JOB_NOTIFY_URL_ENV]?.trim()
  if (url === undefined || url === "") return undefined
  assertSslDeclared(url, JOB_NOTIFY_URL_ENV)
  return { url, options: "", applicationName: "mirabase-job-notify" }
}

/**
 * Resolves the config of the direct connection for lexeme side table maintenance (`recall/lexeme-removals.ts`). Returns
 * undefined when not configured; the worker then skips that loop, and Spaces with deleted rows keep using the statement
 * that does not read the side table, which is slower but correct.
 *
 * Reuses `JOB_NOTIFY_URL_ENV`: the loop needs a real session (session-level advisory lock, `SET statement_timeout = 0`,
 * a `VACUUM` of seconds to minutes). On a transaction-mode pool the lock and the unlock would land on different server
 * connections and the lock would stay in the pool, and the `SET` would affect another client. The migration URL belongs
 * to the table owner and must not be given to the worker.
 *
 * Unlike the listen connection this one needs `search_path`, because the vacuum and the lock key depend on the current
 * schema, so it carries `options`.
 */
export function resolveLexemeMaintenancePgConfig(
  env: Readonly<Record<string, string | undefined>>,
): PgConnectionConfig | undefined {
  const config = resolveJobNotifyPgConfig(env)
  if (config === undefined) return undefined
  const settings = new Map<string, string>()
  const searchPath = resolveSearchPath(env)
  if (searchPath !== undefined) settings.set("search_path", searchPath)
  return {
    url: config.url,
    options: startupOptions(settings),
    applicationName: "mirabase-lexeme-maintenance",
    connectTimeoutMs: readPositiveInt(env, "MIRABASE_DB_CONNECT_TIMEOUT_MS", DEFAULT_CONNECT_TIMEOUT_MS, 600_000),
  }
}

/**
 * Resolves the config of the change feed listen connection. Reuses the same direct URL under the same rules, with its
 * own `application_name` so that it can be told apart in `pg_stat_activity`.
 */
export function resolveChangeNotifyPgConfig(
  env: Readonly<Record<string, string | undefined>>,
): PgConnectionConfig | undefined {
  const config = resolveJobNotifyPgConfig(env)
  return config === undefined ? undefined : { ...config, applicationName: "mirabase-change-notify" }
}
