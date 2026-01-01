import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "../db/db.js"
import { TENANT_TEARDOWN_GUC } from "@mirabase/database"
import {
  backendPidOf,
  lockWaitingPids,
  openSharedSchema,
  trackSettled,
  type SharedSchema,
  waitUntil,
} from "../testing/concurrency.js"
import { sweepExpiredProviderCallEvents } from "./provider-call-events.js"

// Retention must not lock expired ledger rows before the DELETE trigger takes the shared tenant lifecycle fence: tenant
// deletion takes the exclusive fence first and then deletes ledger rows, so the two would deadlock. Retention passes
// the fence per tenant first and skips tenants in deletion.

let schema: SharedSchema
let deleter: Db
let sweeper: Db
let poller: Db

beforeEach(async () => {
  schema = await openSharedSchema()
  deleter = await schema.openUnscoped()
  sweeper = await schema.open()
  poller = await schema.open()
  const seed = await schema.openUnscoped()
  await seed.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await seed.query(
    `INSERT INTO provider_call_events (id, tenant, stage, provider, model, outcome, created_at)
     VALUES ('pce_old_deleting', 'tenant-gone', 'answer', 'dashscope', 'qwen-flash', 'ok', now() - interval '500 days'),
            ('pce_old_keep', 'tenant-keep', 'answer', 'dashscope', 'qwen-flash', 'ok', now() - interval '500 days'),
            ('pce_old_none', NULL, 'answer', 'dashscope', 'qwen-flash', 'ok', now() - interval '500 days')`,
  )
  await seed.exec("COMMIT")
})

afterEach(async () => {
  await schema.dispose()
})

test("retention and tenant deletion run concurrently without deadlock and both complete", async () => {
  await deleter.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await deleter.query(
    "INSERT INTO tenant_lifecycle_state (tenant, state) VALUES ('tenant-gone', 'active') ON CONFLICT (tenant) DO NOTHING",
  )
  await deleter.query("SELECT state FROM tenant_lifecycle_state WHERE tenant = 'tenant-gone' FOR UPDATE")
  await deleter.query("UPDATE tenant_lifecycle_state SET state = 'deleting' WHERE tenant = 'tenant-gone'")
  await deleter.query("SELECT set_config($1, 'tenant-gone', TRUE)", [TENANT_TEARDOWN_GUC])

  const pid = await backendPidOf(sweeper)
  const sweep = trackSettled(sweepExpiredProviderCallEvents(sweeper))
  await waitUntil("留存清理跑完或停在锁上", async () =>
    sweep.settled() || (await lockWaitingPids(poller, [pid])).length === 1)

  let deleteError: unknown
  try {
    await deleter.query("DELETE FROM provider_call_events WHERE tenant = 'tenant-gone'")
    await deleter.exec("COMMIT")
  } catch (error) {
    deleteError = error
    await deleter.exec("ROLLBACK")
  }

  expect(deleteError).toBeUndefined()
  await expect(sweep.promise).resolves.toBeGreaterThanOrEqual(2)
  const left = await poller.query<{ readonly id: string }>("SELECT id FROM provider_call_events ORDER BY id")
  expect(left.rows).toEqual([])
})
