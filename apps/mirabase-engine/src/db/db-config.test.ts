import { describe, expect, test } from "vitest"

import {
  DEFAULT_POOL_SIZE,
  JOB_NOTIFY_URL_ENV,
  MIGRATION_URL_ENV,
  RUNTIME_URL_ENV,
  describePgTarget,
  resolveLexemeMaintenancePgConfig,
  resolveMigrationPgConfig,
  resolveRuntimePgConfig,
} from "./db-config.js"

const LOCAL = "postgres://mirabase:mirabase@127.0.0.1:54329/mirabase_test"
const REMOTE = "postgres://mirabase:secret@db.example.com:5432/mirabase"

describe("runtime connection pool config", () => {
  test("refuses to start without a connection string and names the variable to set", () => {
    expect(() => resolveRuntimePgConfig({})).toThrow(new RegExp(RUNTIME_URL_ENV))
  })

  test("defaults land on the config object and the pool size can be overridden", () => {
    const config = resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL })

    // statement_timeout goes into the startup packet; a SET after connecting would be lost in a transaction-mode pool
    // when the connection is returned.
    expect(config.poolSize).toBe(DEFAULT_POOL_SIZE)
    expect(config.options).toContain("-c statement_timeout=60000")

    const tuned = resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_POOL_SIZE: "25" })
    expect(tuned.poolSize).toBe(25)
  })

  test("idle_in_transaction_session_timeout goes into the startup packet of runtime and migration connections; 0 sends nothing", () => {
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL }).options).toContain("-c idle_in_transaction_session_timeout=300000")
    expect(resolveMigrationPgConfig({ [MIGRATION_URL_ENV]: LOCAL }).options).toContain("-c idle_in_transaction_session_timeout=300000")
    const off = { [RUNTIME_URL_ENV]: LOCAL, [MIGRATION_URL_ENV]: LOCAL, MIRABASE_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "0" }
    expect(resolveRuntimePgConfig(off).options).not.toContain("idle_in_transaction")
    expect(resolveMigrationPgConfig(off).options).not.toContain("idle_in_transaction")
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: "-1" }))
      .toThrow(/MIRABASE_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS/u)
  })

  test("the pool config carries the statement timeout and the client watchdog grace; 0 turns the watchdog off", () => {
    const config = resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_STATEMENT_TIMEOUT_MS: "45000" })
    expect(config.statementTimeoutMs).toBe(45_000)
    expect(config.clientTimeoutGraceMs).toBe(30_000)
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_CLIENT_TIMEOUT_GRACE_MS: "0" }).clientTimeoutGraceMs).toBe(0)
  })

  test("MIRABASE_DB_JIT sets jit in the startup packet; unset sends nothing, and another value stops startup", () => {
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL }).options).not.toContain("jit")
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_JIT: "off" }).options).toContain("-c jit=off")
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_JIT: "on" }).options).toContain("-c jit=on")
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_JIT: "false" })).toThrow(/MIRABASE_DB_JIT=false is invalid/u)
  })

  test("an invalid number fails immediately instead of falling back to the default", () => {
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_POOL_SIZE: "0" })).toThrow(
      /MIRABASE_DB_POOL_SIZE/,
    )
    expect(() =>
      resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_STATEMENT_TIMEOUT_MS: "abc" }),
    ).toThrow(/MIRABASE_DB_STATEMENT_TIMEOUT_MS/)
  })

  test("MIRABASE_DB_SCHEMA goes into search_path, and the GUC is not sent when unset", () => {
    const scoped = resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_SCHEMA: "app, extensions" })

    expect(scoped.options).toContain("-c search_path=app,extensions")

    const bare = resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL })
    expect(bare.options).not.toContain("search_path")
  })

  test("a schema name that is not a valid identifier is rejected", () => {
    // Given/When/Then
    expect(() =>
      resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_SCHEMA: "app;DROP SCHEMA x" }),
    ).toThrow(/is not a valid unquoted identifier/)
  })
})

describe("SSL must be an explicit decision", () => {
  test("a remote database without sslmode fails at startup", () => {
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: REMOTE })).toThrow(/sslmode/)
  })

  test("any explicit sslmode is accepted, including disable", () => {
    // Given/When/Then
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: `${REMOTE}?sslmode=verify-full` })).not.toThrow()
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: `${REMOTE}?sslmode=disable` })).not.toThrow()
  })

  test("loopback addresses are exempt", () => {
    // Given/When/Then
    expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL })).not.toThrow()
  })
})

describe("migration connection config", () => {
  test("does not fall back to the runtime URL, even for the same database", () => {
    const env = { [RUNTIME_URL_ENV]: LOCAL }

    // A fallback works on a single self-hosted server, but in the cloud it would send migrations through a transaction
    // pool, where the session lock fails and leaks, and only intermittently.
    expect(() => resolveMigrationPgConfig(env)).toThrow(new RegExp(MIGRATION_URL_ENV))
  })

  test("the migration connection sets no statement_timeout so that index builds can run for minutes", () => {
    // Given/When
    const config = resolveMigrationPgConfig({ [MIGRATION_URL_ENV]: LOCAL })

    // A statement cut midway would never complete, restarting each time. The safeguard is lock_timeout, set by
    // `withMigrationLock` after the advisory lock is held.
    expect(config.options).not.toContain("statement_timeout")
    expect(config.applicationName).toBe("mirabase-migrate")
  })
})

describe("direct connection for lexeme side table maintenance", () => {
  test("uses only the direct or session-mode address; when unset there is none, with no fallback to the runtime pool", () => {
    // In the cloud the runtime URL is a transaction pool: locking and unlocking a session-level advisory lock would
    // land on two server connections and leak the lock in the pool.
    expect(resolveLexemeMaintenancePgConfig({ [RUNTIME_URL_ENV]: LOCAL, [MIGRATION_URL_ENV]: LOCAL })).toBeUndefined()
    const config = resolveLexemeMaintenancePgConfig({ [RUNTIME_URL_ENV]: REMOTE, [JOB_NOTIFY_URL_ENV]: LOCAL, MIRABASE_DB_SCHEMA: "app,extensions" })
    expect(config?.url).toBe(LOCAL)
    expect(config?.applicationName).toBe("mirabase-lexeme-maintenance")
    // The vacuum and the lock key depend on the current schema, so search_path is needed. The runtime statement_timeout
    // is not applied because a vacuum runs for minutes.
    expect(config?.options).toContain("search_path=app,extensions")
    expect(config?.options).not.toContain("statement_timeout")
  })
})

describe("loggable part of the connection string", () => {
  test("keeps only host and database name and never the password", () => {
    // Given/When
    const described = describePgTarget(REMOTE)

    // Then
    expect(described).toBe("db.example.com:5432/mirabase")
    expect(described).not.toContain("secret")
  })
})

describe("named statements cannot be used on a transaction-mode pool", () => {
  const withPort = (port: string): string => `postgres://mirabase:secret@db.example.com:${port}/mirabase?sslmode=require`

  test("enabling MIRABASE_DB_PREPARED on port 6432 or 6543 refuses to start and explains how to confirm a direct connection", () => {
    for (const port of ["6432", "6543"]) {
      expect(() => resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: withPort(port), MIRABASE_DB_PREPARED: "on" }))
        .toThrow(/MIRABASE_DB_PREPARED_DIRECT=on/u)
    }
    expect(() => resolveRuntimePgConfig({
      [RUNTIME_URL_ENV]: "postgres://mirabase:secret@db.example.com/mirabase?sslmode=require&port=6543", MIRABASE_DB_PREPARED: "on",
    })).toThrow(/MIRABASE_DB_PREPARED_DIRECT/u)
  })

  test("named statements turn on for direct ports and for pool ports after confirmation; ports are ignored when the switch is off", () => {
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: withPort("5432"), MIRABASE_DB_PREPARED: "on" }).prepared).toBe(true)
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: LOCAL, MIRABASE_DB_PREPARED: "on" }).prepared).toBe(true)
    expect(resolveRuntimePgConfig({
      [RUNTIME_URL_ENV]: withPort("6543"), MIRABASE_DB_PREPARED: "on", MIRABASE_DB_PREPARED_DIRECT: "on",
    }).prepared).toBe(true)
    expect(resolveRuntimePgConfig({ [RUNTIME_URL_ENV]: withPort("6543") }).prepared).toBeUndefined()
    expect(() => resolveRuntimePgConfig({
      [RUNTIME_URL_ENV]: withPort("5432"), MIRABASE_DB_PREPARED: "on", MIRABASE_DB_PREPARED_DIRECT: "yes",
    })).toThrow(/MIRABASE_DB_PREPARED_DIRECT/u)
  })
})
