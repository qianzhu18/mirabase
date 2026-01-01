import type { Transaction } from "@mirabase/database"
import { expect, test } from "vitest"
import type { Engine } from "../engine.js"
import { cleanupInTransaction } from "../ingest/stage-deletion.js"
import type { JobRow } from "../ingest/job-row.js"
import { deleteEntryInTransaction, restoreEntryInTransaction } from "./entries.js"

/**
 * Two cases, run without a database against a transaction double that understands only these statements and applies the
 * real WHERE conditions to one row.
 *
 * 1. Delete, cleanup completes, then DELETE again with another idempotency key: the second must not reset
 *    `cleanup_completed` to `cleanup_pending` or enqueue another cleanup, or a restore would assume derived data still
 *    exists.
 * 2. Restore preparation sees a live entry, a DELETE then enqueues cleanup, and the restore transaction removes the
 *    tombstone: cleanup must not empty a live entry.
 */

type Entry = {
  id: string
  tenant: string
  deleted: boolean
  deletion_status: string | null
  deletion_mode: string | null
  latest_version_id: string | null
}

function fakeTransaction(entry: Entry, log: string[]): Transaction {
  const query = async (sql: string, params: readonly unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim()
    log.push(text)
    if (text.startsWith("UPDATE entries SET deleted = TRUE")) {
      const mode = params[1] as string
      // Applies only the conditions the SQL itself states, so a statement without the deleted check still updates the
      // row.
      const guarded = text.includes("(deleted = FALSE OR $2 = 'purge')")
      const matches = params[0] === entry.id && (!guarded || !entry.deleted || mode === "purge")
      if (!matches) return { rows: [] }
      Object.assign(entry, { deleted: true, deletion_status: "cleanup_pending", deletion_mode: mode })
      return { rows: [{ ...entry }] }
    }
    if (text.startsWith("UPDATE entries SET deleted = FALSE")) {
      Object.assign(entry, { deleted: false, deletion_status: null, deletion_mode: null })
      return { rows: [] }
    }
    if (text.startsWith("SELECT * FROM entries") || text.startsWith("SELECT deleted FROM entries")) {
      return { rows: params[0] === entry.id ? [{ ...entry }] : [] }
    }
    if (text.startsWith("UPDATE entries SET deletion_status = 'cleanup_running'")) {
      entry.deletion_status = "cleanup_running"
      return { rows: [] }
    }
    if (text.startsWith("UPDATE entries SET deletion_status = 'cleanup_completed'")) {
      entry.deletion_status = "cleanup_completed"
      return { rows: [] }
    }
    return { rows: [] }
  }
  return { query } as unknown as Transaction
}

// Empty `env`: the developer API is off, so purge does not erase dreaming proposals.
const engine = { tenant: "tenant-a", searchIndex: undefined, env: {} } as unknown as Engine

function tombstone(status: string, mode = "delete"): Entry {
  return { id: "ent_1", tenant: "tenant-a", deleted: true, deletion_status: status, deletion_mode: mode, latest_version_id: "ver_1" }
}

test("a repeated soft DELETE after cleanup keeps cleanup_completed, queues nothing, and restore still reprocesses", async () => {
  const entry = tombstone("cleanup_completed")
  const log: string[] = []
  const outcome = await deleteEntryInTransaction(fakeTransaction(entry, log), engine, { entryId: "ent_1", mode: "delete" })
  expect(outcome).toEqual({ cleanupJobVersionId: "ver_1" })
  expect(entry).toMatchObject({ deleted: true, deletion_status: "cleanup_completed", deletion_mode: "delete" })
  expect(log.some((sql) => sql.startsWith("INSERT INTO jobs"))).toBe(false)

  const restored = await restoreEntryInTransaction(fakeTransaction(entry, []), engine, "ent_1")
  expect(restored).toEqual({ entryId: "ent_1", restored: true, reprocessQueued: true })
})

test("a soft DELETE never downgrades a purge tombstone", async () => {
  const entry = tombstone("cleanup_pending", "purge")
  const outcome = await deleteEntryInTransaction(fakeTransaction(entry, []), engine, { entryId: "ent_1", mode: "delete" })
  expect(outcome).toBeUndefined()
  expect(entry.deletion_mode).toBe("purge")
})

test("purging a soft tombstone still upgrades it, and deleting a live entry still tombstones it", async () => {
  const soft = tombstone("cleanup_completed")
  const log: string[] = []
  expect(await deleteEntryInTransaction(fakeTransaction(soft, log), engine, { entryId: "ent_1", mode: "purge", tenantProjectionAlreadyCleared: true })).toEqual({ cleanupJobVersionId: "ver_1" })
  expect(soft).toMatchObject({ deletion_status: "cleanup_pending", deletion_mode: "purge" })
  expect(log.some((sql) => sql.startsWith("INSERT INTO jobs"))).toBe(true)

  const live: Entry = { id: "ent_1", tenant: "tenant-a", deleted: false, deletion_status: null, deletion_mode: null, latest_version_id: "ver_1" }
  const liveLog: string[] = []
  expect(await deleteEntryInTransaction(fakeTransaction(live, liveLog), engine, { entryId: "ent_1", mode: "delete", tenantProjectionAlreadyCleared: true })).toEqual({ cleanupJobVersionId: "ver_1" })
  expect(live).toMatchObject({ deleted: true, deletion_status: "cleanup_pending" })
  expect(liveLog.some((sql) => sql.startsWith("INSERT INTO jobs"))).toBe(true)
})

const job = { id: "job_c", tenant: "tenant-a", entry_id: "ent_1", version_id: "ver_1", stage: "cleanup" } as unknown as JobRow

test("cleanup that finds the entry restored meanwhile leaves its derived data alone", async () => {
  const entry: Entry = { id: "ent_1", tenant: "tenant-a", deleted: false, deletion_status: null, deletion_mode: null, latest_version_id: "ver_1" }
  const log: string[] = []
  await cleanupInTransaction(fakeTransaction(entry, log), engine, job)
  expect(log.filter((sql) => sql.startsWith("DELETE"))).toEqual([])
  expect(entry).toMatchObject({ deleted: false, deletion_status: null })
})

test("cleanup on a tombstone still goes on to clear derived data", async () => {
  const entry = tombstone("cleanup_pending")
  const log: string[] = []
  // Retiring memories needs a real engine; this only checks that cleanup started.
  await cleanupInTransaction(fakeTransaction(entry, log), engine, job).catch(() => undefined)
  expect(log.some((sql) => sql.startsWith("UPDATE entries SET deletion_status = 'cleanup_running'"))).toBe(true)
  expect(log.some((sql) => sql.startsWith("DELETE FROM chunks"))).toBe(true)
})
