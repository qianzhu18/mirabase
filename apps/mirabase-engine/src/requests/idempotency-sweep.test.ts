import { expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { createClientDb } from "../db/db-pg.js"
import { connectTestPg } from "../testing/pg-test-config.js"
import {
  IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV,
  resolveIdempotencySweepConfig,
  sweepExpiredIdempotencyForWorker,
} from "./idempotency-sweep.js"

async function insertReceipt(
  db: Db,
  key: string,
  expires: "expired" | "live" = "expired",
): Promise<void> {
  await db.query(
    `INSERT INTO cloud_idempotency_ledger (
       tenant, principal_id, idempotency_key, request_fingerprint,
       response_status, response_body, created_at, expires_at
     ) VALUES (
       'tenant-idempotency-sweep', 'principal-idempotency-sweep', $1, $2,
       200, $3::jsonb,
       clock_timestamp() + CASE WHEN $4 THEN interval '-2 hours' ELSE interval '-1 minute' END,
       clock_timestamp() + CASE WHEN $4 THEN interval '-1 hour' ELSE interval '1 hour' END
     )`,
    [key, "a".repeat(64), JSON.stringify({ key, private: "response body" }), expires === "expired"],
  )
}

async function openPeer(db: Db): Promise<Db> {
  const searchPath = (await db.query<{ readonly search_path: string }>(
    "SELECT current_setting('search_path') AS search_path",
  )).rows[0]?.search_path
  if (searchPath === undefined) throw new Error("test connection has no search_path")
  const client = await connectTestPg()
  try {
    await client.query("SELECT set_config('search_path', $1, false)", [searchPath])
  } catch (error) {
    await client.end()
    throw error
  }
  return createClientDb(client, () => client.end())
}

test("physically deletes a bounded expired batch without touching live receipts", async () => {
  const db = await openDb()
  try {
    await insertReceipt(db, "expired-a")
    await insertReceipt(db, "expired-b")
    await insertReceipt(db, "expired-c")
    await insertReceipt(db, "live-a", "live")

    expect(await sweepExpiredIdempotencyForWorker(db, { limit: 2 })).toEqual({ deleted: 2, stopped: false })
    const remainingExpired = await db.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM cloud_idempotency_ledger WHERE expires_at <= clock_timestamp()",
    )
    const live = await db.query<{ readonly idempotency_key: string }>(
      "SELECT idempotency_key FROM cloud_idempotency_ledger WHERE expires_at > clock_timestamp()",
    )
    expect(remainingExpired.rows[0]?.count).toBe(1)
    expect(live.rows).toEqual([{ idempotency_key: "live-a" }])
  } finally {
    await db.close()
  }
})

test("replicas split expired rows with SKIP LOCKED and never double count", async () => {
  const db = await openDb()
  let peer: Db | undefined
  try {
    for (let index = 0; index < 20; index += 1) {
      await insertReceipt(db, `replica-${String(index).padStart(2, "0")}`)
    }
    peer = await openPeer(db)
    const receipts = await Promise.all([
      sweepExpiredIdempotencyForWorker(db, { limit: 15 }),
      sweepExpiredIdempotencyForWorker(peer, { limit: 15 }),
    ])
    expect(receipts.reduce((sum, receipt) => sum + receipt.deleted, 0)).toBe(20)
    expect((await db.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM cloud_idempotency_ledger WHERE expires_at <= clock_timestamp()",
    )).rows[0]?.count).toBe(0)
  } finally {
    await peer?.close()
    await db.close()
  }
})

test("a database failure rolls back the batch and the next sweep can retry it", async () => {
  const db = await openDb()
  try {
    await insertReceipt(db, "fail-closed")
    await db.exec(`
      CREATE FUNCTION fail_idempotency_sweep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'injected idempotency sweep failure';
      END $$;
      CREATE TRIGGER fail_idempotency_sweep BEFORE DELETE ON cloud_idempotency_ledger
        FOR EACH ROW WHEN (OLD.idempotency_key = 'fail-closed')
        EXECUTE FUNCTION fail_idempotency_sweep();
    `)
    await expect(sweepExpiredIdempotencyForWorker(db, { limit: 10 }))
      .rejects.toThrow("injected idempotency sweep failure")
    expect((await db.query<{ readonly count: number }>(
      "SELECT count(*)::int AS count FROM cloud_idempotency_ledger WHERE idempotency_key = 'fail-closed'",
    )).rows[0]?.count).toBe(1)

    await db.exec("DROP TRIGGER fail_idempotency_sweep ON cloud_idempotency_ledger; DROP FUNCTION fail_idempotency_sweep()")
    await expect(sweepExpiredIdempotencyForWorker(db, { limit: 10 }))
      .resolves.toEqual({ deleted: 1, stopped: false })
  } finally {
    await db.close()
  }
})

test("an already stopped worker performs no database work", async () => {
  let transactions = 0
  const db = {
    transaction: () => {
      transactions += 1
      return Promise.reject(new Error("must not run"))
    },
  } as unknown as Db
  const controller = new AbortController()
  controller.abort(new Error("worker stopped"))

  await expect(sweepExpiredIdempotencyForWorker(db, { limit: 10, signal: controller.signal }))
    .resolves.toEqual({ deleted: 0, stopped: true })
  expect(transactions).toBe(0)
})

test("stop arriving during the delete rolls the transaction back as stopped", async () => {
  const controller = new AbortController()
  const db = {
    transaction: async (callback: (tx: unknown) => Promise<unknown>) => await callback({
      query: async () => {
        controller.abort(new Error("worker stopped"))
        return { rows: [{ idempotency_key: "must-roll-back" }] }
      },
      exec: async () => [],
    }),
  } as unknown as Db

  await expect(sweepExpiredIdempotencyForWorker(db, { limit: 10, signal: controller.signal }))
    .resolves.toEqual({ deleted: 0, stopped: true })
})

test("configuration is required and bounded for a cloud worker", () => {
  expect(() => resolveIdempotencySweepConfig({})).toThrow(IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV)
  expect(() => resolveIdempotencySweepConfig({ [IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV]: "0" }))
    .toThrow(IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV)
  expect(() => resolveIdempotencySweepConfig({ [IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV]: "10001" }))
    .toThrow(IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV)
  expect(resolveIdempotencySweepConfig({ [IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV]: "500" }))
    .toEqual({ batchSize: 500 })
})
