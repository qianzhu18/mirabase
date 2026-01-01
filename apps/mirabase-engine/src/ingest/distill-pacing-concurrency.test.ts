import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEntry } from "../entries/entries.js"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import {
  backendPidOf,
  createLatch,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { scheduleEntryDistillation } from "./stage-distill.js"

// Interleaving, without sleeping: A enqueues the first distill job and keeps its transaction open; B then enqueues the
// second. B must block on the tenant's pacing lock until A commits, so that it reads A's job as the latest.

const SPACING_SECONDS = 60

let schema: SharedSchema
let l0Dir: string
let engine: Engine
let dbA: Db
let dbB: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-distill-pacing-"))
  engine = await createEngine({
    dataDir: schema.dataDir,
    l0Dir,
    env: { MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none" },
  })
  schema.track(engine.db)
  dbA = await schema.open()
  dbB = await schema.open()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

async function note(content: string, key: string): Promise<{ readonly tenant: string; readonly entryId: string; readonly versionId: string }> {
  const receipt = await createEntry(
    engine,
    {
      input: { kind: "content", content },
      source: { source_type: "note", tier: "knowledge" },
      options: { dedupe: false },
      idempotency_key: key,
    },
    KNOWLEDGE_APPEND_AUTHORIZATION,
  )
  const row = await engine.db.query<{ readonly tenant: string }>("SELECT tenant FROM entries WHERE id = $1", [receipt.entry_id])
  return { tenant: row.rows[0]!.tenant, entryId: receipt.entry_id, versionId: receipt.version_id }
}

test("two transactions enqueueing distillation for one tenant at once still space the second one interval after the first", async () => {
  const first = await note("周六上午把备份磁带搬去了北郊仓库", "pacing-1")
  const second = await note("下周一核对恢复手册的第三步", "pacing-2")
  const pidB = await backendPidOf(dbB)

  const firstScheduled = createLatch()
  const releaseFirst = createLatch()
  const a = trackSettled(dbA.transaction(async (tx) => {
    await scheduleEntryDistillation(tx, { ...first, delaySeconds: 0, spacingSeconds: SPACING_SECONDS })
    firstScheduled.release()
    await releaseFirst.wait
  }))
  await firstScheduled.wait
  const b = trackSettled(dbB.transaction((tx) =>
    scheduleEntryDistillation(tx, { ...second, delaySeconds: 0, spacingSeconds: SPACING_SECONDS }),
  ))
  // B has either finished or is waiting on the lock; both mean it has reached the read of the latest value.
  await waitUntil("B scheduled or waiting on the pacing lock", async () =>
    b.settled() || (await lockWaitingPids(poller, [pidB])).includes(pidB),
  )
  releaseFirst.release()
  await Promise.all([a.promise, b.promise])

  const queued = await poller.query<{ readonly entry_id: string; readonly offset_seconds: number }>(
    `SELECT entry_id, extract(epoch FROM run_after - (SELECT min(run_after) FROM jobs
                WHERE stage = 'distill' AND status = 'queued'))::float8 AS offset_seconds
       FROM jobs WHERE stage = 'distill' AND status = 'queued'
      ORDER BY run_after, entry_id`,
  )
  expect(queued.rows.map((row) => row.entry_id)).toEqual([first.entryId, second.entryId])
  expect(queued.rows[1]!.offset_seconds).toBeGreaterThanOrEqual(SPACING_SECONDS - 1)
})
