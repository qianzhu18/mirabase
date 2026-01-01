import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { createEngine } from "../engine.js"
import { createTag } from "../organization/organization.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"

// Get-or-create in `createTag` under concurrency. `user_tags` has `UNIQUE (tenant, name)`, so two requests that both
// find no tag and both insert must not surface a raw 23505.
//
// The interleaving is pinned with `LOCK TABLE user_tags IN EXCLUSIVE MODE`, which does not block ACCESS SHARE: both
// sides read that the tag is missing and then stop on their INSERT.

const TAG_NAME = "并发建的同名标签"

let schema: SharedSchema
let l0Dir: string
let engineA: Engine
let engineB: Engine
let locker: Db
let poller: Db

async function createConcurrentEngine(): Promise<Engine> {
  const engine = await createEngine({
    dataDir: schema.dataDir,
    l0Dir,
    env: { MIRABASE_EMBEDDING: "hash", MIRABASE_RERANK: "none" },
  })
  schema.track(engine.db)
  return engine
}

beforeEach(async () => {
  schema = await openSharedSchema()
  l0Dir = mkdtempSync(join(tmpdir(), "mirabase-tag-race-l0-"))
  engineA = await createConcurrentEngine()
  engineB = await createConcurrentEngine()
  locker = await schema.openUnscoped()
  poller = await schema.open()
})

afterEach(async () => {
  await schema.dispose()
  rmSync(l0Dir, { recursive: true, force: true })
})

test("concurrent creation of the same tag name returns one tag to both callers instead of a unique violation", async () => {
  const pids = [await backendPidOf(engineA.db), await backendPidOf(engineB.db)]
  await locker.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await locker.exec("LOCK TABLE user_tags IN EXCLUSIVE MODE")

  const a = trackSettled(createTag(engineA, TAG_NAME))
  const b = trackSettled(createTag(engineB, TAG_NAME))
  await waitUntil("两条创建都进入锁等待", async () =>
    (await lockWaitingPids(poller, pids)).length === pids.length)

  await locker.exec("COMMIT")
  const results = await Promise.allSettled([a.promise, b.promise])

  const rejected = results.filter((result) => result.status === "rejected")
  expect(rejected.map((result) => String(result.reason))).toEqual([])
  const tags = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
  expect(tags[0]?.id).toBe(tags[1]?.id)
  expect(tags.map((tag) => tag.name)).toEqual([TAG_NAME, TAG_NAME])

  const rows = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM user_tags WHERE name = $1",
    [TAG_NAME],
  )
  expect(rows.rows[0]?.count).toBe(1)
})
