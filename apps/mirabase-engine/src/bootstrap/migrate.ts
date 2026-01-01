/**
 * Migration command. Runs before the engine starts, once per cluster.
 *
 *   MIRABASE_MIGRATION_DATABASE_URL=postgres://… pnpm -C apps/mirabase-engine migrate
 *
 * Concurrent runs are safe: `migrations/deploy.ts` takes a session-level advisory lock.
 */

import { runMigrateCommand } from "./migrate-command.js"

await runMigrateCommand("standard")
