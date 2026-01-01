/**
 * Opens test databases: one isolated schema per `openDb`.
 *
 * Wrapping a connection into a `Db` is left to the production driver (`createClientDb` in `db-pg.ts`), so tests run on
 * the same query and transaction code. This module adds only the schema lifecycle and the mapping from `handle` to a
 * stable schema name.
 *
 * Isolation is per `openDb`, not per test file. `close` runs `DROP SCHEMA CASCADE` immediately: otherwise the catalog
 * grows, and the migration verifier, which queries the catalog, slows down later suites.
 */

import { createHash } from "node:crypto"
import { resolve } from "node:path"

import type { Client } from "pg"

import type { Db } from "@mirabase/database"
import { createClientDb } from "../db/db-pg.js"
import { bindDbToScope } from "@mirabase/database"

import { runMigrations } from "../migrations/runner.js"
import { EXTENSION_SCHEMA, SUITE_SCHEMA_PREFIX, connectTestPg, quoteIdent } from "./pg-test-config.js"

let schemaCounter = 0

type SchemaLifetime = "ephemeral" | "persistent"

/**
 * Binds the `Db` handed to tests to the cross-tenant scope.
 *
 * Suites issue SQL directly in fixtures and assertions, which production never does, and `runInTenantScope` takes a
 * callback that does not fit `beforeEach` and `test`.
 *
 * This does not turn RLS off in tests. `createEngine` binds `engine.tenant` on top, and the inner binding wins, so all
 * code that goes through the engine is still confined to its tenant. Only the tests' own direct SQL is unrestricted.
 *
 * The production default of deny is therefore not covered by ordinary suites. `tenant-rls-enforcement.test.ts` covers
 * it with a case that bypasses this wrapper and uses `createClientDb` directly.
 */
function createDb(client: Client, schema: string, lifetime: SchemaLifetime): Db {
  return bindDbToScope(createRawDb(client, schema, lifetime), {
    kind: "all",
    reason: "test-scaffolding",
  })
}

function createRawDb(client: Client, schema: string, lifetime: SchemaLifetime): Db {
  return createClientDb(client, async () => {
    // A database opened with a handle keeps its data across reopen, so `close` must not drop it.
    if (lifetime === "ephemeral") {
      await client.query(`DROP SCHEMA ${quoteIdent(schema)} CASCADE`)
    }
    await client.end()
  })
}

/**
 * Maps `handle` to a stable schema name that `close` does not drop, so reopening with the same handle sees the earlier
 * data. Migration adoption tests and multi-connection race tests depend on this.
 */
function schemaNameFor(handle: string | undefined): { readonly schema: string; readonly lifetime: SchemaLifetime } {
  if (handle === undefined) {
    schemaCounter += 1
    return { schema: `${SUITE_SCHEMA_PREFIX}${process.pid}_${schemaCounter}`, lifetime: "ephemeral" }
  }
  const digest = createHash("sha256").update(resolve(handle), "utf8").digest("hex").slice(0, 24)
  return { schema: `${SUITE_SCHEMA_PREFIX}d${digest}`, lifetime: "persistent" }
}

async function openSchemaClient(handle: string | undefined): Promise<{
  readonly client: Client
  readonly schema: string
  readonly lifetime: SchemaLifetime
}> {
  const { schema, lifetime } = schemaNameFor(handle)
  const client = await connectTestPg()
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)}`)
    // The extension schema must be on the `search_path`, or the vector type and HNSW operator classes are not found.
    // `public` is deliberately excluded so suites cannot see each other's tables.
    await client.query(`SET search_path TO ${quoteIdent(schema)}, ${quoteIdent(EXTENSION_SCHEMA)}`)
  } catch (error) {
    await client.end()
    throw error
  }
  return { client, schema, lifetime }
}

/** Creates an empty schema without running migrations, for building an old database. */
export async function openRawTestDb(handle?: string): Promise<Db> {
  const { client, schema, lifetime } = await openSchemaClient(handle)
  return createDb(client, schema, lifetime)
}

/**
 * Stands in for `openDb` in tests: creates a schema and runs migrations, leaving nothing behind on failure.
 *
 * The schema is installed by the migration runner with the edition installed in this process, exactly as the migration
 * command installs an empty database.
 */
export async function openTestDb(handle?: string): Promise<Db> {
  const db = await openRawTestDb(handle)
  try {
    await runMigrations(db)
    return db
  } catch (error) {
    await db.close()
    throw error
  }
}

/**
 * Opens a test connection that is not bound to a tenant scope. Only for fixtures that manage transactions manually with
 * `exec("BEGIN")` and `exec("COMMIT")`, such as the lock-holding connection in race tests.
 *
 * On a scoped connection the driver wraps each top-level statement in an implicit transaction to send `SET LOCAL` (see
 * `db-pg.ts`); its `COMMIT` would also commit the fixture's open transaction and release the locks early. The fixture
 * issues `SET LOCAL mirabase.tenant = '*'` inside its own `BEGIN`.
 *
 * This is not a way around RLS: without a scope the connection sees no rows.
 */
export async function openUnscopedTestDb(handle?: string): Promise<Db> {
  const { client, schema, lifetime } = await openSchemaClient(handle)
  const db = createRawDb(client, schema, lifetime)
  try {
    await runMigrations(db)
    return db
  } catch (error) {
    await db.close()
    throw error
  }
}
