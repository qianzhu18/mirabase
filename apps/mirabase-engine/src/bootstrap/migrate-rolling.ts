/**
 * Migration command for zero-downtime upgrades: runs only when all pending migrations are backward compatible,
 * otherwise refuses with exit code 3 and leaves the database untouched.
 *
 *   MIRABASE_MIGRATION_DATABASE_URL=postgres://… node dist/migrate-rolling.js
 *   MIRABASE_MIGRATION_PLAN_ONLY=1 …                checks and lists pending migrations without running them
 *
 * `MIRABASE_MIGRATION_PLAN_ONLY` accepts only the literal `1`.
 */

import { runMigrateCommand } from "./migrate-command.js"

await runMigrateCommand(process.env["MIRABASE_MIGRATION_PLAN_ONLY"] === "1" ? "rolling-plan" : "rolling")
