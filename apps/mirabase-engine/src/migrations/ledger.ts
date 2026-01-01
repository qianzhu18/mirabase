/**
 * The migration ledger: one row per executed migration, keyed by track and version.
 *
 * Every track numbers its migrations from 1 (`types.ts`, `README.md`). `core` is the open-source repository's; a
 * downstream build adds tracks of its own and never needs a number from the core track. A build refuses a ledger that
 * has rows of a track it does not know, so a database belongs to the build that migrated it.
 *
 * The compatibility flag is the author's declaration at execution time (`backward-compatibility.ts`): an older engine
 * does not know a newer migration and reads only this flag.
 */
import type { Queryable, Transaction } from "../db/db-contract.js"

import { LEDGER_COMPATIBILITY_COLUMN } from "./backward-compatibility.js"
import type { Migration, MigrationApplication } from "./types.js"

export const MIGRATION_LEDGER_TABLE = "mirabase_migrations"

export const CREATE_LEDGER_SQL = `
CREATE TABLE ${MIGRATION_LEDGER_TABLE} (
  track TEXT NOT NULL CHECK (track ~ '^[a-z][a-z0-9_]*$'),
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  application TEXT NOT NULL CHECK (application IN ('applied', 'adopted')),
  ${LEDGER_COMPATIBILITY_COLUMN} BOOLEAN NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (track, version)
);
`

export type LedgerRow = {
  readonly track: string
  readonly version: number
  readonly name: string
  readonly checksum: string
  readonly application: MigrationApplication
  readonly backwardCompatible: boolean
}

/** `to_regclass` resolves through `search_path`, so it sees only the current schema. */
export async function ledgerExists(db: Queryable): Promise<boolean> {
  const result = await db.query<{ readonly present: boolean }>(
    "SELECT to_regclass($1::text) IS NOT NULL AS present",
    [MIGRATION_LEDGER_TABLE],
  )
  return result.rows[0]?.present === true
}

export async function loadLedger(db: Queryable): Promise<readonly LedgerRow[]> {
  const result = await db.query<LedgerRow>(
    `SELECT m.track, m.version, m.name, m.checksum, m.application,
            m.${LEDGER_COMPATIBILITY_COLUMN} AS "backwardCompatible"
       FROM ${MIGRATION_LEDGER_TABLE} AS m
      ORDER BY m.track, m.version`,
  )
  return result.rows
}

/**
 * Written in the same transaction as the migration it records, with the compatibility declaration in the same
 * statement, so an older engine never reads a migration without its marker.
 */
export async function recordMigration(
  tx: Transaction,
  track: string,
  migration: Migration,
  application: MigrationApplication,
): Promise<void> {
  await tx.query(
    `INSERT INTO ${MIGRATION_LEDGER_TABLE} (track, version, name, checksum, application, ${LEDGER_COMPATIBILITY_COLUMN})
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [track, migration.version, migration.name, migration.checksum, application, migration.backwardCompatible === true],
  )
}

/**
 * Whether the current schema has no table at all. The baseline has no `IF NOT EXISTS` and installs only here; a schema
 * with tables and no ledger is another build's or an older database and is never treated as empty.
 *
 * Read from the system catalog, not the information schema: that one lists only tables the current role owns or has a
 * privilege on, so a schema full of another role's tables would look empty there.
 */
export async function isEmptySchema(db: Queryable): Promise<boolean> {
  const result = await db.query<{ readonly present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
     ) AS present`,
  )
  return result.rows[0]?.present !== true
}
