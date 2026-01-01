export { EMBED_DIM } from "./schema-names.js"
export {
  MigrationLockSessionError,
  migrateToLatest,
  migrationLockKey,
  withMigrationLock,
} from "./deploy.js"
export { coreMigrationHead, installSchemaEdition, schemaBuild, schemaEdition } from "./registry.js"
export type { SchemaBuild, SchemaEdition } from "./edition.js"
export {
  MIGRATION_LEDGER_TABLE,
  assertSchemaIsCurrent,
  migrationChecksum,
  runMigrations,
} from "./runner.js"
export type { MigrationRun } from "./runner.js"
export {
  LEDGER_COMPATIBILITY_COLUMN,
  backwardCompatibilityViolations,
  readSchemaCompatibility,
  schemaServesCode,
} from "./backward-compatibility.js"
export type { SchemaCompatibility } from "./backward-compatibility.js"
export {
  MIGRATION_ERROR_CODES,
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
  MigrationVerificationError,
  MigrationsPendingError,
} from "./types.js"
export type { Migration, MigrationApplication, MigrationErrorCode, MigrationMode, MigrationRollingRefusal, MigrationTrack } from "./types.js"
