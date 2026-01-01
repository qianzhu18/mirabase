import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { createWebhookSecretBox } from "../webhooks/secret.js"
import { runWebhookDeliveries } from "../cloud-api/webhooks/index.js"
import { claimWebhook, recordWebhookOutcome } from "../webhooks/store.js"
import { openSharedSchema, type SharedSchema } from "../testing/concurrency.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"
import { PUBLIC_ADDRESS, stubTransport, WEBHOOK_KEY, WEBHOOKS, type StubTransport, type Webhook } from "./webhook-test-support.js"
import { ok } from "./write-root-test-support.js"

// Claim and fencing: two engines share one data set. A third connection holding a row lock or hooks in the stub
// transport decide the interleaving; no sleeping.

let schema: SharedSchema
let first: ApiKeyFixture
let second: ApiKeyFixture
let admin: SeededApiKey
let holder: Db
let transport: StubTransport

function fixture(dataDir: string, provision: boolean): Promise<ApiKeyFixture> {
  return createApiKeyFixture({
    engineEnv: FILE_ENV, dataDir, provision, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      webhooks: { secrets: createWebhookSecretBox(WEBHOOK_KEY), transport, resolveHost: () => Promise.resolve([PUBLIC_ADDRESS]) },
    },
  })
}

beforeEach(async () => {
  transport = stubTransport()
  schema = await openSharedSchema()
  first = await fixture(schema.dataDir, true)
  second = await fixture(schema.dataDir, false)
  admin = await first.seedKey({ principalId: "principal-alice" })
  holder = await schema.openUnscoped()
})

afterEach(async () => {
  await Promise.allSettled([first.close(), second.close()])
  await schema.dispose()
})

async function hookWithPendingEvents(): Promise<Webhook> {
  const app = first.appWithEnv(FILE_ENV)
  const hook = await ok<Webhook>(await app.request(WEBHOOKS, {
    method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ url: "https://hooks.example.com/in" }),
  }), 201)
  await fileClient(app, () => admin.token).write("/a.md", "alpha")
  return hook
}

async function expireLease(id: string): Promise<void> {
  await first.admin.query("UPDATE webhooks SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [id])
}

test("SKIP LOCKED: a subscription locked by another is not claimed until released; of two executors claiming at once only one gets it", async () => {
  const hook = await hookWithPendingEvents()
  await holder.exec("BEGIN; SET LOCAL mirabase.tenant = '*'")
  await holder.query("SELECT id FROM webhooks WHERE id = $1 FOR UPDATE", [hook.id])
  // No lock wait: SKIP LOCKED skips at once.
  expect(await claimWebhook(first.engine.db)).toBeUndefined()
  await holder.exec("ROLLBACK")

  const [left, right] = await Promise.all([claimWebhook(first.engine.db), claimWebhook(second.engine.db)])
  const winners = [left, right].filter((claimed) => claimed !== undefined)
  expect(winners).toHaveLength(1)
  expect(winners[0]?.id).toBe(hook.id)
  // While the lease is held, another claim gets nothing.
  expect(await claimWebhook(second.engine.db)).toBeUndefined()
})

test("after a lease expires another executor takes over the same batch; the old executor's result is not written (fencing) and the cursor advances only by the new result", async () => {
  const hook = await hookWithPendingEvents()
  const stale = await claimWebhook(first.engine.db)
  if (stale === undefined) throw new Error("no claim")
  await expireLease(hook.id)
  const fresh = await claimWebhook(second.engine.db)
  if (fresh === undefined) throw new Error("no takeover")
  expect(fresh.lease_token).not.toBe(stale.lease_token)
  // The same batch: its range and delivery_id were fixed at the first claim.
  expect([fresh.batch_first_seq, fresh.batch_last_seq, fresh.batch_delivery_id])
    .toEqual([stale.batch_first_seq, stale.batch_last_seq, stale.batch_delivery_id])

  expect(await recordWebhookOutcome(first.engine.db, stale, { kind: "delivered", eventCount: 1, httpStatus: 200, durationMs: 5 })).toBe(false)
  expect(await recordWebhookOutcome(first.engine.db, stale, { kind: "failed", eventCount: 1, code: "timeout", httpStatus: undefined, durationMs: 5 })).toBe(false)
  const untouched = await first.admin.query<{ cursor_seq: string; consecutive_failures: number }>(
    "SELECT cursor_seq::text AS cursor_seq, consecutive_failures FROM webhooks WHERE id = $1", [hook.id])
  expect(Number(untouched.rows[0]?.cursor_seq)).toBe(Number(stale.cursor_seq))
  expect(untouched.rows[0]?.consecutive_failures).toBe(0)
  expect((await first.admin.query("SELECT 1 FROM webhook_deliveries")).rows).toEqual([])

  expect(await recordWebhookOutcome(second.engine.db, fresh, { kind: "delivered", eventCount: 1, httpStatus: 200, durationMs: 5 })).toBe(true)
  const advanced = await first.admin.query<{ cursor_seq: string }>("SELECT cursor_seq::text AS cursor_seq FROM webhooks WHERE id = $1", [hook.id])
  expect(advanced.rows[0]?.cursor_seq).toBe(fresh.batch_last_seq)
})

test("takeover during delivery: the receiver gets the same delivery_id twice (at least once) and only the takeover is recorded", async () => {
  const hook = await hookWithPendingEvents()
  let takenOver = false
  const delivered = await runWebhookDeliveries(first.engine, {
    concurrency: 1,
    maxDeliveries: 1,
    hooks: {
      // After the first executor signs and before it sends, the lease expires and the second engine takes over and
      // finishes delivery.
      beforeSend: async () => {
        if (takenOver) return
        takenOver = true
        await expireLease(hook.id)
        expect(await runWebhookDeliveries(second.engine, { concurrency: 1 })).toBe(1)
      },
    },
  })
  expect(delivered).toBe(1)
  expect(transport.sent).toHaveLength(2)
  expect(transport.sent[0]?.payload.delivery_id).toBe(transport.sent[1]?.payload.delivery_id)
  const records = await first.admin.query<{ attempt: number; outcome: string }>("SELECT attempt, outcome FROM webhook_deliveries WHERE webhook_id = $1", [hook.id])
  expect(records.rows).toEqual([{ attempt: 1, outcome: "delivered" }])
})
