import type { Transaction } from "../db/db-contract.js"

export const MIGRATION_ERROR_CODES = {
  CHECKSUM_MISMATCH: "MIGRATION_CHECKSUM_MISMATCH",
  EXECUTION_FAILED: "MIGRATION_EXECUTION_FAILED",
  FUTURE_VERSION: "MIGRATION_FUTURE_VERSION",
  LEDGER_MISMATCH: "MIGRATION_LEDGER_MISMATCH",
  DATABASE_UNRECOGNIZED: "MIGRATION_DATABASE_UNRECOGNIZED",
  DATA_CONFLICT: "MIGRATION_DATA_CONFLICT",
  PENDING: "MIGRATION_PENDING",
  ROLLING_REFUSED: "MIGRATION_ROLLING_REFUSED",
  REGISTRY_INVALID: "MIGRATION_REGISTRY_INVALID",
  VERIFICATION_FAILED: "MIGRATION_VERIFICATION_FAILED",
} as const

export type MigrationErrorCode = (typeof MIGRATION_ERROR_CODES)[keyof typeof MIGRATION_ERROR_CODES]
export type MigrationApplication = "applied" | "adopted"

/**
 * - `standard`: offline upgrades and the first deployment.
 * - `rolling`: zero-downtime upgrade. Before touching the database it confirms that the ledger exists (so the running
 *   version understands the compatibility marker) and that every pending migration declares backward compatibility;
 *   otherwise it throws `MigrationRollingRefusedError` and changes nothing.
 * - `rolling-plan`: performs only those two checks and reports the pending migrations without executing them.
 */
export type MigrationMode = "standard" | "rolling" | "rolling-plan"

export type MigrationStep =
  | { readonly kind: "transaction"; readonly sql: string }
  | { readonly kind: "batch"; readonly table: string; readonly batchSize?: number; readonly sql: string }
  | { readonly kind: "index"; readonly name: string; readonly sql: string }
  | { readonly kind: "autocommit"; readonly sql: string }

export type Migration = {
  readonly version: number
  readonly name: string
  readonly sql: string
  readonly checksum: string
  /** Resumable execution of the same final schema; deployment must use its pinned session lock. */
  readonly steps?: readonly MigrationStep[]
  readonly detectLegacy?: (tx: Transaction) => Promise<boolean>
  readonly verify?: (tx: Transaction) => Promise<void>
  /**
   * Declares this migration backward compatible: the previous code version, whose migration list ends at `version - 1`,
   * works unchanged on a database that has run it. Only an upgrade made entirely of such migrations can be
   * zero-downtime (migrate first, both versions online, then roll the image).
   *
   * The declaration is stored with the ledger row (`mirabase_migrations.backward_compatible`): an old binary
   * does not know the new migration and can read only this flag.
   *
   * See `backward-compatibility.ts` for what counts as compatible. Omitted means incompatible, and the upgrade takes
   * the offline path.
   */
  readonly backwardCompatible?: true
  /**
   * Only on a migration of a track other than `core`, where it is required: the core version that was the head when
   * this migration was written. The migration runs after that core migration and before the next one, on every
   * database, so a fresh install replays both tracks in the order they were written (`README.md`). It is not part of
   * the checksum.
   */
  readonly afterCore?: number
}

/** Name of the track every build has. Its migrations are the open-source repository's. */
export const CORE_TRACK = "core"

/**
 * One independently numbered migration sequence. Each track counts from 1 and has its own rows in the ledger
 * (`ledger.ts`). A build is `core` plus the tracks it adds (`registry.ts`).
 */
export type MigrationTrack = {
  readonly track: string
  readonly migrations: readonly Migration[]
}

export type TrackMigration = { readonly track: string; readonly migration: Migration }

export abstract class MigrationError extends Error {
  abstract readonly code: MigrationErrorCode
  readonly recoverable = true
}

export class MigrationChecksumMismatchError extends MigrationError {
  override readonly name = "MigrationChecksumMismatchError"
  readonly code = MIGRATION_ERROR_CODES.CHECKSUM_MISMATCH

  constructor(
    readonly version: number,
    readonly expectedChecksum: string,
    readonly actualChecksum: string,
  ) {
    super(`migration ${version} checksum does not match`)
  }
}

export class MigrationExecutionError extends MigrationError {
  override readonly name = "MigrationExecutionError"
  readonly code = MIGRATION_ERROR_CODES.EXECUTION_FAILED

  constructor(readonly version: number, readonly migrationName: string, cause: unknown) {
    super(`migration ${version} (${migrationName}) failed`, { cause })
  }
}

/**
 * Authoritative data cannot be migrated without inventing ownership.
 *
 * This differs from EXECUTION_FAILED: retrying unchanged data cannot help. Operators must resolve
 * the named conflict under an explicit ownership decision, then rerun the same immutable migration.
 */
export class MigrationDataConflictError extends MigrationError {
  override readonly name = "MigrationDataConflictError"
  readonly code = MIGRATION_ERROR_CODES.DATA_CONFLICT

  constructor(
    readonly version: number,
    readonly migrationName: string,
    readonly conflict: string,
    readonly detail: string | undefined,
    cause?: unknown,
  ) {
    super(`migration ${version} (${migrationName}) has unresolved authoritative data: ${conflict}`, { cause })
  }
}

export class MigrationFutureVersionError extends MigrationError {
  override readonly name = "MigrationFutureVersionError"
  readonly code = MIGRATION_ERROR_CODES.FUTURE_VERSION

  constructor(readonly databaseVersion: number, readonly supportedVersion: number) {
    super(`database version ${databaseVersion} is newer than supported version ${supportedVersion}`)
  }
}

export class MigrationLedgerMismatchError extends MigrationError {
  override readonly name = "MigrationLedgerMismatchError"
  readonly code = MIGRATION_ERROR_CODES.LEDGER_MISMATCH

  constructor(readonly version: number, readonly expectedName: string, readonly actualName: string, readonly track?: string) {
    super(`migration ${track === undefined ? "" : `${track} `}${version} identity does not match the ledger`)
  }
}

export type MigrationForeignLedgerReason =
  /** The ledger has rows of a track this build does not have: the database belongs to another build. */
  | "unknown_track"
  /** A pending migration is anchored before a core migration the database has already run. */
  | "anchor_passed"
  /** The rows of a track are not the versions 1..n. */
  | "track_not_contiguous"

/**
 * The ledger was not written by this build's sequence of migrations. Nothing is executed: the order in which the
 * database got its schema is not the one this build would produce, and the runner does not guess.
 */
export class MigrationForeignLedgerError extends MigrationError {
  override readonly name = "MigrationForeignLedgerError"
  readonly code = MIGRATION_ERROR_CODES.LEDGER_MISMATCH

  constructor(readonly reason: MigrationForeignLedgerReason, readonly track: string, readonly version?: number) {
    super(
      reason === "unknown_track"
        ? `the migration ledger has track ${track}, which this build does not have (the database belongs to another build of the engine)`
        : reason === "anchor_passed"
          ? `migration ${track} ${String(version)} must run before a core migration this database has already run`
          : `the migration ledger rows of track ${track} are not consecutive from 1`,
    )
  }
}

/**
 * The schema has tables but was not installed by this build: it has no migration ledger this build can read and the
 * build has no way to adopt it, or it lacks what this build puts in every database it installs. Nothing is executed:
 * the baseline installs into an empty schema only.
 */
export class MigrationDatabaseUnrecognizedError extends MigrationError {
  override readonly name = "MigrationDatabaseUnrecognizedError"
  readonly code = MIGRATION_ERROR_CODES.DATABASE_UNRECOGNIZED

  constructor() {
    super("the schema is not empty and was not installed by this build; migrations install into an empty schema or continue from their own ledger")
  }
}

/**
 * The database schema is behind the migrations in the code.
 *
 * Migrations do not run when the database is opened, so an unmigrated database is a real deployment error. It is
 * reported at open time with both version numbers and the command to run, instead of surfacing as
 * `relation … does not exist`.
 */
export class MigrationsPendingError extends MigrationError {
  override readonly name = "MigrationsPendingError"
  readonly code = MIGRATION_ERROR_CODES.PENDING

  constructor(readonly databaseVersion: number, readonly supportedVersion: number, readonly track?: string) {
    super(
      `database is at ${track === undefined ? "" : `${track} `}migration ${databaseVersion} but code requires ${supportedVersion}`
        + ": run the migrations first (pnpm -C apps/mirabase-engine migrate); the engine no longer migrates when it opens the database",
    )
  }
}

export type MigrationRollingRefusal =
  /**
   * The ledger has no compatibility column yet: no migration command that understands the marker has run on this
   * database.
   */
  | "ledger_not_compatibility_aware"
  /** A pending migration does not declare backward compatibility. */
  | "pending_migration_not_backward_compatible"

/**
 * The rolling-upgrade migration entry point refused to run. This is not a failure: the database is unchanged and an
 * offline upgrade can be used instead.
 *
 * Separate from EXECUTION_FAILED because the remedy differs; the deployment script tells them apart by exit code.
 */
export class MigrationRollingRefusedError extends MigrationError {
  override readonly name = "MigrationRollingRefusedError"
  readonly code = MIGRATION_ERROR_CODES.ROLLING_REFUSED

  constructor(
    readonly reason: MigrationRollingRefusal,
    /** The migrations that block the rolling upgrade; empty when the reason is the ledger. */
    readonly blocking: readonly { readonly version: number; readonly name: string; readonly track?: string }[],
  ) {
    // No colon in the message: the stderr of operator commands keeps only the part before the first colon
    // (`observability/redaction.ts`). The migration command prints the blocking migrations on a separate line.
    super(
      reason === "ledger_not_compatibility_aware"
        ? "rolling migration refused because the ledger has no backward-compatibility marker yet"
        : `rolling migration refused because ${blocking.length} pending migration(s) are not backward compatible`,
    )
  }
}

export class MigrationRegistryError extends MigrationError {
  override readonly name = "MigrationRegistryError"
  readonly code = MIGRATION_ERROR_CODES.REGISTRY_INVALID

  constructor(readonly reason: string) {
    super(`migration registry is invalid: ${reason}`)
  }
}

export class MigrationVerificationError extends MigrationError {
  override readonly name = "MigrationVerificationError"
  readonly code = MIGRATION_ERROR_CODES.VERIFICATION_FAILED

  constructor(readonly version: number, readonly missingObject: string) {
    super(`migration ${version} verification failed`)
  }
}
