/**
 * What a build of the engine brings to a database: its migration tracks and what they leave in the schema beyond the
 * general tables. The open-source build is `OPEN_EDITION` (`open-registry.ts`); a downstream build installs its own
 * with `installSchemaEdition` (`registry.ts`) before anything reads it.
 */
import type { Db, Transaction } from "../db/db-contract.js"

import type { AccountSql, PlanSql } from "./schema-sql.js"
import type { MigrationMode, MigrationTrack, TrackMigration } from "./types.js"

/**
 * What a build's migrations leave in the database beyond the general schema. Code that works from a list of tables or
 * routines (the runtime privilege contract in `deploy.ts`, tenant deletion, the RLS coverage test) reads the installed
 * build's value (`schemaBuild()` in `registry.ts`).
 */
export type SchemaBuild = {
  readonly edition: "open" | "hosted"
  /** SECURITY DEFINER routines the runtime role may execute: name -> identity arguments. Any other is refused. */
  readonly definerRoutines: Readonly<Record<string, string>>
  /** SHA-256 of the body of each contracted routine. */
  readonly definerRoutineBodySha256: Readonly<Record<string, string>>
  /** Tables only those routines write; the runtime role reads them. */
  readonly definerGuardedTables: readonly string[]
  /** Tenant tables of the build's own migrations (they have a `tenant` column, RLS and the write fence). */
  readonly tenantTables: readonly string[]
  /** Tables of the build's own migrations without a tenant column and without RLS. */
  readonly tenantFreeTables: readonly string[]
  /**
   * Tables besides the migration ledger that only the migration command writes and the runtime role may only read.
   * None in the open-source build.
   */
  readonly migrationOwnedTables: readonly string[]
  /** Tenant deletion: tables left alone unless the feature that writes them is on, and how their rows are removed. */
  readonly tenantPurge: {
    readonly prepaidTables: readonly string[]
    /** Removed by `prepaidTeardownSql`, not by the sweep. */
    readonly prepaidRoutineTables: readonly string[]
    /** One statement, `$1` the tenant. Absent when the build has no prepaid tokens. */
    readonly prepaidTeardownSql?: string
    readonly mcpOAuthTables: readonly string[]
  }
  /**
   * SQL about the account and plan tables, which only a downstream build creates (`schema-sql.ts`). Open code reads it
   * through `developer-api/account-state.ts` and `jobs/plan-sql.ts`.
   */
  readonly accountSql: AccountSql
  readonly planSql: PlanSql
}

/**
 * How a build takes over a schema that has tables but no ledger of this kind (`adoptExisting`). The runner records
 * `adopted` without executing them; they must be the start of the build's plan.
 */
export type LedgerAdoption = {
  readonly adopted: readonly TrackMigration[]
  /** What bringing the database to that state would still execute. Only reported, in `rolling-plan`. */
  readonly planned: readonly { readonly track: string; readonly version: number; readonly name: string }[]
  /** Runs in the transaction that creates the ledger and records the adopted rows. */
  readonly record?: (tx: Transaction) => Promise<void>
}

export type SchemaEdition = {
  readonly build: SchemaBuild
  /** `core` first. Order of the others decides ties between migrations with the same `afterCore`. */
  readonly tracks: readonly MigrationTrack[]
  /**
   * Called by the migration command, under its session lock, when the schema has tables and no ledger. It verifies
   * that the database is one this build can take over and brings it to the state `adopted` stands for; in
   * `rolling-plan` it changes nothing. A build without it refuses such a schema.
   */
  readonly adoptExisting?: (db: Db, mode: MigrationMode) => Promise<LedgerAdoption>
  /** Runs in the transaction that creates the ledger in an empty schema. */
  readonly onLedgerCreated?: (tx: Transaction) => Promise<void>
  /** Runs in the transaction that executed a migration, after its ledger row is written. Not called for adopted rows. */
  readonly afterRecord?: (tx: Transaction, recorded: TrackMigration) => Promise<void>
}
