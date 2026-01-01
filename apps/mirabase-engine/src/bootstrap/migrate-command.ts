/**
 * Implementation of the migration command, shared by two entry points:
 *
 * - `dist/migrate.js` (`standard`): upgrades with downtime and first deployment.
 * - `dist/migrate-rolling.js` (`rolling` / `rolling-plan`): zero-downtime upgrades. It first confirms that all pending
 *   migrations are backward compatible; otherwise it refuses with exit code 3 and leaves the database untouched.
 *
 * The rolling upgrade is a separate entry file, not a flag or env variable of `migrate.js`: an old image that does not
 * know the switch would ignore it and run every migration. An old image lacks the file, so `node` fails and the
 * database is untouched.
 */

import { resolveMigrationPgConfig, resolveRuntimePgConfig } from "../db/db-config.js"
import { migrateToLatestForRuntime, RuntimeDatabasePrivilegeError } from "../migrations/deploy.js"
import type { RuntimeDatabasePrivilegeErrorReason } from "../migrations/deploy.js"
import { schemaEdition } from "../migrations/registry.js"
import { MigrationRollingRefusedError } from "../migrations/types.js"
import type { MigrationMode } from "../migrations/types.js"
import { safeErrorText } from "../observability/redaction.js"
import { installTimestampedLogging } from "../ops/log-timestamps.js"

/**
 * Exit code for a refused rolling upgrade. Deploy scripts use it to tell "use another upgrade path" from "the migration
 * failed".
 */
export const MIGRATE_ROLLING_REFUSED_EXIT_CODE = 3

export async function runMigrateCommand(mode: MigrationMode): Promise<void> {
  installTimestampedLogging()

  try {
    const migrationConfig = resolveMigrationPgConfig(process.env)
    const run = await migrateToLatestForRuntime(
      migrationConfig,
      resolveRuntimePgConfig(process.env),
      schemaEdition(),
      mode,
    )
    const ahead = run.ahead === undefined
      ? ""
      : `; the database is ${run.ahead} migrations ahead of this code, all marked backward compatible; left untouched`
    if (run.planned !== undefined) {
      const planned = run.planned.map((migration) => `${migration.version} ${migration.name}`).join(", ")
      console.log(
        `mirabase migrate-rolling plan: version ${run.latestVersion}`
          + ` (pending ${run.planned.length}${planned === "" ? "" : `: ${planned}`}, all backward compatible; already applied ${run.skipped}${ahead})`,
      )
      return
    }
    console.log(
      `mirabase migrate: version ${run.latestVersion}`
        + ` (applied ${run.applied}, adopted ${run.adopted}, already applied ${run.skipped}${ahead})`,
    )
  } catch (error) {
    if (error instanceof MigrationRollingRefusedError) {
      // Version numbers and migration names come from the manifest in code, not from user content, so they are printed
      // as is.
      const detail = error.reason === "ledger_not_compatibility_aware"
        ? "the migration ledger has no compatibility marks yet, so the running version cannot read them"
        : `these migrations do not declare backward compatibility: ${error.blocking.map((migration) => `${migration.version} ${migration.name}`).join(", ")}`
      console.error(`mirabase migrate-rolling refused (database unchanged; use a stopped upgrade instead) [reason=${error.reason}] ${detail}`)
      process.exitCode = MIGRATE_ROLLING_REFUSED_EXIT_CODE
      return
    }
    // A failed migration must exit non-zero: deploy scripts use it to decide whether to route traffic.
    console.error("mirabase migrate failed:", safeErrorText(error))
    // The error text above is redacted (it can carry role and schema names). The fix for a database set up by hand is
    // the same whatever the names, so it is printed from the stable reason alone.
    const hint = migrateHintOf(error)
    if (hint !== undefined) console.error(`hint: ${hint}`)
    process.exitCode = 1
  }
}

/**
 * What an operator who prepared the database by hand does next, per reason. Fixed text: no names from the database.
 * Production and `pnpm dev:stack` prepare the roles, the schema and `pg_trgm` this way already.
 */
export const PRIVILEGE_HINTS: Partial<Record<RuntimeDatabasePrivilegeErrorReason, string>> = {
  foreign_schema_owner:
    "the schema must belong to the migration role. As an administrator run ALTER SCHEMA <schema> OWNER TO <migration role>"
    + " (on PostgreSQL 15 and newer a new database's public schema belongs to pg_database_owner). See docs/self-hosting.md, \"Database roles\".",
  foreign_object_owner:
    "every table and routine in the schema must belong to the migration role. pg_trgm created by a role that is not a"
    + " superuser leaves routines owned by the superuser: as an administrator, create it in a schema of its own"
    + " (CREATE SCHEMA extensions; CREATE EXTENSION pg_trgm SCHEMA extensions; GRANT USAGE ON SCHEMA extensions to both roles)"
    + " and add that schema to both roles' search_path. See docs/self-hosting.md, \"Database roles\".",
  runtime_role_is_superuser: "the runtime role (MIRABASE_DATABASE_URL) must not be a superuser: create one with NOSUPERUSER NOBYPASSRLS.",
  runtime_role_bypasses_rls: "the runtime role (MIRABASE_DATABASE_URL) must not bypass row-level security: ALTER ROLE <role> NOBYPASSRLS.",
  runtime_role_missing: "the runtime role in MIRABASE_DATABASE_URL does not exist: create it with LOGIN NOSUPERUSER NOBYPASSRLS.",
}

/**
 * `permission denied for schema …` (SQLSTATE 42501) while a migration runs: on PostgreSQL 15 and newer only the
 * database owner may create in a new database's `public` schema, so a migration role that owns neither the database
 * nor the schema stops at the first CREATE.
 */
export const SCHEMA_PERMISSION_HINT =
  "the migration role may not create objects in the schema (permission denied, 42501). On PostgreSQL 15 and newer only"
  + " the database owner may create in a new database's public schema: as an administrator run ALTER SCHEMA <schema>"
  + " OWNER TO <migration role>. See docs/self-hosting.md, \"Database roles\"."

/** The fixed hint for a failed migration, from stable codes only (never from the redacted message's names). */
export function migrateHintOf(error: unknown): string | undefined {
  if (error instanceof RuntimeDatabasePrivilegeError) return PRIVILEGE_HINTS[error.reason]
  for (let cause: unknown = error, depth = 0; cause instanceof Error && depth < 5; cause = cause.cause, depth++) {
    const code = (cause as { readonly code?: unknown }).code
    if (code === "42501" && /permission denied for schema/u.test(cause.message)) return SCHEMA_PERMISSION_HINT
  }
  return undefined
}
