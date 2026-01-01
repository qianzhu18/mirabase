import { createHash } from "node:crypto"

import type { Db, Transaction } from "../db/db-contract.js"
import { runAcrossAllTenants } from "../db/db-tenant-scope.js"

import { backwardCompatibilityViolations } from "./backward-compatibility.js"
import type { SchemaEdition } from "./edition.js"
import { CREATE_LEDGER_SQL, isEmptySchema, ledgerExists, loadLedger, recordMigration, type LedgerRow } from "./ledger.js"
import { schemaEdition } from "./registry.js"
import { clearMigrationSteps, runMigrationSteps } from "./steps.js"
import type { MigrationMode, MigrationTrack, TrackMigration } from "./types.js"
import {
  CORE_TRACK,
  MigrationChecksumMismatchError,
  MigrationDataConflictError,
  MigrationDatabaseUnrecognizedError,
  MigrationError,
  MigrationExecutionError,
  MigrationForeignLedgerError,
  MigrationFutureVersionError,
  MigrationLedgerMismatchError,
  MigrationRegistryError,
  MigrationRollingRefusedError,
  MigrationsPendingError,
} from "./types.js"

export { MIGRATION_LEDGER_TABLE } from "./ledger.js"
export type { MigrationMode } from "./types.js"

export type PlannedMigration = {
  readonly track: string
  readonly version: number
  readonly name: string
  /** The database already has what this migration creates; only its ledger row would be written. */
  readonly adopt?: true
}

export type MigrationRun = {
  /** Head of the core track in this code. */
  readonly latestVersion: number
  readonly applied: number
  readonly adopted: number
  readonly skipped: number
  /**
   * Number of migrations in the database that are newer than this code (all marked backward compatible, otherwise the
   * database is rejected). Absent when there are none.
   */
  readonly ahead?: number
  /** Present only in `rolling-plan`: what this rolling upgrade would execute. None of it has run. */
  readonly planned?: readonly PlannedMigration[]
}

export function migrationChecksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex")
}

function validateTrack(track: MigrationTrack): void {
  if (!/^[a-z][a-z0-9_]*$/.test(track.track)) throw new MigrationRegistryError("track names must be lowercase identifiers")
  let previousVersion = 0
  for (const migration of track.migrations) {
    if (migration.version !== previousVersion + 1) {
      throw new MigrationRegistryError(`versions of track ${track.track} must be consecutive from 1`)
    }
    // A track migration is executed or, at adoption, recorded for a whole database; it is never adopted one by one.
    if (migration.detectLegacy !== undefined) throw new MigrationRegistryError("detectLegacy is not supported in a track")
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(migration.name)) {
      throw new MigrationRegistryError("names must use lowercase kebab-case")
    }
    const actualChecksum = migrationChecksum(migration.sql)
    if (actualChecksum !== migration.checksum) {
      throw new MigrationChecksumMismatchError(migration.version, migration.checksum, actualChecksum)
    }
    // A compatibility declaration lets old code keep serving on a new schema, and a wrong one causes an outage. It is
    // therefore checked like the checksum, on every open and before every migration, not only in tests.
    if (migration.backwardCompatible === true) {
      const violations = backwardCompatibilityViolations(migration)
      if (violations.length > 0) {
        throw new MigrationRegistryError(
          `migration ${track.track} ${migration.version} declares backwardCompatible but is not additive (${violations.join("; ")})`,
        )
      }
    }
    previousVersion = migration.version
  }
}

/**
 * Validates the edition and returns its migrations in execution order: the core track, with every migration of another
 * track placed after the core migration it names in `afterCore` and before the next one. The order is a property of the
 * migrations, not of the database, so a fresh install and a database upgraded release by release run the same sequence.
 */
export function migrationPlan(edition: SchemaEdition): readonly TrackMigration[] {
  const [core, ...others] = edition.tracks
  if (core === undefined || core.track !== CORE_TRACK) throw new MigrationRegistryError("the first track must be core")
  if (core.migrations.length === 0) throw new MigrationRegistryError("empty")
  if (new Set(edition.tracks.map((track) => track.track)).size !== edition.tracks.length) {
    throw new MigrationRegistryError("a track is listed twice")
  }
  for (const track of edition.tracks) validateTrack(track)
  if (core.migrations.some((migration) => migration.afterCore !== undefined)) {
    throw new MigrationRegistryError("a core migration has no afterCore")
  }
  const coreHead = core.migrations.length
  for (const track of others) {
    let previous = 1
    for (const migration of track.migrations) {
      const anchor = migration.afterCore
      if (anchor === undefined || !Number.isInteger(anchor) || anchor < previous) {
        throw new MigrationRegistryError(
          `migration ${track.track} ${migration.version} must declare afterCore, not lower than the migration before it`,
        )
      }
      // A downstream migration written against a core migration this code does not have yet.
      if (anchor > coreHead) {
        throw new MigrationRegistryError(`migration ${track.track} ${migration.version} needs core ${anchor}, this build has ${coreHead}`)
      }
      previous = anchor
    }
  }
  const plan: TrackMigration[] = []
  for (const migration of core.migrations) {
    plan.push({ track: CORE_TRACK, migration })
    for (const track of others) {
      for (const own of track.migrations) if (own.afterCore === migration.version) plan.push({ track: track.track, migration: own })
    }
  }
  return plan
}

type LedgerState = {
  /** Rows per track that this code knows (version at or below the track's head). */
  readonly known: ReadonlyMap<string, number>
  /** Rows newer than this code, all marked backward compatible. */
  readonly ahead: number
  /** Highest core version in the database. */
  readonly coreVersion: number
}

/**
 * Checks the ledger against the tracks of this code.
 *
 * A track this build does not have means the database was migrated by another build. Rows newer than the code can only
 * be judged by their recorded compatibility marker: all must be marked, otherwise the database is rejected.
 */
function verifyLedger(rows: readonly LedgerRow[], edition: SchemaEdition): LedgerState {
  const tracks = new Map(edition.tracks.map((track) => [track.track, track.migrations]))
  const byTrack = new Map<string, LedgerRow[]>()
  for (const row of rows) byTrack.set(row.track, [...(byTrack.get(row.track) ?? []), row])
  for (const track of byTrack.keys()) {
    if (!tracks.has(track)) throw new MigrationForeignLedgerError("unknown_track", track)
  }
  const known = new Map<string, number>()
  let ahead = 0
  for (const [track, migrations] of tracks) {
    const applied = byTrack.get(track) ?? []
    const head = migrations.length
    applied.forEach((row, index) => {
      if (row.version !== index + 1) throw new MigrationForeignLedgerError("track_not_contiguous", track)
    })
    const newer = applied.filter((row) => row.version > head)
    if (newer.some((row) => !row.backwardCompatible)) {
      throw new MigrationFutureVersionError(newer.at(-1)?.version ?? head, head)
    }
    for (const row of applied) {
      const migration = migrations[row.version - 1]
      if (migration === undefined) continue
      if (row.name !== migration.name) throw new MigrationLedgerMismatchError(row.version, migration.name, row.name, track)
      if (row.checksum !== migration.checksum) {
        throw new MigrationChecksumMismatchError(row.version, migration.checksum, row.checksum)
      }
    }
    known.set(track, applied.length - newer.length)
    ahead += newer.length
  }
  return { known, ahead, coreVersion: byTrack.get(CORE_TRACK)?.length ?? 0 }
}

/**
 * Asserts that the database schema is the one this code requires. Verifies on open; does not migrate.
 *
 * An unmigrated database fails here with an actionable error instead of `relation … does not exist` at some route. Name
 * drift, checksum drift, another build's ledger and a database newer than the code keep their own error codes from
 * `verifyLedger`, since their remedies differ.
 *
 * A database newer than the code is accepted when every extra migration is marked backward compatible. Zero-downtime
 * upgrades rely on this: migrations run first, old instances keep serving, and a rollback to the old image must still
 * start. See `backward-compatibility.ts`.
 */
export async function assertSchemaIsCurrent(db: Db, edition: SchemaEdition = schemaEdition()): Promise<void> {
  migrationPlan(edition)
  const coreHead = edition.tracks[0]?.migrations.length ?? 0
  if (!(await ledgerExists(db))) throw new MigrationsPendingError(0, coreHead)

  const state = verifyLedger(await loadLedger(db), edition)
  // `verifyLedger` guarantees that the rows of a track are 1..n and match the registry, so a count equal to the track
  // length means nothing is missing. No pending migration is tolerated: this code is written for the schema at its
  // own head.
  for (const track of edition.tracks) {
    const known = state.known.get(track.track) ?? 0
    if (known !== track.migrations.length) {
      throw new MigrationsPendingError(known, track.migrations.length, track.track === CORE_TRACK ? undefined : track.track)
    }
  }

  // A current ledger is not enough if a writer reintroduced the nullable default sentinel. Service authorization
  // refuses to guess which principal default owns such a row, so startup and readiness fail with a typed conflict
  // instead of bringing up an instance that silently hides knowledge.
  const unresolved = await runAcrossAllTenants("schema-current-default-space-reconciliation", () =>
    db.query<{ readonly tenant: string }>(
      `SELECT tenant FROM entries
        WHERE collection_id IS NULL
       UNION
       SELECT tenant FROM folders WHERE collection_id IS NULL
       UNION
       SELECT tenant FROM user_tags WHERE collection_id IS NULL
       UNION
       SELECT tenant FROM structured_lists WHERE collection_id IS NULL
       UNION
       SELECT tenant FROM sources WHERE space_id IS NULL
       ORDER BY tenant`,
    ))
  if (unresolved.rows.length > 0) {
    throw new MigrationDataConflictError(
      coreHead,
      edition.tracks[0]?.migrations.at(-1)?.name ?? "baseline",
      "legacy_default_space_ownership_ambiguous",
      `conflicting tenants: ${unresolved.rows.map((row) => row.tenant).join(", ")}`,
    )
  }
}

/**
 * Runs migrations, always in the all-tenants scope.
 *
 * Tables have RLS keyed on the tenant GUC. Without a scope a backfill matches no rows, reports 0 rows and is still
 * recorded as successful; `verify` assertions that read data would likewise pass on an empty set.
 *
 * The caller holds the session-level migration lock (`deploy.ts`): the run commits many times.
 */
export async function runMigrations(
  db: Db,
  edition: SchemaEdition = schemaEdition(),
  mode: MigrationMode = "standard",
): Promise<MigrationRun> {
  return runAcrossAllTenants("migrations", () => runMigrationsScoped(db, edition, mode))
}

const planned = (item: TrackMigration): PlannedMigration =>
  ({ track: item.track, version: item.migration.version, name: item.migration.name })

/**
 * Creates the ledger. Three cases, decided under the migration lock:
 *
 * - An empty schema: the ledger is created and, in the same transaction, the migrations of `installedWithLedger` run.
 *   A crash leaves an empty schema or a ledger that names the build the database belongs to, never a ledger without
 *   rows (which is refused when found). Never in a rolling
 *   mode: nothing is running on an empty database, and a rolling upgrade requires a ledger whose compatibility marks
 *   the running version reads.
 * - A schema with tables that the edition can take over (`adoptExisting`): the ledger is created and the migrations
 *   the database already contains are recorded as adopted, in one transaction. Nothing an older engine reads changes,
 *   so this is allowed in a rolling upgrade.
 * - Any other schema with tables: refused.
 *
 * Returns the adopted migrations, or the plan entries of the adoption when `mode` is `rolling-plan` (nothing written).
 */
async function createLedger(
  db: Db,
  edition: SchemaEdition,
  plan: readonly TrackMigration[],
  mode: MigrationMode,
): Promise<{
  readonly adopted: readonly TrackMigration[]
  readonly installed: number
  readonly planned?: readonly PlannedMigration[]
}> {
  if (await isEmptySchema(db)) {
    if (mode !== "standard") throw new MigrationRollingRefusedError("ledger_not_compatibility_aware", [])
    const install = installedWithLedger(plan)
    let current: TrackMigration | undefined
    try {
      await db.transaction(async (tx) => {
        await tx.exec(CREATE_LEDGER_SQL)
        await edition.onLedgerCreated?.(tx)
        for (const item of install) {
          current = item
          await applyInTransaction(tx, edition, item)
        }
      })
    } catch (error) {
      if (error instanceof MigrationError) throw error
      if (current === undefined) throw new MigrationExecutionError(0, "migration-ledger", error)
      throw new MigrationExecutionError(current.migration.version, executionName(current), error)
    }
    return { adopted: [], installed: install.length }
  }
  if (edition.adoptExisting === undefined) throw new MigrationDatabaseUnrecognizedError()
  const adoption = await edition.adoptExisting(db, mode)
  // What is adopted must be the start of the plan: the rows left for the runner then execute in the planned order.
  adoption.adopted.forEach((item, index) => {
    if (plan[index]?.track !== item.track || plan[index]?.migration !== item.migration) {
      throw new MigrationRegistryError("adopted migrations must be the start of the plan")
    }
  })
  if (mode === "rolling-plan") {
    return {
      adopted: adoption.adopted,
      installed: 0,
      planned: [...adoption.planned, ...adoption.adopted.map((item) => ({ ...planned(item), adopt: true as const }))],
    }
  }
  try {
    await db.transaction(async (tx) => {
      await tx.exec(CREATE_LEDGER_SQL)
      for (const item of adoption.adopted) {
        if (item.migration.verify !== undefined) await item.migration.verify(tx)
        await recordMigration(tx, item.track, item.migration, "adopted")
      }
      await adoption.record?.(tx)
    })
  } catch (error) {
    if (error instanceof MigrationError) throw error
    throw new MigrationExecutionError(0, "migration-ledger", error)
  }
  return { adopted: adoption.adopted, installed: 0 }
}

/**
 * The migrations a new database gets in the transaction that creates its ledger: the first migration of each track,
 * as far as the plan starts with them. For a build with a track of its own whose first migration follows core 1, that
 * is both baselines, so no committed state exists in which the database looks like another build's.
 */
function installedWithLedger(plan: readonly TrackMigration[]): readonly TrackMigration[] {
  const end = plan.findIndex((item) => item.migration.version !== 1 || item.migration.steps !== undefined)
  const install = end === -1 ? plan : plan.slice(0, end)
  if (install.length === 0) throw new MigrationRegistryError("the first migration is installed with the ledger and cannot have steps")
  return install
}

/** Executes a migration without steps in `tx` and records it there. */
async function applyInTransaction(tx: Transaction, edition: SchemaEdition, item: TrackMigration): Promise<void> {
  await tx.exec(item.migration.sql)
  if (item.migration.verify !== undefined) await item.migration.verify(tx)
  await recordMigration(tx, item.track, item.migration, "applied")
  await edition.afterRecord?.(tx, item)
}

function executionName(item: TrackMigration): string {
  return item.track === CORE_TRACK ? item.migration.name : `${item.track}-${item.migration.name}`
}

async function runMigrationsScoped(db: Db, edition: SchemaEdition, mode: MigrationMode): Promise<MigrationRun> {
  const plan = migrationPlan(edition)
  const latestVersion = edition.tracks[0]?.migrations.length ?? 0

  let adoptedNow: readonly TrackMigration[] = []
  let installedNow = 0
  let adoptionPlan: readonly PlannedMigration[] = []
  let rows: readonly LedgerRow[]
  if (await ledgerExists(db)) {
    rows = await loadLedger(db)
    // No run of this code commits a ledger without rows.
    if (rows.length === 0) throw new MigrationDatabaseUnrecognizedError()
  } else {
    // Taking over an existing database writes. A rolling upgrade that would be refused after that is refused before
    // it, with the database unchanged: the read-only plan applies the same checks.
    if (mode === "rolling") await runMigrationsScoped(db, edition, "rolling-plan")
    const created = await createLedger(db, edition, plan, mode)
    adoptedNow = created.adopted
    installedNow = created.installed
    if (created.planned === undefined) {
      rows = await loadLedger(db)
    } else {
      // Planning wrote nothing: the rows the adoption would write stand in for the ledger.
      adoptionPlan = created.planned
      rows = created.adopted.map((item) => ({
        track: item.track,
        version: item.migration.version,
        name: item.migration.name,
        checksum: item.migration.checksum,
        application: "adopted" as const,
        backwardCompatible: item.migration.backwardCompatible === true,
      }))
    }
  }
  const state = verifyLedger(rows, edition)

  const applied = new Set(rows.map((row) => `${row.track} ${row.version}`))
  const pending = plan.filter((item) => !applied.has(`${item.track} ${item.migration.version}`))
  // The database is ahead of the code while the range this code knows has gaps: no upgrade path produces that.
  // Running old migrations on a newer database is undefined, so it is rejected as too new.
  if (state.ahead > 0 && pending.length > 0) {
    throw new MigrationFutureVersionError(Math.max(...rows.map((row) => row.version)), latestVersion)
  }
  // A pending migration of another track that belongs before a core migration the database has already run: the
  // database did not get its schema in this build's order (typically an open-source database opened by a downstream
  // build). Running it now would produce a history no other database has.
  for (const item of pending) {
    if (item.track !== CORE_TRACK && (item.migration.afterCore ?? 0) < state.coreVersion) {
      throw new MigrationForeignLedgerError("anchor_passed", item.track, item.migration.version)
    }
  }
  if (mode !== "standard") {
    const blocking = pending.filter((item) => item.migration.backwardCompatible !== true)
    if (blocking.length > 0) {
      throw new MigrationRollingRefusedError("pending_migration_not_backward_compatible", blocking.map(planned))
    }
  }
  const known = [...state.known.values()].reduce((sum, count) => sum + count, 0)
  if (mode === "rolling-plan") {
    return {
      latestVersion,
      applied: 0,
      adopted: 0,
      skipped: known - adoptedNow.length,
      ...(state.ahead > 0 ? { ahead: state.ahead } : {}),
      planned: [...adoptionPlan, ...pending.map(planned)],
    }
  }

  let appliedCount = installedNow
  for (const item of pending) {
    const { track, migration } = item
    try {
      if (migration.steps === undefined) {
        await db.transaction((tx) => applyInTransaction(tx, edition, item))
      } else {
        await runMigrationSteps(db, migration, track)
        await db.transaction(async (tx) => {
          if (migration.verify !== undefined) await migration.verify(tx)
          await recordMigration(tx, track, migration, "applied")
          await clearMigrationSteps(tx, migration, track)
          await edition.afterRecord?.(tx, item)
        })
      }
      appliedCount += 1
    } catch (error) {
      if (error instanceof MigrationError) throw error
      throw new MigrationExecutionError(migration.version, executionName(item), error)
    }
  }

  return {
    latestVersion,
    applied: appliedCount,
    adopted: adoptedNow.length,
    skipped: known - adoptedNow.length - installedNow,
    ...(state.ahead > 0 ? { ahead: state.ahead } : {}),
  }
}
