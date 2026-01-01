import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import {
  ensureEntities,
  recordResolutionAssertion,
  type ResolutionAssertionInput,
} from "./entity-identity.js"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  waitUntil,
  type SharedSchema,
} from "../testing/concurrency.js"

// The occurrence number in an assertion id comes from `count(*)` (`entity-identity.ts`): the same pair and method can
// be published again after a revert, and the number tells the publications apart.
//
// Under concurrency `count(*)` is check-then-insert: two connections each read 0 and compute the same id, and the
// second commit hits the primary key. The interleaving here is deterministic: A's transaction inserts and pauses before
// commit, so B's INSERT blocks on A's uncommitted primary-key index entry.

const TENANT = "tenant-race"

let schema: SharedSchema
let dbA: Db
let dbB: Db
let poller: Db
let subjectEntityId: string
let objectEntityId: string
let evidenceMentionId: string

beforeEach(async () => {
  schema = await openSharedSchema()
  dbA = await schema.open()
  dbB = await schema.open()
  poller = await schema.open()

  await dbA.query(
    `INSERT INTO entries (id, tenant, input_hash, write_intent) VALUES ('ent_src', $1, $2, 'append')`,
    [TENANT, "a".repeat(64)],
  )
  await dbA.query(
    `INSERT INTO observations (id, tenant, entry_id, extraction_activity)
     VALUES ('obs_src', $1, 'ent_src', 'race-test')`,
    [TENANT],
  )
  const ensured = await dbA.transaction((tx) =>
    ensureEntities(
      tx,
      TENANT,
      [
        { entityType: "person", name: "MiraBase", observationId: "obs_src" },
        { entityType: "person", name: "mirabase 2.0", observationId: "obs_src" },
      ],
      "race-test",
    ))
  const [subject, object] = ensured
  if (subject === undefined || object === undefined) throw new Error("fixture: expected two entities")
  subjectEntityId = subject.entityId
  objectEntityId = object.entityId
  evidenceMentionId = subject.mentionId
})

afterEach(async () => {
  await schema.dispose()
})

test("concurrent publications of the same assertion for one entity pair are both stored without a primary-key conflict", async () => {
  const input: ResolutionAssertionInput = {
    kind: "same_as",
    subjectEntityId,
    objectEntityId,
    method: "manual",
    methodVersion: "v1",
    evidenceMentionIds: [evidenceMentionId],
  }
  const pidB = await backendPidOf(dbB)

  let releaseA = (): void => undefined
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve
  })
  let signalInserted = (): void => undefined
  const inserted = new Promise<void>((resolve) => {
    signalInserted = resolve
  })

  let idA: string | undefined
  const a = trackSettled(
    dbA.transaction(async (tx) => {
      idA = await recordResolutionAssertion(tx, TENANT, input)
      signalInserted()
      // Pause before commit: B now publishes the same assertion inside a real concurrency window.
      await gateA
    }),
  )
  await inserted

  const b = trackSettled(dbB.transaction((tx) => recordResolutionAssertion(tx, TENANT, input)))
  await waitUntil("B 进入锁等待", async () => (await lockWaitingPids(poller, [pidB])).length === 1)

  releaseA()
  await a.promise
  const idB = await b.promise

  expect(idA).toBeDefined()
  expect(idB).not.toBe(idA)
  const rows = await poller.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM resolution_assertions WHERE tenant = $1",
    [TENANT],
  )
  expect(rows.rows[0]?.count).toBe(2)
})
