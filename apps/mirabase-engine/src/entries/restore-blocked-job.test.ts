import type { Transaction } from "@mirabase/database"
import { expect, test } from "vitest"
import type { Engine } from "../engine.js"
import { restoreEntryInTransaction } from "./entries.js"

/**
 * An entry whose parse stopped at not_configured is trashed, cleaned up and restored. The restore sets the version back
 * to accepted and enqueues a parse job, but the old not_configured job still occupies `jobs_active_stage_uq`, so the
 * new job would be dropped by ON CONFLICT DO NOTHING unless the old one is retired.
 *
 * Runs without a database: a transaction double that understands only these statements decides inserts the way the
 * unique index would.
 */

type Job = { id: string; version_id: string; stage: string; status: string }

function fakeTransaction(jobs: Job[]): Transaction {
  const entry = {
    id: "ent_1",
    tenant: "tenant-a",
    deleted: true,
    deletion_status: "cleanup_done",
    deletion_mode: "delete",
    latest_version_id: "ver_1",
    // A file entry, not a memory: the forgotten-memory check of `restoreEntryInTransaction` does not apply.
    memory_kind: null,
  }
  const active = new Set(["queued", "running", "not_configured"])
  const query = async (sql: string, params: readonly unknown[] = []) => {
    const text = sql.replace(/\s+/g, " ").trim()
    if (text.startsWith("SELECT mirabase_guard_tenant_lifecycle_write") || text.startsWith("SELECT pg_notify")) return { rows: [] }
    if (text.startsWith("SELECT * FROM entries")) return { rows: [{ ...entry }] }
    if (text.startsWith("UPDATE entries SET deleted = FALSE")) {
      entry.deleted = false
      return { rows: [] }
    }
    if (text.startsWith("SELECT id, current_version_id FROM entries")) return { rows: [] }
    if (text.startsWith("UPDATE versions SET status = 'accepted'")) return { rows: [] }
    if (text.startsWith("UPDATE jobs SET status = 'dead'")) {
      const statuses = text.includes("'not_configured'") ? ["failed", "not_configured"] : ["failed"]
      for (const job of jobs) if (job.version_id === params[0] && statuses.includes(job.status)) job.status = "dead"
      return { rows: [] }
    }
    if (text.startsWith("INSERT INTO jobs")) {
      const [id, , , versionId, stage] = params as [string, string, string, string, string]
      const clash = jobs.some((job) => job.version_id === versionId && job.stage === stage && active.has(job.status))
      if (!clash) jobs.push({ id, version_id: versionId, stage, status: "queued" })
      return { rows: [] }
    }
    throw new Error(`unexpected SQL: ${text}`)
  }
  return { query } as unknown as Transaction
}

const engine = { tenant: "tenant-a", searchIndex: undefined } as unknown as Engine

test("restoring an entry whose parse was blocked as not_configured queues a runnable parse job", async () => {
  const jobs: Job[] = [{ id: "job_old", version_id: "ver_1", stage: "parse", status: "not_configured" }]
  const outcome = await restoreEntryInTransaction(fakeTransaction(jobs), engine, "ent_1")
  expect(outcome).toEqual({ entryId: "ent_1", restored: true, reprocessQueued: true })
  expect(jobs.filter((job) => job.stage === "parse" && job.status === "queued")).toHaveLength(1)
  expect(jobs.find((job) => job.id === "job_old")?.status).toBe("dead")
})

test("an old failed or done job does not block the restore either", async () => {
  for (const status of ["failed", "done"]) {
    const jobs: Job[] = [{ id: "job_old", version_id: "ver_1", stage: "parse", status }]
    await restoreEntryInTransaction(fakeTransaction(jobs), engine, "ent_1")
    expect(jobs.filter((job) => job.stage === "parse" && job.status === "queued"), status).toHaveLength(1)
  }
})
