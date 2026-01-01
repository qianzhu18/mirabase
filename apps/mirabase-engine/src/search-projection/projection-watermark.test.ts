import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"
import { createPgProjectionStore } from "./pg-projection-store.js"
import type { SearchProjectionMutation, SearchProjectionPoint } from "./search-index.js"
import { projectionPointId } from "./search-index.js"

/**
 * Projection fence behavior under real concurrency.
 *
 * The three fence rules pass trivially when run sequentially. They exist for two workers applying different versions of
 * one entry at the same time, which can happen: the `version_id` of a projection job is the work id, so
 * `jobs_active_stage_uq` does not serialize them. The vector index has neither compare-and-set nor transactions, so the
 * fence itself is pinned here on the PostgreSQL projection table.
 *
 * A third connection takes `LOCK TABLE search_projection_entries IN ACCESS EXCLUSIVE MODE`. The connection holding the
 * advisory lock then blocks on the watermark read and the other blocks on the advisory lock; releasing the table lock
 * starts the race. The assertions do not depend on which side wins.
 */

const TENANT = "tenant-projection-fence"
const ENTRY_ID = "ent_fence_race"

let schema: SharedSchema
let dbA: Db
let dbB: Db
/** Holds the table lock that pins both connections. Not bound to a tenant scope (see `openUnscoped`). */
let locker: Db
/**
 * Used for seeding and assertions. Must be separate from `locker`: a scoped connection would commit `locker`'s lock
 * early through its implicit transaction.
 */
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  dbA = await schema.open()
  dbB = await schema.open()
  locker = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
})

function point(sequence: number, sourceVersionId: string, projectionVersion: number): SearchProjectionPoint {
  return {
    pointId: projectionPointId({ tenant: TENANT, entryId: ENTRY_ID, sequence }),
    tenant: TENANT,
    entryId: ENTRY_ID,
    sourceVersionId,
    projectionVersion,
    chunkId: `chk_${sourceVersionId}_${sequence}`,
    sequence,
    text: "正文",
    textHash: "a".repeat(64),
    vector: [0.1],
    vectorHash: "b".repeat(64),
    modelId: "hash:v1",
    chunkArtifactId: `art_chunk_${sourceVersionId}_${sequence}`,
    embeddingArtifactId: `art_embedding_${sourceVersionId}_${sequence}`,
    filter: {
      tier: "knowledge",
      collectionId: null,
      sourceType: "markdown",
      language: "zh",
      tagCollection: null,
      topics: [],
      entryTime: "2026-08-12 00:00:00+00",
    },
    sparseVector: { indices: [1], values: [1] },
  }
}

function upsert(sourceVersionId: string, projectionVersion: number): SearchProjectionMutation {
  return {
    kind: "upsert",
    tenant: TENANT,
    entryId: ENTRY_ID,
    sourceVersionId,
    projectionVersion,
    points: [point(0, sourceVersionId, projectionVersion)],
  }
}

async function raceOnFence<A, B>(work: () => readonly [Promise<A>, Promise<B>]): Promise<readonly [A, B]> {
  const pids = [await backendPidOf(dbA), await backendPidOf(dbB)]
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.exec("LOCK TABLE search_projection_entries IN ACCESS EXCLUSIVE MODE")
  const [first, second] = work()
  const tracked = [trackSettled(first), trackSettled(second)] as const
  await waitUntil("两条连接都停在围栏上", async () =>
    (await lockWaitingPids(poller, pids)).length === pids.length)
  await locker.exec("COMMIT")
  return Promise.all([tracked[0].promise, tracked[1].promise])
}

async function watermark(): Promise<number> {
  const result = await poller.query<{ readonly projection_version: string }>(
    "SELECT projection_version::text FROM search_projection_entries WHERE entry_id = $1",
    [ENTRY_ID],
  )
  return Number(result.rows[0]?.projection_version ?? "0")
}

async function storedSourceVersions(): Promise<readonly string[]> {
  const result = await poller.query<{ readonly source_version_id: string }>(
    "SELECT source_version_id FROM search_projection_points WHERE entry_id = $1 ORDER BY seq",
    [ENTRY_ID],
  )
  return result.rows.map((row) => row.source_version_id)
}

test("the higher version wins when two versions of one entry are applied concurrently", async () => {
  const storeA = createPgProjectionStore(dbA)
  const storeB = createPgProjectionStore(dbB)

  const [low, high] = await raceOnFence(() => [
    storeA.apply(upsert("ver_low", 3)),
    storeB.apply(upsert("ver_high", 5)),
  ])

  // If the lower version runs first, both are applied and the higher one replaces it; if the higher runs first, the
  // lower is rejected. Both outcomes are valid. The lower version's content must never be what remains.
  expect(high).toEqual({ kind: "applied", currentProjectionVersion: 5 })
  expect([
    { kind: "applied", currentProjectionVersion: 3 },
    { kind: "stale", currentProjectionVersion: 5 },
  ]).toContainEqual(low)

  expect(await watermark()).toBe(5)
  expect(await storedSourceVersions()).toEqual(["ver_high"])
})

test("a delete racing a late upsert does not revive content", async () => {
  // After a delete no point remains but the watermark must. The vector index has nowhere to keep it, so it lives in
  // PostgreSQL.
  const storeA = createPgProjectionStore(dbA)
  const storeB = createPgProjectionStore(dbB)
  await storeA.apply(upsert("ver_old", 4))

  const [late, removed] = await raceOnFence(() => [
    storeA.apply(upsert("ver_old", 4)),
    storeB.apply({ kind: "delete", tenant: TENANT, entryId: ENTRY_ID, projectionVersion: 6 }),
  ])

  expect(removed).toEqual({ kind: "applied", currentProjectionVersion: 6 })
  expect([
    { kind: "applied", currentProjectionVersion: 4 },
    { kind: "stale", currentProjectionVersion: 6 },
  ]).toContainEqual(late)

  expect(await watermark()).toBe(6)
  expect(await storedSourceVersions()).toEqual([])
})
