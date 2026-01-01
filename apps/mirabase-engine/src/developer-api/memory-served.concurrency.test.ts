import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { recordServedFacts } from "../dreaming/served.js"
import { backendPidOf, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema } from "../testing/concurrency.js"
import { createApiKeyFixture, type ApiKeyFixture } from "./api-key-test-support.js"
import { dreamingFixtureOptions, factIdOf, openDreamWorld, writeAndDistill, TREE_TENANT } from "./dreams-test-support.js"

// Concurrent served writes: two multi-row upserts on the same ids in opposite caller order. Writes take row locks in
// ascending id order, so they queue and never deadlock.
// A third connection holds the middle row; polling `pg_stat_activity` confirms both writes wait on a lock before it is
// released.

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let holder: Db
let poller: Db
let ids: readonly string[]

beforeEach(async () => {
  schema = await openSharedSchema()
  first = await createApiKeyFixture(dreamingFixtureOptions(schema.dataDir))
  second = await createApiKeyFixture({ ...dreamingFixtureOptions(schema.dataDir), provision: false })
  const world = await openDreamWorld(first)
  const one = await writeAndDistill(world, "/notes/one.md", "第一件事", "第二件事")
  const two = await writeAndDistill(world, "/notes/two.md", "第三件事", "第四件事")
  ids = [
    await factIdOf(world, one, "做过：第一件事"),
    await factIdOf(world, one, "要做：第二件事"),
    await factIdOf(world, two, "做过：第三件事"),
  ].toSorted()
  holder = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

async function counts(): Promise<readonly number[]> {
  const rows = await first.admin.query<{ fact_id: string; served_count: string }>(
    "SELECT fact_id, served_count::text FROM memory_served WHERE fact_id = ANY($1::text[]) ORDER BY fact_id", [[...ids]],
  )
  return rows.rows.map((row) => Number(row.served_count))
}

test("two served writes on the same ids in opposite order queue without deadlock and each adds 1", async () => {
  expect(await recordServedFacts(first.engine.db, TREE_TENANT, ids)).toBe(3)
  expect(await counts()).toEqual([1, 1, 1])
  const firstPid = await backendPidOf(first.engine.db)
  const secondPid = await backendPidOf(second.engine.db)

  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT fact_id FROM memory_served WHERE fact_id = $1 FOR UPDATE", [ids[1]])
  const forward = trackSettled(recordServedFacts(first.engine.db, TREE_TENANT, [...ids]))
  const backward = trackSettled(recordServedFacts(second.engine.db, TREE_TENANT, [...ids].toReversed()))
  // Both wait on a lock: one on the middle row, the other on the first row that the first write already holds.
  await waitUntil("both served writes wait on a row lock", async () => (await lockWaitingPids(poller, [firstPid, secondPid])).length === 2)
  expect(forward.settled() || backward.settled()).toBe(false)
  await holder.exec("COMMIT")

  expect(await Promise.all([forward.promise, backward.promise])).toEqual([3, 3])
  expect(await counts()).toEqual([3, 3, 3])
})
