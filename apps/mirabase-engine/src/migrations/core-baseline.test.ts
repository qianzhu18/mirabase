/**
 * The core track on real databases: installing an empty schema from the baseline, running again, appending a
 * migration, and every way the runner refuses a ledger or a schema that is not this build's.
 */
import { afterEach, expect, test } from "vitest"

import type { Db } from "../db/db-contract.js"
import { openRawTestDb } from "../testing/pg-test-db.js"
import { CORE_BASELINE_CHECKSUM, CORE_BASELINE_MIGRATION, CORE_BASELINE_SQL, CORE_BASELINE_TABLES } from "./core-baseline.js"
import { CUE_JOB_STAGE_CHECKSUM } from "./core-cue-job-stage.js"
import { MEMORY_CUE_EMBEDDINGS_CHECKSUM } from "./core-memory-cue-embeddings.js"
import type { SchemaEdition } from "./edition.js"
import { CREATE_LEDGER_SQL, ledgerExists } from "./ledger.js"
import { CORE_MIGRATIONS, OPEN_EDITION, OPEN_SCHEMA_BUILD } from "./open-registry.js"
import { assertSchemaIsCurrent, migrationChecksum, migrationPlan, runMigrations } from "./runner.js"
import {
  CORE_TRACK,
  MigrationChecksumMismatchError,
  MigrationDatabaseUnrecognizedError,
  MigrationForeignLedgerError,
  MigrationFutureVersionError,
  MigrationLedgerMismatchError,
  MigrationRegistryError,
  MigrationRollingRefusedError,
  MigrationsPendingError,
  type Migration,
} from "./types.js"

const opened: Db[] = []

async function emptyDb(): Promise<Db> {
  const db = await openRawTestDb()
  opened.push(db)
  return db
}

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close()
})

function migration(version: number, name: string, sql: string, extra: Partial<Migration> = {}): Migration {
  return { version, name, sql, checksum: migrationChecksum(sql), ...extra }
}

function edition(core: readonly Migration[], other?: { readonly track: string; readonly migrations: readonly Migration[] }): SchemaEdition {
  return {
    build: OPEN_SCHEMA_BUILD,
    tracks: [{ track: CORE_TRACK, migrations: core }, ...(other === undefined ? [] : [other])],
  }
}

async function ledger(db: Db): Promise<readonly unknown[]> {
  return (await db.query(
    "SELECT track, version, name, checksum, application, backward_compatible FROM mirabase_migrations ORDER BY track, version",
  )).rows
}

async function tables(db: Db): Promise<readonly string[]> {
  return (await db.query<{ readonly name: string }>(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`,
  )).rows.map((row) => row.name)
}

const failure = (run: () => Promise<unknown>): Promise<unknown> => run().then(() => undefined, (error: unknown) => error)

/** The core track at the split: what the runner tests below append their made-up migrations to. */
const BASELINE: readonly Migration[] = [CORE_BASELINE_MIGRATION]

test("the core track and its released checksums are pinned", () => {
  expect(CORE_MIGRATIONS.map((item) => [item.version, item.name, item.checksum, item.backwardCompatible === true])).toEqual([
    [1, "baseline", "2818c3aa597b9a10bce52a58f4b5f8d95180b4df0fdbce1b85455db633f0b109", false],
    [2, "memory-cue-embeddings", "c5ddeb688cd77a103bcd84cde305e8c393dc57d121aadd8f3f1cad57ffd672b6", true],
    [3, "cue-job-stage", "b2908e23ab5ef744e5b50f3daeb38d05d340f7c1455388dfd185ec37a8a34b99", false],
  ])
  expect(migrationChecksum(CORE_BASELINE_SQL)).toBe(CORE_BASELINE_CHECKSUM)
  expect(OPEN_EDITION.tracks.map((track) => track.track)).toEqual([CORE_TRACK])
  // The secret of the lexical index is generated in the database, never written in the SQL.
  expect(CORE_BASELINE_SQL).not.toMatch(/INSERT INTO chunk_lexeme_secret[^;]*'\\x/u)
})

test("an empty schema is installed from the baseline and the core migrations after it, and running again does nothing", async () => {
  const db = await emptyDb()
  expect(await runMigrations(db, OPEN_EDITION)).toEqual({ latestVersion: 3, applied: 3, adopted: 0, skipped: 0 })
  expect(await ledger(db)).toEqual([
    { track: "core", version: 1, name: "baseline", checksum: CORE_BASELINE_CHECKSUM, application: "applied", backward_compatible: false },
    {
      track: "core", version: 2, name: "memory-cue-embeddings", checksum: MEMORY_CUE_EMBEDDINGS_CHECKSUM, application: "applied",
      backward_compatible: true,
    },
    { track: "core", version: 3, name: "cue-job-stage", checksum: CUE_JOB_STAGE_CHECKSUM, application: "applied", backward_compatible: false },
  ])

  const present = await tables(db)
  expect(CORE_BASELINE_TABLES.length).toBeGreaterThan(100)
  expect(CORE_BASELINE_TABLES.filter((table) => !present.includes(table))).toEqual([])
  // Nothing from before the baseline: no ledger of the old numbered sequence, no routine that runs as its owner.
  expect(present).not.toContain("mirabase_schema_migrations")
  const definers = await db.query(
    "SELECT proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace AND prosecdef",
  )
  expect(definers.rows).toEqual([])

  // The rows a schema dump does not carry.
  expect((await db.query("SELECT fair_class, fair_rank::int AS fair_rank FROM job_fair_frontier ORDER BY fair_class")).rows)
    .toEqual([{ fair_class: 0, fair_rank: 0 }, { fair_class: 1, fair_rank: 0 }, { fair_class: 2, fair_rank: 0 }])
  expect((await db.query("SELECT count(*)::int AS secrets, min(octet_length(secret))::int AS bytes FROM chunk_lexeme_secret")).rows)
    .toEqual([{ secrets: 1, bytes: 32 }])
  expect((await db.query<{ readonly key: string }>("SELECT key FROM meta ORDER BY key")).rows.map((row) => row.key)).toEqual([
    "chunk_lexemes:distrusted", "chunk_lexemes:secret_fingerprint", "migration:folders:85:reserved",
  ])

  await assertSchemaIsCurrent(db, OPEN_EDITION)
  const before = await tables(db)
  expect(await runMigrations(db, OPEN_EDITION)).toEqual({ latestVersion: 3, applied: 0, adopted: 0, skipped: 3 })
  expect(await runMigrations(db, OPEN_EDITION, "rolling")).toEqual({ latestVersion: 3, applied: 0, adopted: 0, skipped: 3 })
  expect(await runMigrations(db, OPEN_EDITION, "rolling-plan")).toEqual({ latestVersion: 3, applied: 0, adopted: 0, skipped: 3, planned: [] })
  expect(await tables(db)).toEqual(before)
}, 120_000)

test("every table has row-level security enabled and forced, except a pinned list", async () => {
  const db = await emptyDb()
  await runMigrations(db, OPEN_EDITION)
  // A table added by a later migration either has a tenant policy or is added here with the reason it needs none.
  const unprotected = (await db.query<{ readonly name: string }>(
    `SELECT c.relname AS name FROM pg_class c
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
      ORDER BY c.relname`,
  )).rows.map((row) => row.name)
  expect(unprotected).toMatchInlineSnapshot(`
    [
      "backfill_checkpoints",
      "chunk_lexeme_secret",
      "cost_alert_deliveries",
      "cost_alert_notifications",
      "cutover_ledger",
      "developer_rate_buckets",
      "developer_slot_leases",
      "infra_cost_daily",
      "job_fair_frontier",
      "job_worker_processes",
      "meta",
      "mirabase_migrations",
      "operator_notifications",
    ]
  `)
}, 120_000)

test("every installed database generates its own lexical secret", async () => {
  const first = await emptyDb()
  const second = await emptyDb()
  await runMigrations(first, OPEN_EDITION)
  await runMigrations(second, OPEN_EDITION)
  const fingerprint = async (db: Db): Promise<unknown> =>
    (await db.query("SELECT value FROM meta WHERE key = 'chunk_lexemes:secret_fingerprint'")).rows[0]
  expect(await fingerprint(first)).not.toEqual(await fingerprint(second))
}, 120_000)

test("a database without a ledger is pending for the engine, and an empty one is never installed by a rolling upgrade", async () => {
  const db = await emptyDb()
  expect(await failure(() => assertSchemaIsCurrent(db, OPEN_EDITION))).toBeInstanceOf(MigrationsPendingError)
  for (const mode of ["rolling", "rolling-plan"] as const) {
    expect(await failure(() => runMigrations(db, OPEN_EDITION, mode))).toBeInstanceOf(MigrationRollingRefusedError)
  }
  expect(await tables(db)).toEqual([])
})

test("a new database gets its ledger and the first migration of every track in one transaction", async () => {
  // The downstream baseline fails: nothing of the installation stays, not the ledger and not the core baseline. A
  // committed ledger with only the core row would be a database the upstream build accepts as its own.
  const broken = migration(1, "ext-one", "CREATE TABLE ext_one (id INTEGER PRIMARY KEY); SELECT 1 / 0", { afterCore: 1 })
  const db = await emptyDb()
  const error = await failure(() => runMigrations(db, edition(CORE_MIGRATIONS, { track: "ext", migrations: [broken] })))
  expect(error).toMatchObject({ name: "MigrationExecutionError", version: 1, migrationName: "ext-ext-one" })
  expect(await ledgerExists(db)).toBe(false)
  expect(await tables(db)).toEqual([])

  expect(await runMigrations(db, OPEN_EDITION)).toEqual({ latestVersion: 3, applied: 3, adopted: 0, skipped: 0 })
}, 120_000)

test("a ledger without rows is refused: no run leaves one, and its schema cannot be told from another build's", async () => {
  const db = await emptyDb()
  await db.exec(CREATE_LEDGER_SQL)
  for (const mode of ["standard", "rolling", "rolling-plan"] as const) {
    expect(await failure(() => runMigrations(db, OPEN_EDITION, mode))).toBeInstanceOf(MigrationDatabaseUnrecognizedError)
  }
  expect(await tables(db)).toEqual(["mirabase_migrations"])
})

test("a schema that has tables and no ledger is refused and left as it was", async () => {
  const db = await emptyDb()
  await db.exec("CREATE TABLE somebody_elses (id INTEGER PRIMARY KEY)")
  for (const mode of ["standard", "rolling", "rolling-plan"] as const) {
    const error = await failure(() => runMigrations(db, OPEN_EDITION, mode))
    expect(error).toBeInstanceOf(MigrationDatabaseUnrecognizedError)
    expect((error as MigrationDatabaseUnrecognizedError).code).toBe("MIGRATION_DATABASE_UNRECOGNIZED")
  }
  expect(await tables(db)).toEqual(["somebody_elses"])
})

test("a ledger whose checksum or name is not the released one is refused on open and on migrate", async () => {
  const db = await emptyDb()
  await runMigrations(db, OPEN_EDITION)

  await db.query("UPDATE mirabase_migrations SET checksum = 'tampered' WHERE track = 'core' AND version = 1")
  expect(await failure(() => assertSchemaIsCurrent(db, OPEN_EDITION))).toBeInstanceOf(MigrationChecksumMismatchError)
  for (const mode of ["standard", "rolling", "rolling-plan"] as const) {
    expect(await failure(() => runMigrations(db, OPEN_EDITION, mode))).toBeInstanceOf(MigrationChecksumMismatchError)
  }

  await db.query("UPDATE mirabase_migrations SET checksum = $1, name = 'renamed' WHERE track = 'core' AND version = 1", [CORE_BASELINE_CHECKSUM])
  expect(await failure(() => assertSchemaIsCurrent(db, OPEN_EDITION))).toBeInstanceOf(MigrationLedgerMismatchError)
  expect(await failure(() => runMigrations(db, OPEN_EDITION))).toBeInstanceOf(MigrationLedgerMismatchError)
}, 120_000)

test("a ledger with rows of a track this build does not have is refused", async () => {
  const db = await emptyDb()
  await runMigrations(db, OPEN_EDITION)
  await db.query(
    `INSERT INTO mirabase_migrations (track, version, name, checksum, application, backward_compatible)
     VALUES ('downstream', 1, 'theirs', 'x', 'applied', TRUE)`,
  )
  for (const run of [() => assertSchemaIsCurrent(db, OPEN_EDITION), () => runMigrations(db, OPEN_EDITION), () => runMigrations(db, OPEN_EDITION, "rolling-plan")]) {
    const error = await failure(run)
    expect(error).toBeInstanceOf(MigrationForeignLedgerError)
    expect((error as MigrationForeignLedgerError).reason).toBe("unknown_track")
    expect((error as MigrationForeignLedgerError).code).toBe("MIGRATION_LEDGER_MISMATCH")
  }
}, 120_000)

test("the next core migration takes number 2; an engine one migration behind serves only if it is declared compatible", async () => {
  const second = migration(2, "second", "CREATE TABLE second_core (id INTEGER PRIMARY KEY)", { backwardCompatible: true })
  const third = migration(3, "third", "ALTER TABLE second_core ADD COLUMN note TEXT NOT NULL DEFAULT ''")
  const db = await emptyDb()
  const base = edition(BASELINE)
  await runMigrations(db, base)

  const withSecond = edition([...BASELINE, second])
  expect(await failure(() => assertSchemaIsCurrent(db, withSecond))).toBeInstanceOf(MigrationsPendingError)
  expect(await runMigrations(db, withSecond, "rolling-plan"))
    .toMatchObject({ applied: 0, planned: [{ track: "core", version: 2, name: "second" }] })
  expect(await runMigrations(db, withSecond, "rolling")).toEqual({ latestVersion: 2, applied: 1, adopted: 0, skipped: 1 })
  await assertSchemaIsCurrent(db, withSecond)

  // The engine before `second`: the database is one compatible migration ahead.
  await assertSchemaIsCurrent(db, base)
  expect(await runMigrations(db, base)).toEqual({ latestVersion: 1, applied: 0, adopted: 0, skipped: 1, ahead: 1 })

  const withThird = edition([...BASELINE, second, third])
  expect(await failure(() => runMigrations(db, withThird, "rolling"))).toBeInstanceOf(MigrationRollingRefusedError)
  expect((await runMigrations(db, withThird)).applied).toBe(1)
  expect(await failure(() => assertSchemaIsCurrent(db, base))).toBeInstanceOf(MigrationFutureVersionError)
  expect(await failure(() => assertSchemaIsCurrent(db, withSecond))).toBeInstanceOf(MigrationFutureVersionError)
}, 120_000)

test("a downstream track runs each migration right after the core migration it names", async () => {
  const coreTwo = migration(2, "core-two", "CREATE TABLE core_two (id INTEGER PRIMARY KEY)")
  const extOne = migration(1, "ext-one", "CREATE TABLE ext_one (id INTEGER PRIMARY KEY)", { afterCore: 1 })
  // Reads core 2's table: it can only run after it.
  const extTwo = migration(2, "ext-two", "CREATE TABLE ext_two AS SELECT id FROM core_two", { afterCore: 2 })
  const downstream = edition([...BASELINE, coreTwo], { track: "ext", migrations: [extOne, extTwo] })

  expect(migrationPlan(downstream).map((item) => `${item.track}/${item.migration.version}`))
    .toEqual(["core/1", "ext/1", "core/2", "ext/2"])

  const db = await emptyDb()
  expect(await runMigrations(db, downstream)).toEqual({ latestVersion: 2, applied: 4, adopted: 0, skipped: 0 })
  expect((await ledger(db)).map((row) => `${(row as { track: string }).track}/${(row as { version: number }).version}`))
    .toEqual(["core/1", "core/2", "ext/1", "ext/2"])
  await assertSchemaIsCurrent(db, downstream)
  expect(await runMigrations(db, downstream)).toEqual({ latestVersion: 2, applied: 0, adopted: 0, skipped: 4 })

  // The upstream build does not open the downstream database.
  expect(await failure(() => assertSchemaIsCurrent(db, edition([...BASELINE, coreTwo])))).toBeInstanceOf(MigrationForeignLedgerError)
}, 120_000)

test("a downstream build does not take over a database the upstream build has already moved past its migrations", async () => {
  const coreTwo = migration(2, "core-two", "CREATE TABLE core_two (id INTEGER PRIMARY KEY)")
  const extOne = migration(1, "ext-one", "CREATE TABLE ext_one (id INTEGER PRIMARY KEY)", { afterCore: 1 })
  const db = await emptyDb()
  await runMigrations(db, edition([...BASELINE, coreTwo]))

  const downstream = edition([...BASELINE, coreTwo], { track: "ext", migrations: [extOne] })
  for (const mode of ["standard", "rolling-plan"] as const) {
    const error = await failure(() => runMigrations(db, downstream, mode))
    expect(error).toBeInstanceOf(MigrationForeignLedgerError)
    expect((error as MigrationForeignLedgerError).reason).toBe("anchor_passed")
  }
  expect(await tables(db)).not.toContain("ext_one")
}, 120_000)

test("a track list that cannot be ordered is rejected before any database is touched", () => {
  const coreTwo = migration(2, "core-two", "SELECT 1")
  const at = (version: number, afterCore: number | undefined): Migration =>
    migration(version, `ext-${version}`, "SELECT 1", afterCore === undefined ? {} : { afterCore })
  const plan = (migrations: readonly Migration[], core: readonly Migration[] = [...BASELINE, coreTwo]): (() => unknown) =>
    () => migrationPlan(edition(core, { track: "ext", migrations }))

  expect(plan([at(1, 2), at(2, 1)])).toThrow(MigrationRegistryError)
  expect(plan([at(1, 3)])).toThrow(MigrationRegistryError)
  expect(plan([at(1, undefined)])).toThrow(MigrationRegistryError)
  expect(plan([at(2, 1)])).toThrow(MigrationRegistryError)
  expect(() => migrationPlan(edition([{ ...coreTwo, afterCore: 1 }]))).toThrow(MigrationRegistryError)
  expect(() => migrationPlan({ build: OPEN_SCHEMA_BUILD, tracks: [{ track: "ext", migrations: [] }] })).toThrow(MigrationRegistryError)
  expect(() => migrationPlan(edition([{ ...CORE_MIGRATIONS[0] as Migration, checksum: "not-the-sql" }]))).toThrow(MigrationChecksumMismatchError)
})
