import { expect, test } from "vitest"

import { bindDbToScope } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { CORE_BASELINE_SQL } from "./core-baseline.js"
import {
  CUE_JOB_ENTRY_INDEX,
  CUE_JOB_STAGE_CHECKSUM,
  CUE_JOB_STAGE_MIGRATION,
  CUE_JOB_STAGE_ROLLBACK_SQL,
  CUE_JOB_STAGE_SQL,
  CUE_JOB_STAGE_VERSION,
} from "./core-cue-job-stage.js"
import { CORE_MIGRATIONS } from "./open-registry.js"
import { migrationChecksum } from "./runner.js"

test("core/3 is the cue job stage, frozen and not declared compatible with an older engine", () => {
  expect(migrationChecksum(CUE_JOB_STAGE_SQL)).toBe(CUE_JOB_STAGE_CHECKSUM)
  expect(CORE_MIGRATIONS[CUE_JOB_STAGE_VERSION - 1]).toBe(CUE_JOB_STAGE_MIGRATION)
  // It rewrites a trigger function and adds a stage an older engine cannot run: an older engine must refuse to serve.
  expect(CUE_JOB_STAGE_MIGRATION.backwardCompatible).toBeUndefined()
})

test("the rollback used by test drills restores the baseline's trigger function, statement for statement", () => {
  const restored = CUE_JOB_STAGE_ROLLBACK_SQL.slice(CUE_JOB_STAGE_ROLLBACK_SQL.indexOf("CREATE OR REPLACE FUNCTION"))
  const body = restored.slice(restored.indexOf("BEGIN"), restored.indexOf("$_$;"))
  expect(body).toContain("'relate', 'classify', 'summarize', 'distill') THEN 1")
  expect(CORE_BASELINE_SQL).toContain(body)
})

test("a cue job is queued in the enrichment class, and an entry has at most one active cue job", async () => {
  const db = await openDb()
  try {
    const admin = bindDbToScope(db, { kind: "all", reason: "cue-job-stage-migration" })
    await admin.exec(`
      INSERT INTO entries (id, tenant, source_type, input_hash, tier, write_intent, memory_confirmed)
        VALUES ('cue-entry', 'cue-tenant', 'account_memory', 'h', 'memory', 'confirm', TRUE);
      INSERT INTO versions (id, entry_id, status) VALUES ('cue-v1', 'cue-entry', 'published'), ('cue-v2', 'cue-entry', 'published');`)
    const insert = (id: string, version: string): Promise<unknown> =>
      admin.query("INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, 'cue-tenant', 'cue-entry', $2, 'cue')", [id, version])

    await insert("cue-job-1", "cue-v1")
    const row = (await admin.query<{ readonly fair_class: number }>("SELECT fair_class FROM jobs WHERE id = 'cue-job-1'")).rows[0]
    expect(row?.fair_class).toBe(1)

    // The unit is the entry: a job for another version of the same entry collides while the first is active.
    await expect(insert("cue-job-2", "cue-v2")).rejects.toThrow(new RegExp(CUE_JOB_ENTRY_INDEX, "u"))
    for (const status of ["running", "not_configured"]) {
      await admin.query("UPDATE jobs SET status = $1 WHERE id = 'cue-job-1'", [status])
      await expect(insert("cue-job-2", "cue-v2")).rejects.toThrow(new RegExp(CUE_JOB_ENTRY_INDEX, "u"))
    }
    await admin.query("UPDATE jobs SET status = 'done' WHERE id = 'cue-job-1'")
    await insert("cue-job-2", "cue-v2")
  } finally {
    await db.close()
  }
}, 120_000)
