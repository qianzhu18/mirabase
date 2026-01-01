/**
 * vitest globalSetup: recreates the test database before a run and installs the extensions.
 *
 * The database is recreated rather than cleaned schema by schema because a full run creates and drops hundreds of suite
 * schemas and fills the catalog with dead tuples. Migration verification queries the catalog, so each run would be
 * slower than the last. `DROP SCHEMA` does not shrink catalog files and autovacuum does not keep up; `DROP DATABASE`
 * does, and it is cheap on tmpfs.
 *
 * Extensions are per database, so they are installed here after the rebuild. A suite must never be the first to run
 * `CREATE EXTENSION`: the objects would land in that suite's schema and vanish with it.
 */

import { Client } from "pg"

import { assertSupportedNode } from "./node-version-guard.js"

import {
  CREATE_TEST_APP_ROLE_SQL,
  EXTENSION_SCHEMA,
  TEST_APP_ROLE,
  TEST_PG_URL,
  connectTestPgAdmin,
  quoteIdent,
} from "./pg-test-config.js"

function maintenanceUrl(): { readonly url: string; readonly database: string } {
  const parsed = new URL(TEST_PG_URL)
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""))
  if (database === "" || database === "postgres") {
    throw new Error(
      `the test database cannot be postgres itself (now ${TEST_PG_URL}): every run starts by dropping it, `
        + "so pointing it at the maintenance database would delete other people's data.",
    )
  }
  parsed.pathname = "/postgres"
  return { url: parsed.toString(), database }
}

/**
 * Fails immediately when the database is unreachable, with no fallback to an embedded database. A silent fallback would
 * pass without verifying the target platform.
 */
async function connectMaintenance(url: string): Promise<Client> {
  const client = new Client({ connectionString: url })
  try {
    await client.connect()
    return client
  } catch (error) {
    throw new Error(
      `cannot reach the test Postgres (${TEST_PG_URL}); start it first:\n`
        + "  docker compose -f docker-compose.test.yml -p mirabase-test up -d\n"
        + "Set MIRABASE_TEST_PG_URL for another address. There is no fallback to PGlite: a pass against it would prove nothing.",
      { cause: error },
    )
  }
}

export async function setup(): Promise<void> {
  assertSupportedNode()
  const { url, database } = maintenanceUrl()
  const maintenance = await connectMaintenance(url)
  try {
    // No `WITH (FORCE)`: an open session most likely belongs to another test run, and killing it would break that run
    // without a trace. One test database serves one run at a time.
    await maintenance.query(`DROP DATABASE IF EXISTS ${quoteIdent(database)}`)
    await maintenance.query(`CREATE DATABASE ${quoteIdent(database)}`)
    // A suite schema is installed in one transaction and dropped with its suite, several per second per worker; every
    // one leaves about 15 MB of dead catalog rows. At the default pacing autovacuum falls behind that and the data
    // directory (tmpfs) fills within minutes. Unthrottled and woken every second, it keeps the catalog at a stable size;
    // the smaller write-ahead log cap returns another 750 MB of the same tmpfs.
    // These are settings of the disposable test server, written to its `postgresql.auto.conf`.
    await maintenance.query("ALTER SYSTEM SET autovacuum_vacuum_cost_delay = 0")
    await maintenance.query("ALTER SYSTEM SET autovacuum_naptime = '1s'")
    await maintenance.query("ALTER SYSTEM SET max_wal_size = '256MB'")
    await maintenance.query("SELECT pg_reload_conf()")
  } catch (error) {
    throw new Error(
      `recreating the test database ${database} failed. The usual cause is a session still connected to it: `
        + "is another vitest run in progress? One test database serves one run at a time.",
      { cause: error },
    )
  } finally {
    await maintenance.end()
  }

  const client = await connectTestPgAdmin()
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(EXTENSION_SCHEMA)}`)
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector SCHEMA ${quoteIdent(EXTENSION_SCHEMA)}`)
    // `pg_trgm` likewise (the trigram GIN index of migration 0062 needs its operator class): installed here so it does
    // not land in a suite schema.
    await client.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA ${quoteIdent(EXTENSION_SCHEMA)}`)
    // Suites run as a `NOSUPERUSER NOBYPASSRLS` role (see `pg-test-config.ts`). It needs only two privileges: creating
    // its suite schemas in this database and using the schema that holds the vector type.
    await client.query(CREATE_TEST_APP_ROLE_SQL)
    await client.query(`GRANT USAGE ON SCHEMA ${quoteIdent(EXTENSION_SCHEMA)} TO ${quoteIdent(TEST_APP_ROLE)}`)
    await client.query(`GRANT CREATE ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(TEST_APP_ROLE)}`)
  } finally {
    await client.end()
  }
}

// No teardown on purpose: the next run's `DROP DATABASE` removes leftovers, and stopping the container discards the
// tmpfs data directory.
