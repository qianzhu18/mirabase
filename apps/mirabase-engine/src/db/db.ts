import type { Db } from "@mirabase/database"
import { openPgDb } from "./db-pg.js"
import { EMBED_DIM } from "../migrations/index.js"

export { EMBED_DIM }
export type { Db, QueryResult, Queryable, Transaction } from "@mirabase/database"

/**
 * Opens the database. Production uses PostgreSQL (`db-pg.ts`); the test setup swaps in a driver that gives each open
 * its own isolated schema.
 *
 * The driver decides what `handle` means. The production driver accepts no value because the connection string selects
 * the database. The test driver treats it as the stable key of an isolated schema: reopening the same handle sees the
 * earlier data. Callers pass it as `dataDir`.
 */
export type DbDriver = (handle?: string) => Promise<Db>

let activeDriver: DbDriver = openPgDb

/**
 * Replaces the driver. Only the test setup calls it (`testing/vitest-pg-setup.ts`).
 *
 * The seam exists for isolation: tests need one schema per open that is dropped on close, production needs one pool on
 * a fixed database. Without it `openDb` would need a test-only branch in production code.
 */
export function useDbDriver(driver: DbDriver): void {
  activeDriver = driver
}

export function openDb(handle?: string): Promise<Db> {
  return activeDriver(handle)
}

export function vectorLiteral(vec: readonly number[]): string {
  return `[${vec.map((value) => (Number.isFinite(value) ? value.toFixed(6) : "0")).join(",")}]`
}
