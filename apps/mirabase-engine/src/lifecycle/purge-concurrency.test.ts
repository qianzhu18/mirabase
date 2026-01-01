import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import type { Db } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { ensureEntities } from "../consolidation/entity-identity.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { ContendedRetryError } from "../processing-contracts.js"
import { completeRelationalPurge, PURGE_LOCK_WAIT_MS } from "./purge-relational.js"

// The relational part of a purge spans about 25 tables and includes tenant-wide statements (reclaiming entities with no
// mentions) and a pair of `entries` row locks without a fixed order. Under real concurrency these can leave a person's
// name behind after a purge, or deadlock two purges.
//
// The interleaving is made deterministic by a third connection that pins, with `SELECT … FOR UPDATE`, a row the later
// part of the purge must write. The purge stops on that row, which `pg_stat_activity` confirms before the test
// proceeds.

const TENANT = "tenant-purge-race"

let schema: SharedSchema
let l0Dir: string
let engineA: Engine
let engineB: Engine
let locker: Db
/**
 * Connection for seeding and assertions. Separate from `locker`: another statement inside the transaction `locker`
 * holds open would release the lock early through an implicit COMMIT.
 */
let seeder: Db
let poller: Db

async function createPurgeEngine(): Promise<Engine> {
  const engine = await createEngine(
    { dataDir: schema.dataDir, l0Dir, env: {} },
    {
      tenant: TENANT,
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: createNoopAnswerProvider(),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve(""),
        downloadImage: () => Promise.resolve(undefined),
      },
    },
  )
  schema.track(engine.db)
  return engine
}

async function insertEntry(id: string, supersededBy: string | null): Promise<void> {
  await seeder.query(
    `INSERT INTO entries (id, tenant, input_hash, write_intent, deleted, superseded_by)
     VALUES ($1, $2, $3, 'append', TRUE, $4)`,
    [id, TENANT, "a".repeat(64), supersededBy],
  )
}

async function insertPurge(id: string, entryId: string): Promise<void> {
  await seeder.query(
    "INSERT INTO lifecycle_purges (id, tenant, entry_id, phase) VALUES ($1, $2, $3, 'prepared')",
    [id, TENANT, entryId],
  )
}

async function pinEntryRow(id: string): Promise<() => Promise<void>> {
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.query("SELECT id FROM entries WHERE id = $1 FOR UPDATE", [id])
  return async () => {
    await locker.exec("COMMIT")
  }
}

beforeEach(async () => {
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-purge-race-l0-"))
  engineA = await createPurgeEngine()
  engineB = await createPurgeEngine()
  locker = await schema.openUnscoped()
  seeder = await schema.open()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("two concurrent purges do not both keep an entity they both mention", async () => {
  await insertEntry("ent_1", null)
  await insertEntry("ent_2", null)
  for (const [observationId, entryId] of [["obs_1", "ent_1"], ["obs_2", "ent_2"]] as const) {
    await seeder.query(
      `INSERT INTO observations (id, tenant, entry_id, extraction_activity)
       VALUES ($1, $2, $3, 'purge-race')`,
      [observationId, TENANT, entryId],
    )
  }
  // Two entries each mention the same person. Purging either one keeps the entity, because the other still provides
  // evidence; after both are purged it must be gone, since the name itself is personal content.
  await seeder.transaction((tx) =>
    ensureEntities(
      tx,
      TENANT,
      [
        { entityType: "person", name: "Priya", observationId: "obs_1" },
        { entityType: "person", name: "Priya", observationId: "obs_2" },
      ],
      "purge-race",
    ))
  await insertPurge("purge_1", "ent_1")
  await insertPurge("purge_2", "ent_2")

  const pidA = await backendPidOf(engineA.db)
  const release = await pinEntryRow("ent_1")

  const a = trackSettled(completeRelationalPurge(engineA, { id: "purge_1", tenant: TENANT, entryId: "ent_1" }))
  await waitUntil("purge_1 停在 ent_1 的墓碑化上", async () =>
    (await lockWaitingPids(poller, [pidA])).length === 1)

  // The second purge waits for the lock up to the limit (300 ms here) and is then handed back as retryable, without
  // using a job attempt.
  const b = trackSettled(completeRelationalPurge(engineB, { id: "purge_2", tenant: TENANT, entryId: "ent_2" }, { lockWaitMs: 300 }))
  await waitUntil("purge_2 等锁到上限后交回", () => Promise.resolve(b.settled()))
  await expect(b.promise).rejects.toBeInstanceOf(ContendedRetryError)
  await expect(b.promise).rejects.toMatchObject({
    code: "operation_in_progress",
    status: 409,
    retryable: true,
  })

  await release()
  await a.promise
  await completeRelationalPurge(engineB, { id: "purge_2", tenant: TENANT, entryId: "ent_2" })

  const entities = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM canonical_entities WHERE tenant = $1",
    [TENANT],
  )
  const mentions = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM entity_mentions WHERE tenant = $1",
    [TENANT],
  )
  expect(mentions.rows[0]?.count).toBe(0)
  expect(entities.rows[0]?.count).toBe(0)
})

test("two purges with overlapping entries row lock order do not deadlock", async () => {
  // A mutually superseding pair is realistic: relate filters only on `created_at <=` and `superseded_by IS NULL`, so
  // two entries with the same created_at can mark each other under concurrency, and lifecycle/import.ts restores
  // `superseded_by` as is.
  //
  // Insertion order matters: ent_x must precede ent_1 so that purge_3, scanning `superseded_by = 'ent_3'`, hits the
  // pinned ent_x first and stops while holding ent_3 but not yet ent_1.
  await insertEntry("ent_x", "ent_3")
  await insertEntry("ent_1", "ent_3")
  await insertEntry("ent_3", "ent_1")
  await insertPurge("purge_1", "ent_1")
  await insertPurge("purge_3", "ent_3")

  const pidB = await backendPidOf(engineB.db)
  const release = await pinEntryRow("ent_x")

  const b = trackSettled(completeRelationalPurge(engineB, { id: "purge_3", tenant: TENANT, entryId: "ent_3" }))
  await waitUntil("purge_3 握着 ent_3、停在 ent_x 上", async () =>
    (await lockWaitingPids(poller, [pidB])).length === 1)

  const a = trackSettled(completeRelationalPurge(engineA, { id: "purge_1", tenant: TENANT, entryId: "ent_1" }, { lockWaitMs: 300 }))
  await waitUntil("purge_1 等锁到上限后交回", () => Promise.resolve(a.settled()))
  await expect(a.promise).rejects.toMatchObject({
    code: "operation_in_progress",
    status: 409,
    retryable: true,
  })

  // After the release purge_3 finishes first and a job retry then runs purge_1. The waiting side holds no row lock, so
  // there is no cycle.
  await release()
  await b.promise
  await completeRelationalPurge(engineA, { id: "purge_1", tenant: TENANT, entryId: "ent_1" })
  const phases = await poller.query<{ readonly id: string; readonly phase: string }>(
    "SELECT id, phase FROM lifecycle_purges WHERE tenant = $1 ORDER BY id",
    [TENANT],
  )
  expect(phases.rows).toEqual([
    { id: "purge_1", phase: "relational_completed" },
    { id: "purge_3", phase: "relational_completed" },
  ])
})

test("a second purge waits for the lock and completes after the first without an error", async () => {
  await insertEntry("ent_1", null)
  await insertEntry("ent_2", null)
  await insertPurge("purge_1", "ent_1")
  await insertPurge("purge_2", "ent_2")

  const pidA = await backendPidOf(engineA.db)
  const pidB = await backendPidOf(engineB.db)
  const release = await pinEntryRow("ent_1")
  const a = trackSettled(completeRelationalPurge(engineA, { id: "purge_1", tenant: TENANT, entryId: "ent_1" }))
  await waitUntil("purge_1 握着租户锁、停在 ent_1 上", async () => (await lockWaitingPids(poller, [pidA])).length === 1)
  const b = trackSettled(completeRelationalPurge(engineB, { id: "purge_2", tenant: TENANT, entryId: "ent_2" }, { lockWaitMs: PURGE_LOCK_WAIT_MS }))
  await waitUntil("purge_2 在等租户锁", async () => (await lockWaitingPids(poller, [pidB])).length === 1)
  expect(b.settled()).toBe(false)

  await release()
  await a.promise
  await b.promise
  const phases = await poller.query<{ readonly id: string; readonly phase: string }>(
    "SELECT id, phase FROM lifecycle_purges WHERE tenant = $1 ORDER BY id",
    [TENANT],
  )
  expect(phases.rows).toEqual([
    { id: "purge_1", phase: "relational_completed" },
    { id: "purge_2", phase: "relational_completed" },
  ])
})

test("the request path does not wait: 409 at once while another purge of the tenant runs, success afterwards", async () => {
  await insertEntry("ent_1", null)
  await insertEntry("ent_2", null)
  await insertPurge("purge_1", "ent_1")
  await insertPurge("purge_2", "ent_2")

  const pidA = await backendPidOf(engineA.db)
  const pidB = await backendPidOf(engineB.db)
  const release = await pinEntryRow("ent_1")
  const a = trackSettled(completeRelationalPurge(engineA, { id: "purge_1", tenant: TENANT, entryId: "ent_1" }))
  await waitUntil("purge_1 握着租户锁、停在 ent_1 上", async () => (await lockWaitingPids(poller, [pidA])).length === 1)

  const startedAt = Date.now()
  const b = completeRelationalPurge(engineB, { id: "purge_2", tenant: TENANT, entryId: "ent_2" })
  await expect(b).rejects.toMatchObject({
    code: "operation_in_progress", status: 409, retryable: true,
    message: "tenant lifecycle purge is already in progress",
  })
  await expect(b).rejects.not.toBeInstanceOf(ContendedRetryError)
  expect(Date.now() - startedAt).toBeLessThan(2_000)
  expect(await lockWaitingPids(poller, [pidB])).toEqual([])

  await release()
  await a.promise
  await completeRelationalPurge(engineB, { id: "purge_2", tenant: TENANT, entryId: "ent_2" })
  const phases = await poller.query<{ readonly id: string; readonly phase: string }>(
    "SELECT id, phase FROM lifecycle_purges WHERE tenant = $1 ORDER BY id",
    [TENANT],
  )
  expect(phases.rows).toEqual([
    { id: "purge_1", phase: "relational_completed" },
    { id: "purge_2", phase: "relational_completed" },
  ])
})
