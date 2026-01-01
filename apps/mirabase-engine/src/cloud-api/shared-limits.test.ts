import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import type { Db } from "@mirabase/database"
import { openSharedSchema, type SharedSchema } from "../testing/concurrency.js"
import { createWaitQueues } from "./wait-in-line.js"
import {
  createSharedLimitStore,
  hashLimitKey,
  newLeaseId,
  waitForSharedSlots,
  type SharedLimitStore,
} from "./shared-limits.js"

// Shared rate limits (migration 0130). One allowance across replicas is observable only when several connections hit
// the same data: each `Db` is one connection with a serializing gate, so the tests open several `Db`s, each with its
// own store and holder (like separate API replicas), and take concurrently.

let schema: SharedSchema
let dbs: Db[]
let stores: SharedLimitStore[]

beforeEach(async () => {
  schema = await openSharedSchema()
  dbs = await Promise.all(Array.from({ length: 6 }, () => schema.open()))
  stores = dbs.map((db, index) => createSharedLimitStore(db, { holder: `replica_${String(index)}` }))
})

afterEach(async () => {
  vi.useRealTimers()
  for (const store of stores) await store.stop()
  await schema.dispose()
})

const busy = (): Error => new Error("busy")

describe("token bucket (mirabase_take_rate_tokens)", () => {
  test("six replicas taking 30 times from a bucket of capacity 5 are allowed exactly 5 times", async () => {
    const bucket = [{ key: ["rate", "read", "key", "t1", "k1", "p1"], capacity: 5 }]
    const results = await Promise.all(Array.from({ length: 30 }, (_, index) => stores[index % stores.length]!.takeRate(bucket)))
    expect(results.filter((result) => result.allowed)).toHaveLength(5)
  })

  test("tokens are deducted only when every bucket has enough: a request rejected by the tenant total consumes no key token", async () => {
    const buckets = [
      { key: ["rate", "write", "key", "t2", "k2", "p2"], capacity: 100 },
      { key: ["rate", "write", "tenant", "t2"], capacity: 3 },
    ]
    const results: { allowed: boolean; tokens: readonly number[] }[] = []
    for (let index = 0; index < 5; index += 1) results.push(await stores[index % 2]!.takeRate(buckets))
    expect(results.map((result) => result.allowed)).toEqual([true, true, true, false, false])
    // At the fourth, rejected take the key bucket refills to just over 97 (three deductions), not 96: the rejected take
    // deducted nothing.
    expect(Math.floor(results[3]!.tokens[0]!)).toBe(97)
    expect(results[3]!.tokens[1]!).toBeLessThan(1)
  })

  test("the first take is allowed and starts from a full bucket", async () => {
    const result = await stores[0]!.takeRate([{ key: ["rate", "read", "key", "t3"], capacity: 600 }])
    expect(result.allowed).toBe(true)
    expect(result.tokens[0]).toBeCloseTo(600, 0)
  })

  test("the tables hold only hashes, no tenant name or key id", async () => {
    await stores[0]!.takeRate([{ key: ["rate", "read", "key", "tenant_secret_name", "key_secret_id", "p"], capacity: 10 }])
    const rows = await dbs[0]!.query<{ readonly bucket: string }>("SELECT bucket FROM developer_rate_buckets")
    expect(rows.rows.map((row) => row.bucket)).toEqual([hashLimitKey(["rate", "read", "key", "tenant_secret_name", "key_secret_id", "p"])])
    expect(JSON.stringify(rows.rows)).not.toContain("tenant_secret_name")
  })
})

describe("concurrency slots (mirabase_take_slots)", () => {
  test("six replicas competing 12 times for a slot limit of 2 get exactly 2", async () => {
    const slots = [{ key: ["retrieval", "principal", "t1", "p1"], limit: 2 }]
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) => stores[index % stores.length]!.takeSlots(slots, newLeaseId())))
    expect(results.filter((full) => full === 0)).toHaveLength(2)
    expect(results.filter((full) => full === 1)).toHaveLength(10)
  })

  test("when one slot of a group is full nothing is recorded and its index is reported", async () => {
    const principal = { key: ["retrieval", "principal", "t4", "p1"], limit: 5 }
    const tenant = { key: ["retrieval", "tenant", "t4"], limit: 1 }
    expect(await stores[0]!.takeSlots([principal, tenant], newLeaseId())).toBe(0)
    expect(await stores[1]!.takeSlots([principal, tenant], newLeaseId())).toBe(2)
    const rows = await dbs[0]!.query<{ readonly n: number }>("SELECT count(*)::int AS n FROM developer_slot_leases")
    expect(rows.rows[0]?.n).toBe(2)
  })

  test("a released slot is available to other replicas; expired leases do not count", async () => {
    const slots = [{ key: ["answer", "principal", "t5", "p1"], limit: 1 }]
    const first = newLeaseId()
    expect(await stores[0]!.takeSlots(slots, first)).toBe(0)
    expect(await stores[1]!.takeSlots(slots, newLeaseId())).toBe(1)
    await stores[0]!.releaseSlots(first)
    const second = newLeaseId()
    expect(await stores[1]!.takeSlots(slots, second)).toBe(0)
    // The replica holding it died: the lease stops counting once expired.
    await dbs[0]!.query("UPDATE developer_slot_leases SET expires_at = clock_timestamp() - interval '1 second' WHERE lease_id = $1", [second])
    expect(await stores[2]!.takeSlots(slots, newLeaseId())).toBe(0)
  })

  test("stop() deletes only the leases of its own replica", async () => {
    const slots = [{ key: ["space-write", "t6", "s1"], limit: 4 }]
    await stores[0]!.takeSlots(slots, newLeaseId())
    await stores[1]!.takeSlots(slots, newLeaseId())
    await stores[0]!.stop()
    const rows = await dbs[1]!.query<{ readonly holder: string }>("SELECT holder FROM developer_slot_leases")
    expect(rows.rows.map((row) => row.holder)).toEqual(["replica_1"])
  })
})

describe("queueing (waitForSharedSlots)", () => {
  test("a queued request gets the slot within the deadline after another replica releases it", async () => {
    const slots = [{ key: ["answer", "principal", "t7", "p1"], limit: 1 }]
    const held = newLeaseId()
    expect(await stores[0]!.takeSlots(slots, held)).toBe(0)
    const waiting = waitForSharedSlots({
      store: stores[1]!, queues: createWaitQueues(), queueKey: "k", slots, waitFor: () => true,
      maxWaitMs: 5000, maxWaiters: 4, busy, aborted: busy,
    })
    setTimeout(() => { void stores[0]!.releaseSlots(held) }, 200)
    const outcome = await waiting
    expect(outcome.kind).toBe("taken")
    if (outcome.kind === "taken") outcome.lease.release()
  })

  test("throws busy when no slot frees up before the deadline", async () => {
    const slots = [{ key: ["answer", "principal", "t8", "p1"], limit: 1 }]
    expect(await stores[0]!.takeSlots(slots, newLeaseId())).toBe(0)
    await expect(waitForSharedSlots({
      store: stores[1]!, queues: createWaitQueues(), queueKey: "k", slots, waitFor: () => true,
      maxWaitMs: 150, maxWaiters: 4, busy, aborted: busy,
    })).rejects.toThrow("busy")
  })

  test("returns full without queueing when the caller does not wait for that slot (tenant total)", async () => {
    const principal = { key: ["retrieval", "principal", "t9", "p2"], limit: 5 }
    const tenant = { key: ["retrieval", "tenant", "t9"], limit: 1 }
    expect(await stores[0]!.takeSlots([principal, tenant], newLeaseId())).toBe(0)
    const started = performance.now()
    const outcome = await waitForSharedSlots({
      store: stores[1]!, queues: createWaitQueues(), queueKey: "k", slots: [principal, tenant], waitFor: (index) => index === 1,
      maxWaitMs: 5000, maxWaiters: 4, busy, aborted: busy,
    })
    expect(outcome).toEqual({ kind: "full", index: 2 })
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test("lease.holdUntil: the deadline only stops the wait; the slot is held until the real work finishes", async () => {
    const slots = [{ key: ["retrieval", "principal", "t10", "p1"], limit: 1 }]
    const outcome = await waitForSharedSlots({
      store: stores[0]!, queues: createWaitQueues(), queueKey: "k", slots, waitFor: () => true,
      maxWaitMs: 100, maxWaiters: 4, busy, aborted: busy,
    })
    if (outcome.kind !== "taken") throw new Error("expected a lease")
    let finish = (): void => undefined
    outcome.lease.holdUntil(new Promise<void>((resolve) => { finish = resolve }))
    outcome.lease.release()
    expect(await stores[1]!.takeSlots(slots, newLeaseId())).toBe(1)
    finish()
    await expect.poll(async () => stores[1]!.takeSlots(slots, newLeaseId()), { timeout: 3000 }).toBe(0)
  })
})

describe("a lease is never renewed forever", () => {
  /** A connection that fails only the first DELETE of a lease, simulating a pool timeout at release. */
  const flakyRelease = (db: Db): Db => {
    let failNext = true
    return {
      ...db,
      query: (sql, params) => {
        if (failNext && sql.startsWith("DELETE FROM developer_slot_leases WHERE lease_id")) {
          failNext = false
          return Promise.reject(new Error("simulated: pool connect timeout during release"))
        }
        return db.query(sql, params)
      },
    }
  }
  const secondsLeft = async (leaseId: string): Promise<number | undefined> =>
    (await dbs[0]!.query<{ readonly left: number }>(
      "SELECT extract(epoch FROM expires_at - clock_timestamp())::int AS left FROM developer_slot_leases WHERE lease_id = $1", [leaseId],
    )).rows[0]?.left

  test("a failed release DELETE is retried and the lease is no longer renewed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const leaky = createSharedLimitStore(flakyRelease(dbs[1]!), { holder: "h_leaky", releaseRetryMs: [50, 50] })
    const slots = [{ key: ["answer", "principal", "t11", "p1"], limit: 1 }]
    const leaseId = newLeaseId()
    expect(await leaky.takeSlots(slots, leaseId)).toBe(0)
    // Shorten the expiry before renewal: if renewal still covered the lease, the next tick would push it back to 120
    // seconds.
    await dbs[0]!.query("UPDATE developer_slot_leases SET expires_at = clock_timestamp() + interval '5 seconds' WHERE lease_id = $1", [leaseId])
    const released = leaky.releaseSlots(leaseId)
    vi.advanceTimersByTime(30_000)
    await released
    expect(await secondsLeft(leaseId)).toBeUndefined()
    expect(await stores[2]!.takeSlots(slots, newLeaseId())).toBe(0)
    await leaky.stop()
  })

  test("renewal covers only held leases: an orphan lease row is not extended", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const store = createSharedLimitStore(dbs[1]!, { holder: "h_live" })
    const slots = [{ key: ["space-write", "t12", "s1"], limit: 2 }]
    const held = newLeaseId()
    expect(await store.takeSlots(slots, held)).toBe(0)
    // A row under the same holder that this process does not know, such as one left by a failed release.
    await dbs[0]!.query(
      "INSERT INTO developer_slot_leases (slot, lease_id, holder, expires_at) VALUES ($1, 'lease_orphan', 'h_live', clock_timestamp() + interval '5 seconds')",
      [hashLimitKey(["space-write", "t12", "s1"])],
    )
    await dbs[0]!.query("UPDATE developer_slot_leases SET expires_at = clock_timestamp() + interval '5 seconds' WHERE lease_id = $1", [held])
    vi.advanceTimersByTime(30_000)
    await expect.poll(async () => (await secondsLeft(held)) ?? 0).toBeGreaterThan(100)
    expect(await secondsLeft("lease_orphan")).toBeLessThanOrEqual(5)
    await store.stop()
  })

  test("a take that committed but returned an error to the client deletes the lease and rethrows", async () => {
    const ambiguous: Db = {
      ...dbs[1]!,
      query: async <Row,>(sql: string, params?: readonly unknown[]) => {
        const result = await dbs[1]!.query<Row>(sql, params)
        if (sql.includes("mirabase_take_slots")) throw new Error("simulated: connection lost after the commit")
        return result
      },
    }
    const store = createSharedLimitStore(ambiguous, { holder: "h_ambiguous" })
    const slots = [{ key: ["answer", "principal", "t13", "p1"], limit: 1 }]
    const leaseId = newLeaseId()
    await expect(store.takeSlots(slots, leaseId)).rejects.toThrow("connection lost")
    await expect.poll(() => secondsLeft(leaseId)).toBeUndefined()
    expect(await stores[2]!.takeSlots(slots, newLeaseId())).toBe(0)
    await store.stop()
  })

  test("a failed take does not wait for the DELETE: the caller falls back in-process at once and the deletion finishes later", async () => {
    let openGate: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { openGate = resolve })
    const exhausted: Db = {
      ...dbs[1]!,
      query: async <Row,>(sql: string, params?: readonly unknown[]) => {
        if (sql.startsWith("DELETE FROM developer_slot_leases WHERE lease_id")) await gate
        const result = await dbs[1]!.query<Row>(sql, params)
        if (sql.includes("mirabase_take_slots")) throw new Error("simulated: connection lost after the commit")
        return result
      },
    }
    const store = createSharedLimitStore(exhausted, { holder: "h_exhausted" })
    const slots = [{ key: ["answer", "principal", "t14", "p1"], limit: 1 }]
    const leaseId = newLeaseId()
    const outcome = await Promise.race([
      store.takeSlots(slots, leaseId).then(() => "taken", () => "rejected"),
      new Promise<string>((resolve) => { setTimeout(() => resolve("still waiting"), 1_000) }),
    ])
    expect(outcome).toBe("rejected")
    expect(await secondsLeft(leaseId)).toBeGreaterThan(0)
    openGate()
    await expect.poll(() => secondsLeft(leaseId)).toBeUndefined()
    await store.stop()
  })

  test("a late release retry cannot delete a slot granted afterwards (lease ids are always new)", async () => {
    let failures = 1
    const flaky: Db = {
      ...dbs[1]!,
      query: async <Row,>(sql: string, params?: readonly unknown[]) => {
        if (failures > 0 && sql.startsWith("DELETE FROM developer_slot_leases WHERE lease_id")) {
          failures -= 1
          throw new Error("simulated")
        }
        return dbs[1]!.query<Row>(sql, params)
      },
    }
    const store = createSharedLimitStore(flaky, { holder: "h_late", releaseRetryMs: [150] })
    const slots = [{ key: ["space-write", "t15", "s"], limit: 1 }]
    expect(await store.takeSlots(slots, "lease_first")).toBe(0)
    const released = store.releaseSlots("lease_first")
    // Until the retry runs, the old row still counts (limit 1), so a take now finds the slot full.
    expect(await store.takeSlots(slots, "lease_second")).toBe(1)
    await released
    expect(await store.takeSlots(slots, "lease_third")).toBe(0)
    const rows = await dbs[0]!.query<{ readonly lease_id: string }>(
      "SELECT lease_id FROM developer_slot_leases WHERE holder = $1 ORDER BY lease_id", ["h_late"])
    expect(rows.rows.map((row) => row.lease_id)).toEqual(["lease_third"])
    await store.stop()
  })
})
