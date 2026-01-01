import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { chargeSpaceUsage } from "../cloud-api/usage-counters.js"
import {
  backendPidOf, createLatch, lockWaitingPids, openSharedSchema, trackSettled, waitUntil, type SharedSchema,
} from "../testing/concurrency.js"
import { resolveDeveloperLimits } from "./config.js"

// Quota at the Space level must not be overcharged. The interleaving of the two transactions is confirmed through
// `pg_stat_activity`: the first commits only after the second really waits on the row lock. No sleeping.

const TENANT = "tenant-race"
const SPACE = "space-race"
const LIMITS = { ...resolveDeveloperLimits({}), spaceWritesPerMonth: 3 }

let schema: SharedSchema
let first: Db
let second: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  ;[first, second, poller] = [await schema.open(), await schema.open(), await schema.open()]
  await first.query("INSERT INTO collections (id, tenant, name) VALUES ($1, $2, 'race')", [SPACE, TENANT])
})

afterEach(async () => { await schema.dispose() })

const charge = (db: Db, amount: number, afterCharge: () => Promise<void> = async () => undefined): Promise<void> =>
  db.transaction(async (tx) => {
    await chargeSpaceUsage(tx, LIMITS, { tenantId: TENANT, spaceId: SPACE, metric: "writes", amount })
    await afterCharge()
  })

async function used(): Promise<readonly { readonly used: number }[]> {
  return (await poller.query<{ used: number }>("SELECT used FROM api_usage_counters")).rows
}

/**
 * The first transaction charges without committing and the second queues behind it. `finish` decides how the first one
 * ends.
 */
async function interleave(amounts: readonly [number, number], finish: "commit" | "rollback") {
  const charged = createLatch()
  const hold = createLatch()
  const holder = charge(first, amounts[0], async () => {
    charged.release()
    await hold.wait
    if (finish === "rollback") throw new Error("first write failed")
  })
  await charged.wait
  const pid = await backendPidOf(second)
  const contender = trackSettled(charge(second, amounts[1]))
  await waitUntil("第二个扣减停在第一个的行锁上", async () => (await lockWaitingPids(poller, [pid])).length === 1)
  expect(contender.settled()).toBe(false)
  hold.release()
  await holder.catch((error: unknown) => {
    if (finish === "commit") throw error
  })
  return contender.promise
}

test.each([
  ["这个月的第一次扣减，两边都在插入", false],
  ["计数行已经存在", true],
])("after the first commits, the second checks the latest value and does not overcharge: %s", async (_name, seeded) => {
  if (seeded) await charge(first, 1)
  await expect(interleave([seeded ? 1 : 2, 2], "commit")).rejects.toMatchObject({ code: "quota_exceeded", status: 429 })
  expect(await used()).toEqual([{ used: 2 }])
})

test("after the first rolls back, its allowance goes to the second", async () => {
  await interleave([3, 3], "rollback")
  expect(await used()).toEqual([{ used: 3 }])
})

test("when the allowance covers both, both charges succeed and none is lost", async () => {
  await interleave([1, 2], "commit")
  expect(await used()).toEqual([{ used: 3 }])
})
