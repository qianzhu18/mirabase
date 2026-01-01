/**
 * Shared conventions for tests against a real PostgreSQL.
 *
 * This directory is test-only: `tsconfig.json` excludes `src/testing/**` from the production build. The `pg` driver is
 * a production dependency, and tests use the same connection wrapper as production.
 */

import { Client } from "pg"

import { configurePgTypeParsers } from "../db/db-pg.js"

/**
 * Connection string of the test database. Defaults to the port in `docker-compose.test.yml`, deliberately not 5432,
 * which another service on the host may occupy.
 */
export const TEST_PG_URL =
  process.env["MIRABASE_TEST_PG_URL"]?.trim() || "postgres://mirabase:mirabase@127.0.0.1:54329/mirabase_test"

/**
 * Role the suites run as, instead of the one in the connection string.
 *
 * The `mirabase` role in `docker-compose.test.yml` is a superuser, and a superuser bypasses RLS even under
 * `FORCE ROW LEVEL SECURITY`. Tests run as it would prove nothing about the policies created by migration 0031.
 *
 * globalSetup therefore creates a `NOSUPERUSER NOBYPASSRLS` role that creates the suite schemas, owns the tables and
 * issues the queries. Production has the same requirement for the role in `MIRABASE_DATABASE_URL`, checked on open by
 * `db-rls-guard.ts`.
 */
export const TEST_APP_ROLE = "mirabase_app"
const TEST_APP_PASSWORD = "mirabase_app"

function appUrl(): string {
  const parsed = new URL(TEST_PG_URL)
  parsed.username = TEST_APP_ROLE
  parsed.password = TEST_APP_PASSWORD
  return parsed.toString()
}

export const TEST_APP_PG_URL = appUrl()

/**
 * Creates the role. Idempotent: a role is a cluster-level object that survives `DROP DATABASE`, and one cluster may
 * host several test databases.
 */
export const CREATE_TEST_APP_ROLE_SQL = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_APP_ROLE}') THEN
    CREATE ROLE ${TEST_APP_ROLE} LOGIN PASSWORD '${TEST_APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;
`

/**
 * Fixed schema for extensions. A suite must never be the first to run `CREATE EXTENSION`: the extension objects would
 * land in that suite's schema, and dropping it would remove the `vector` type and HNSW operator classes for every later
 * suite. globalSetup installs the extension here and every connection adds this schema to its `search_path`.
 *
 * `CREATE EXTENSION IF NOT EXISTS vector` in migration 0001 is therefore a no-op.
 */
export const EXTENSION_SCHEMA = "extensions"

/**
 * Prefix of suite schemas. They are not cleaned up one by one; the next run recreates the whole database (see
 * globalSetup).
 */
export const SUITE_SCHEMA_PREFIX = "mbt_"

// Type parsers are shared with production (`db-pg.ts`). Called explicitly because module load order varies by suite,
// and relying on an import side effect would eventually surface as "3" !== 3.
configurePgTypeParsers()

/**
 * Opens a bare connection to the test database, without a `search_path` or schema.
 *
 * Uses the application role subject to RLS, the same kind of role as production. Work that needs a superuser (creating
 * the database, extensions and roles) goes through `connectTestPgAdmin()`.
 */
export async function connectTestPg(): Promise<Client> {
  const client = new Client({ connectionString: TEST_APP_PG_URL })
  await client.connect()
  return client
}

/** Opens a maintenance connection. Only globalSetup uses it, to create the database, extensions and role. */
export async function connectTestPgAdmin(): Promise<Client> {
  const client = new Client({ connectionString: TEST_PG_URL })
  await client.connect()
  return client
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}
