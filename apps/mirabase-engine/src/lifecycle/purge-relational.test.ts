import { beforeEach, expect, test, vi } from "vitest"

import type { Transaction } from "@mirabase/database"

import { acquireAdvisoryXactLock, tryAcquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Engine } from "../engine.js"
import { ContendedRetryError } from "../processing-contracts.js"
import { scheduleProjectionRestore } from "../search-projection/refresh.js"
import { completeRelationalPurge, PURGE_LOCK_WAIT_MS } from "./purge-relational.js"

// Unit coverage without a database: the real `completeRelationalPurge` runs against a fake transaction that records
// SQL. Residue against a real database is asserted in lifecycle-purge-residue.test.ts.

vi.mock("../db/advisory-lock.js", () => ({
  acquireAdvisoryXactLock: vi.fn(async () => undefined),
  tryAcquireAdvisoryXactLock: vi.fn(async () => true),
}))
vi.mock("../db/tenant-lifecycle-fence.js", () => ({ guardTenantLifecycleWrite: vi.fn(async () => undefined) }))
vi.mock("../search-projection/refresh.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../search-projection/refresh.js")>(),
  scheduleProjectionRestore: vi.fn(async () => undefined),
}))

type Statement = { readonly sql: string; readonly params: readonly unknown[] }

function fakeEngine(statements: Statement[]): Engine {
  const tx = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      statements.push({ sql, params })
      if (sql === "SELECT current_schema() AS name") return { rows: [{ name: "purge_test_namespace" }] }
      if (sql.includes("SELECT phase FROM lifecycle_purges")) return { rows: [{ phase: "prepared" }] }
      if (sql.includes("WHERE superseded_by = $1 RETURNING id")) return { rows: [{ id: "ent_older" }] }
      return { rows: [] }
    },
  } as unknown as Transaction
  return {
    // The worker uses a process-wide engine whose tenant is not the tenant of the purged entry.
    tenant: "process-default",
    env: {},
    db: { transaction: async <T>(work: (inner: Transaction) => Promise<T>) => work(tx) },
  } as unknown as Engine
}

const PURGE = { id: "lpg_1", tenant: "tenant-customer", entryId: "ent_purged" }

beforeEach(() => {
  vi.mocked(acquireAdvisoryXactLock).mockClear()
  vi.mocked(tryAcquireAdvisoryXactLock).mockReset()
  vi.mocked(tryAcquireAdvisoryXactLock).mockResolvedValue(true)
  vi.mocked(scheduleProjectionRestore).mockClear()
})

test("the projection of a superseded entry is restored under purge.tenant, not the worker's engine.tenant", async () => {
  await completeRelationalPurge(fakeEngine([]), PURGE)

  expect(scheduleProjectionRestore).toHaveBeenCalledTimes(1)
  expect(vi.mocked(scheduleProjectionRestore).mock.calls[0]?.[1].tenant).toBe("tenant-customer")
  expect(vi.mocked(scheduleProjectionRestore).mock.calls[0]?.[2]).toEqual({
    tenant: "tenant-customer",
    entryIds: ["ent_older"],
  })
  expect(vi.mocked(tryAcquireAdvisoryXactLock).mock.calls[0]?.[1]).toEqual([
    "lifecycle-purge", "purge_test_namespace", "tenant-customer",
  ])
})

// Only background jobs wait for the lock. Request paths pass no wait: one try-lock, 409 at once on contention, and no
// additional statement.
const LOCK_TIMEOUT_STATEMENT = /lock_timeout/u

test("without a wait the lock is tried once, lock_timeout is untouched and contention is a plain 409", async () => {
  const statements: Statement[] = []
  await completeRelationalPurge(fakeEngine(statements), PURGE)
  expect(tryAcquireAdvisoryXactLock).toHaveBeenCalledTimes(1)
  expect(acquireAdvisoryXactLock).not.toHaveBeenCalled()
  expect(statements.filter((statement) => LOCK_TIMEOUT_STATEMENT.test(statement.sql))).toEqual([])
  expect(statements[0]?.sql).toBe("SELECT current_schema() AS name")
  expect(statements[1]?.sql).toContain("SELECT phase FROM lifecycle_purges")

  vi.mocked(tryAcquireAdvisoryXactLock).mockResolvedValue(false)
  const busy: Statement[] = []
  const refused = completeRelationalPurge(fakeEngine(busy), PURGE)
  await expect(refused).rejects.toMatchObject({
    code: "operation_in_progress", status: 409, retryable: true,
    message: "tenant lifecycle purge is already in progress",
  })
  await expect(refused).rejects.not.toBeInstanceOf(ContendedRetryError)
  expect(busy.map((statement) => statement.sql)).toEqual(["SELECT current_schema() AS name"])
  for (const zero of [0, -1]) {
    await expect(completeRelationalPurge(fakeEngine([]), PURGE, { lockWaitMs: zero })).rejects.toMatchObject({ code: "operation_in_progress", status: 409 })
  }
  expect(acquireAdvisoryXactLock).not.toHaveBeenCalled()
})

test("a background job with a wait queues for the lock and restores lock_timeout afterwards", async () => {
  const statements: Statement[] = []
  await completeRelationalPurge(fakeEngine(statements), PURGE, { lockWaitMs: PURGE_LOCK_WAIT_MS })
  expect(acquireAdvisoryXactLock).toHaveBeenCalledTimes(1)
  expect(tryAcquireAdvisoryXactLock).not.toHaveBeenCalled()
  const timeouts = statements.filter((statement) => LOCK_TIMEOUT_STATEMENT.test(statement.sql))
  expect(timeouts.map((statement) => statement.params)).toEqual([[], ["15000ms"], ["0"]])
})

test("purge erases the entry's title, file name, correction reason and checksum from upload_ledger", async () => {
  const statements: Statement[] = []
  await completeRelationalPurge(fakeEngine(statements), PURGE)

  const scrub = statements.find((statement) => /UPDATE\s+upload_ledger/.test(statement.sql))
  expect(scrub).toBeDefined()
  const sql = scrub?.sql ?? ""
  for (const column of ["title", "file_name", "correction_reason", "checksum_sha256"]) {
    expect(sql).toMatch(new RegExp(`\\b${column}\\s*=`))
  }
  // Covers uploads that created the entry (`entry_id`) and uploads appended, replaced or corrected onto it
  // (`target_entry_id`).
  expect(sql).toMatch(/entry_id\s*=\s*\$2/)
  expect(sql).toMatch(/target_entry_id\s*=\s*\$2/)
  expect(scrub?.params).toEqual(["tenant-customer", "ent_purged"])
})
