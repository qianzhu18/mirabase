import { createHash } from "node:crypto"
import type { Db, Transaction } from "../db/db-contract.js"
import { MigrationRegistryError, type Migration } from "./types.js"

type Checkpoint = { readonly hash: string; readonly step: number; readonly cursor: string | null }
/** A track ledger (`runner.ts`) keys its checkpoints by track; the single-sequence ledger before it keeps its key. */
const keyFor = (migration: Migration, track?: string) =>
  track === undefined ? `migration:steps:${migration.version}` : `migration:steps:${track}:${migration.version}`
function identifier(value: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new MigrationRegistryError("invalid step identifier")
  return `"${value}"`
}
async function save(tx: Transaction, migration: Migration, checkpoint: Checkpoint, track?: string) {
  await tx.query("INSERT INTO meta (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value",
    [keyFor(migration, track), JSON.stringify(checkpoint)])
}

/** `sql` must be a CREATE INDEX CONCURRENTLY; it runs outside any transaction. */
export async function ensureConcurrentIndex(db: Db, name: string, sql: string): Promise<void> {
  const index = (await db.query<{ valid: boolean }>(`SELECT i.indisvalid AS valid FROM pg_index i
    JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relnamespace=current_schema()::regnamespace AND c.relname=$1`, [name])).rows[0]
  // A cancelled/failed concurrent build can leave an INVALID index. IF NOT EXISTS
  // alone would silently keep it forever; a successful pre-checkpoint build is reusable.
  if (index?.valid === true) return
  if (index !== undefined) await db.exec(`DROP INDEX CONCURRENTLY ${identifier(name)}`)
  await db.exec(sql)
}

/** The existing global meta table holds temporary runner checkpoints, never user content. */
export async function runMigrationSteps(db: Db, migration: Migration, track?: string): Promise<void> {
  const steps = migration.steps!
  if (steps.length === 0 || migration.detectLegacy !== undefined) throw new MigrationRegistryError("invalid phased migration")
  const hash = createHash("sha256").update(JSON.stringify({ sql: migration.checksum, steps })).digest("hex")
  const prior = (await db.query<{ value: string }>("SELECT value FROM meta WHERE key=$1", [keyFor(migration, track)])).rows[0]
  let checkpoint: Checkpoint = { hash, step: 0, cursor: null }
  if (prior !== undefined) {
    const parsed = JSON.parse(prior.value) as Partial<Checkpoint>
    if (parsed.hash !== hash || !Number.isInteger(parsed.step) || parsed.step! < 0 || parsed.step! > steps.length
      || (parsed.cursor !== null && typeof parsed.cursor !== "string")) {
      throw new MigrationRegistryError(`migration ${migration.version} interrupted execution plan changed`)
    }
    checkpoint = { hash, step: parsed.step!, cursor: parsed.cursor! }
  }
  // Pin the exact plan before the first autocommit statement, including index-only plans.
  if (prior === undefined) await db.transaction(tx => save(tx, migration, checkpoint, track))
  while (checkpoint.step < steps.length) {
    const step = steps[checkpoint.step]!
    const next = { hash, step: checkpoint.step + 1, cursor: null }
    if (step.kind === "transaction") {
      await db.transaction(async tx => { await tx.exec(step.sql); await save(tx, migration, next, track) })
    } else if (step.kind === "batch") {
      const batchSize = step.batchSize ?? 1_000
      if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw new MigrationRegistryError("invalid batch size")
      checkpoint = await db.transaction(async tx => {
        // RLS parent estimates can be far below reality. Keep these bounded batches from
        // rebuilding a million-row parent hash for every cursor page; indexed RLS checks
        // remain in force. SET LOCAL restores the normal budget before concurrent indexes.
        await tx.exec("SET LOCAL work_mem = '64kB'")
        const rows = (await tx.query<{ id: string }>(`SELECT id FROM ${identifier(step.table)}
          WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2`, [checkpoint.cursor, batchSize])).rows
        const progress = rows.length === 0 ? next : { hash, step: checkpoint.step, cursor: rows.at(-1)!.id }
        if (rows.length > 0) await tx.query(step.sql, [rows.map(row => row.id)])
        // Crash before COMMIT repeats the rolled-back batch; after COMMIT advances its cursor.
        await save(tx, migration, progress, track)
        return progress
      })
      continue
    } else {
      if (step.kind === "index") {
        await ensureConcurrentIndex(db, step.name, step.sql)
      } else {
        // Autocommit cleanup statements must be idempotent (e.g. DROP INDEX IF EXISTS).
        await db.exec(step.sql)
      }
      await db.transaction(tx => save(tx, migration, next, track))
    }
    checkpoint = next
  }
}

export async function clearMigrationSteps(tx: Transaction, migration: Migration, track?: string): Promise<void> {
  await tx.query("DELETE FROM meta WHERE key=$1", [keyFor(migration, track)])
}
