import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { bindDbToScope } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { jobClassOf, type JobClassCapture } from "./job-class.js"
import { JOB_STAGES } from "./types.js"

// `jobClassOf` mirrors the trigger `assign_job_fair_rank` (migration 0126); this reconciles the two against the real
// trigger, for every stage and several kinds of original.

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

const CAPTURES: readonly (JobClassCapture | undefined)[] = [
  undefined,
  { mime: "text/markdown", filename: "notes.md" },
  { mime: "image/png", filename: "scan.png" },
  { mime: "image/svg+xml", filename: "logo.svg" },
  { mime: "AUDIO/MPEG", filename: "call" },
  { mime: "video/mp4", filename: "demo.mp4" },
  { mime: "application/octet-stream", filename: "Voice.M4A" },
  { mime: "application/pdf", filename: "report.pdf" },
  { mime: null, filename: "photo.HEIC" },
]

test("jobClassOf matches the fair_class written by the trigger for every stage and original", async () => {
  const admin = bindDbToScope(db, { kind: "all", reason: "job-class-parity" })
  await admin.exec(`
    INSERT INTO collections (id, tenant, name) VALUES ('jc-space', 'jc-tenant', 'jc');
    INSERT INTO entries (id, tenant, collection_id, source_type, input_hash, tier, write_intent)
      VALUES ('jc-entry', 'jc-tenant', 'jc-space', 'file', 'h', 'knowledge', 'append');`)
  let checked = 0
  for (const [index, capture] of CAPTURES.entries()) {
    const version = `jc-v-${index}`
    await admin.query("INSERT INTO versions (id, entry_id, status) VALUES ($1, 'jc-entry', 'accepted')", [version])
    if (capture !== undefined) {
      await admin.query(
        "INSERT INTO captures (id, version_id, kind, l0_path, meta) VALUES ($1, $2, 'file', 'l0/jc', $3::jsonb)",
        [`jc-cap-${index}`, version, JSON.stringify({ mime: capture.mime, filename: capture.filename })],
      )
    }
    for (const stage of JOB_STAGES) {
      const id = `jc-${index}-${stage}`
      await admin.query(
        "INSERT INTO jobs (id, tenant, entry_id, version_id, stage) VALUES ($1, 'jc-tenant', 'jc-entry', $2, $3)",
        [id, version, stage],
      )
      const row = (await admin.query<{ fair_class: number }>("SELECT fair_class FROM jobs WHERE id = $1", [id])).rows[0]
      expect({ stage, capture, fair_class: row?.fair_class }).toEqual({ stage, capture, fair_class: jobClassOf(stage, capture) })
      // Only one active job per version and stage is allowed (`jobs_active_stage_uq`), so each job is closed after the
      // check.
      await admin.query("UPDATE jobs SET status = 'done' WHERE id = $1", [id])
      checked += 1
    }
  }
  expect(checked).toBe(CAPTURES.length * JOB_STAGES.length)
})
