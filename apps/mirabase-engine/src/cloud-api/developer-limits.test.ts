import { afterEach, describe, expect, test } from "vitest"

import { resolveDeveloperLimits } from "../developer-api/config.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { createDeveloperLimiter, createTaskRecordLimiter, rateClassOf, takeRequestDecision, TaskRecordLimitError, type RateClass } from "./developer-limits.js"
import { configureSharedLimits, type SharedLimitStore } from "./shared-limits.js"

// The token bucket and the semaphore are in-memory with an injected clock. The HTTP layer is covered in
// `developer-api/rate-limit.test.ts`.

const LIMITS = { ...resolveDeveloperLimits({}), readRequestsPerMinute: 60, writeRequestsPerMinute: 6, spaceWriteConcurrency: 2 }

function auth(keyId: string | undefined, principal = "principal-a"): AuthContext {
  return {
    principal_id: PrincipalIdSchema.parse(principal),
    tenant_id: TenantIdSchema.parse("tenant-a"),
    roles: [],
    entitlements: [],
    capabilities: [],
    ...(keyId === undefined ? {} : { api_key: { key_id: keyId } }),
  }
}

function limiter() {
  const clock = { nowMs: 0 }
  return { clock, instance: createDeveloperLimiter(LIMITS, () => clock.nowMs) }
}

function drain(instance: ReturnType<typeof limiter>["instance"], who: AuthContext, rateClass: RateClass, count: number): void {
  for (let index = 0; index < count; index += 1) {
    expect(instance.takeRequest(who, rateClass).retryAfterSeconds).toBeUndefined()
  }
}

test("bucket capacity equals the per-minute limit and an empty bucket rejects with a wait time", () => {
  const { instance } = limiter()
  expect(instance.takeRequest(auth("key_a"), "read")).toEqual({ limit: 60, remaining: 59, resetSeconds: 1 })
  drain(instance, auth("key_a"), "read", 59)
  expect(instance.takeRequest(auth("key_a"), "read")).toEqual({
    limit: 60, remaining: 0, resetSeconds: 60, retryAfterSeconds: 1,
  })
})

test("tokens refill over time and a rejection neither consumes a token nor resets the refill", () => {
  const { clock, instance } = limiter()
  drain(instance, auth("key_a"), "write", 6)
  // The write limit is 6 per minute, one token per 10 seconds.
  clock.nowMs = 4_000
  expect(instance.takeRequest(auth("key_a"), "write").retryAfterSeconds).toBe(6)
  clock.nowMs = 9_000
  expect(instance.takeRequest(auth("key_a"), "write").retryAfterSeconds).toBe(1)
  clock.nowMs = 10_000
  expect(instance.takeRequest(auth("key_a"), "write")).toEqual({ limit: 6, remaining: 0, resetSeconds: 60 })
  clock.nowMs = 10_000 + 60_000
  expect(instance.takeRequest(auth("key_a"), "write").remaining).toBe(5)
})

test("an idle bucket never refills above capacity", () => {
  const { clock, instance } = limiter()
  instance.takeRequest(auth("key_a"), "read")
  clock.nowMs = 86_400_000
  expect(instance.takeRequest(auth("key_a"), "read").remaining).toBe(59)
})

test("read and write buckets are independent, as are different keys", () => {
  const { instance } = limiter()
  drain(instance, auth("key_a"), "write", 6)
  expect(instance.takeRequest(auth("key_a"), "write").retryAfterSeconds).toBeDefined()
  expect(instance.takeRequest(auth("key_a"), "read").retryAfterSeconds).toBeUndefined()
  expect(instance.takeRequest(auth("key_b"), "write").retryAfterSeconds).toBeUndefined()
})

test("the same key id in two tenants does not share a bucket", () => {
  const { instance } = limiter()
  drain(instance, auth("key_a"), "write", 6)
  const otherTenant = { ...auth("key_a"), tenant_id: TenantIdSchema.parse("tenant-b") }
  expect(instance.takeRequest(otherTenant, "write").retryAfterSeconds).toBeUndefined()
})

test("an identity without a key is limited by principal", () => {
  const { instance } = limiter()
  drain(instance, auth(undefined), "write", 6)
  expect(instance.takeRequest(auth(undefined), "write").retryAfterSeconds).toBeDefined()
  expect(instance.takeRequest(auth(undefined, "principal-b"), "write").retryAfterSeconds).toBeUndefined()
})

test("full buckets are swept so memory follows the number of active keys", () => {
  const { clock, instance } = limiter()
  for (let index = 0; index < 100; index += 1) instance.takeRequest(auth(`key_${index}`), "read")
  expect(instance.trackedBuckets()).toBe(100)
  clock.nowMs = 59_999
  instance.takeRequest(auth("key_active"), "read")
  expect(instance.trackedBuckets()).toBe(101)
  clock.nowMs = 60_000
  instance.takeRequest(auth("key_active"), "read")
  expect(instance.trackedBuckets()).toBe(1)
})

test("a bucket that is not full is not swept, so a sweep cannot hand out a full bucket", () => {
  const { clock, instance } = limiter()
  clock.nowMs = 59_000
  drain(instance, auth("key_a"), "write", 6)
  // This take triggers the sweep; the bucket was emptied a second ago and must stay.
  clock.nowMs = 60_000
  expect(instance.takeRequest(auth("key_a"), "write").retryAfterSeconds).toBeDefined()
})

test("Space write slots return 429 when exhausted, can be taken again after release, and a double release counts once", () => {
  const { instance } = limiter()
  const first = instance.acquireSpaceWrite("tenant-a", "space-a")
  const second = instance.acquireSpaceWrite("tenant-a", "space-a")
  expect(() => instance.acquireSpaceWrite("tenant-a", "space-a"))
    .toThrow(expect.objectContaining({ code: "rate_limited", status: 429 }))

  first.release()
  first.release()
  const third = instance.acquireSpaceWrite("tenant-a", "space-a")
  expect(() => instance.acquireSpaceWrite("tenant-a", "space-a")).toThrow(expect.objectContaining({ status: 429 }))
  second.release()
  third.release()
})

describe("a write waits in the queue when the slots are full", () => {
  const waiting = (waitMs: number, concurrency = 1) =>
    createDeveloperLimiter({ ...LIMITS, spaceWriteConcurrency: concurrency, slotWaitMs: waitMs })
  const settledIn = async <T>(promise: Promise<T>, ms: number): Promise<"settled" | "pending"> =>
    Promise.race([promise.then(() => "settled" as const, () => "settled" as const), new Promise<"pending">((resolve) => setTimeout(() => { resolve("pending") }, ms))])

  test("a release hands the slot to the first waiter in order", async () => {
    const instance = waiting(5_000)
    const first = await instance.waitForSpaceWrite("tenant-a", "space-a")
    const order: string[] = []
    const second = instance.waitForSpaceWrite("tenant-a", "space-a").then((slot) => { order.push("second"); return slot })
    const third = instance.waitForSpaceWrite("tenant-a", "space-a").then((slot) => { order.push("third"); return slot })
    expect(await settledIn(second, 20)).toBe("pending")
    first.release()
    const secondSlot = await second
    expect(order).toEqual(["second"])
    expect(await settledIn(third, 20)).toBe("pending")
    secondSlot.release()
    ;(await third).release()
    expect(order).toEqual(["second", "third"])
    // All slots are back, so an immediate acquire succeeds.
    instance.acquireSpaceWrite("tenant-a", "space-a").release()
  })

  test("a waiter that times out gets 429 and leaves the queue", async () => {
    const instance = waiting(30)
    const first = await instance.waitForSpaceWrite("tenant-a", "space-a")
    await expect(instance.waitForSpaceWrite("tenant-a", "space-a")).rejects.toMatchObject({ code: "rate_limited", status: 429 })
    first.release()
    ;(await instance.waitForSpaceWrite("tenant-a", "space-a")).release()
  })

  test("a full queue rejects newcomers with 429 immediately", async () => {
    const instance = waiting(5_000)
    const first = await instance.waitForSpaceWrite("tenant-a", "space-a")
    const queued = Array.from({ length: 8 }, () => instance.waitForSpaceWrite("tenant-a", "space-a"))
    await expect(instance.waitForSpaceWrite("tenant-a", "space-a")).rejects.toMatchObject({ status: 429 })
    // Other Spaces are not affected by this queue.
    ;(await instance.waitForSpaceWrite("tenant-a", "space-b")).release()
    first.release()
    for (const pending of queued) (await pending).release()
  })

  test("a newcomer does not jump the queue even when a slot is free", async () => {
    const instance = waiting(5_000)
    const first = await instance.waitForSpaceWrite("tenant-a", "space-a")
    const order: string[] = []
    const queued = instance.waitForSpaceWrite("tenant-a", "space-a").then((slot) => { order.push("queued"); return slot })
    first.release()
    // The slot was just freed and the waiter has not woken yet; the latecomer still queues behind it.
    const late = instance.waitForSpaceWrite("tenant-a", "space-a").then((slot) => { order.push("late"); return slot })
    ;(await queued).release()
    ;(await late).release()
    expect(order).toEqual(["queued", "late"])
  })

  test("with concurrency above 1 each release wakes one waiter and slots are never over-issued", async () => {
    const instance = waiting(5_000, 2)
    const held = [await instance.waitForSpaceWrite("tenant-a", "space-a"), await instance.waitForSpaceWrite("tenant-a", "space-a")]
    let running = 2
    let peak = 2
    const queued = Array.from({ length: 6 }, async () => {
      const slot = await instance.waitForSpaceWrite("tenant-a", "space-a")
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 2))
      running -= 1
      slot.release()
    })
    for (const slot of held) { running -= 1; slot.release() }
    await Promise.all(queued)
    expect(peak).toBe(2)
    expect(() => { instance.acquireSpaceWrite("tenant-a", "space-a").release() }).not.toThrow()
  })
})

test("slots are separate per tenant and Space", () => {
  const { instance } = limiter()
  const held = [instance.acquireSpaceWrite("tenant-a", "space-a"), instance.acquireSpaceWrite("tenant-a", "space-a")]
  const others = [instance.acquireSpaceWrite("tenant-a", "space-b"), instance.acquireSpaceWrite("tenant-b", "space-a")]
  for (const slot of [...held, ...others]) slot.release()
})

test("retrieval POSTs, including answer, count as reads and other POSTs as writes", () => {
  for (const path of ["/v2/retrieval/search", "/v2/retrieval/context", "/v2/retrieval/answer", "/v2/retrieval/context/trc_1/feedback"]) {
    expect(rateClassOf("POST", path), path).toBe("read")
  }
  expect(rateClassOf("GET", "/v2/entries/ent_1/content-url")).toBe("read")
  expect(rateClassOf("POST", "/v2/retrieval/answer/x")).toBe("write")
  expect(rateClassOf("POST", "/v2/spaces/s/files/batch")).toBe("write")
})

test("POSTs that are reads: the memory graph walk and the knowledge table aggregate; their neighbours stay writes", () => {
  expect(rateClassOf("POST", "/v2/spaces/spc_1/memory/graph")).toBe("read")
  expect(rateClassOf("POST", "/v2/spaces/spc_1/knowledge/tables/ent_1/aggregate")).toBe("read")
  expect(rateClassOf("post", "/v2/spaces/default/knowledge/tables/ent_1/aggregate")).toBe("read")
  expect(rateClassOf("POST", "/v2/spaces/spc_1/knowledge/tables/ent_1/aggregate/x")).toBe("write")
  expect(rateClassOf("POST", "/v2/spaces/spc_1/knowledge/tables/ent_1")).toBe("write")
  expect(rateClassOf("POST", "/v2/spaces/spc_1/knowledge")).toBe("write")
})

describe("tenant total (outer bucket)", () => {
  function tenantLimiter() {
    const clock = { nowMs: 0 }
    // Writes are 6 per minute and the multiplier is 2: 12 in total.
    return { clock, instance: createDeveloperLimiter({ ...LIMITS, tenantRateMultiplier: 2 }, () => clock.nowMs) }
  }

  test("more keys cannot exceed the tenant total and the headers report the tenant bucket", () => {
    const { instance } = tenantLimiter()
    for (const key of ["key_a", "key_b"]) drain(instance, auth(key), "write", 6)
    expect(instance.takeRequest(auth("key_c"), "write")).toMatchObject({ limit: 12, remaining: 0, retryAfterSeconds: 5 })
  })

  test("a single key exhausts its own limit first and the headers report the key limit", () => {
    const { instance } = tenantLimiter()
    expect(instance.takeRequest(auth("key_a"), "write")).toMatchObject({ limit: 6, remaining: 5 })
    drain(instance, auth("key_a"), "write", 5)
    expect(instance.takeRequest(auth("key_a"), "write")).toMatchObject({ limit: 6, remaining: 0, retryAfterSeconds: 10 })
  })

  test("a request rejected by the key limit does not consume the tenant total, and the reverse", () => {
    const { clock, instance } = tenantLimiter()
    drain(instance, auth("key_a"), "write", 6)
    for (let index = 0; index < 20; index += 1) expect(instance.takeRequest(auth("key_a"), "write").retryAfterSeconds).toBeDefined()
    drain(instance, auth("key_b"), "write", 6)
    expect(instance.takeRequest(auth("key_c"), "write").retryAfterSeconds).toBeDefined()
    // The tenant total refills one token (5 seconds); the bucket of key_c is still full, so this one is charged to it.
    clock.nowMs = 5_000
    expect(instance.takeRequest(auth("key_c"), "write")).toMatchObject({ limit: 6, remaining: 5 })
  })

  test("tenants do not share a total and reads and writes are counted separately", () => {
    const { instance } = tenantLimiter()
    for (const key of ["key_a", "key_b"]) drain(instance, auth(key), "write", 6)
    const other = { ...auth("key_x"), tenant_id: TenantIdSchema.parse("tenant-b") }
    expect(instance.takeRequest(other, "write").retryAfterSeconds).toBeUndefined()
    expect(instance.takeRequest(auth("key_c"), "read").retryAfterSeconds).toBeUndefined()
  })

  test("full outer buckets are swept too", () => {
    const { clock, instance } = tenantLimiter()
    instance.takeRequest(auth("key_a"), "read")
    expect(instance.trackedTenantBuckets()).toBe(1)
    clock.nowMs = 60_000
    instance.takeRequest(auth("key_b", "principal-other"), "write")
    expect(instance.trackedTenantBuckets()).toBe(1)
  })
})


describe("console session buckets", () => {
  function setup() {
    const clock = { nowMs: 0 }
    const limits = { ...LIMITS, consoleReadRequestsPerMinute: 4, consoleWriteRequestsPerMinute: 2 }
    return { clock, instance: createDeveloperLimiter(limits, () => clock.nowMs) }
  }

  test("session requests do not consume key limits and key requests do not consume session limits", () => {
    const { instance } = setup()
    const session = { sessionId: "ses_1", tenant: "tenant-a" }
    for (let index = 0; index < 4; index += 1) expect(instance.takeConsoleRequest(session, "read").retryAfterSeconds).toBeUndefined()
    expect(instance.takeConsoleRequest(session, "read").retryAfterSeconds).toBeGreaterThan(0)
    // A key of the same account still has a full bucket.
    expect(instance.takeRequest(auth("key-1"), "read")).toMatchObject({ limit: LIMITS.readRequestsPerMinute, remaining: LIMITS.readRequestsPerMinute - 1 })
    // Writes use another bucket.
    expect(instance.takeConsoleRequest(session, "write")).toMatchObject({ limit: 2, remaining: 1 })
    expect(instance.trackedConsoleBuckets()).toBe(4)
  })

  test("sessions of one account share the account bucket, three times the session limit", () => {
    const { instance } = setup()
    let granted = 0
    for (let index = 0; index < 10; index += 1) {
      const session = { sessionId: `ses_${String(index)}`, tenant: "tenant-a" }
      for (let call = 0; call < 4; call += 1) if (instance.takeConsoleRequest(session, "read").retryAfterSeconds === undefined) granted += 1
    }
    expect(granted).toBe(12)
    // Other accounts are not affected.
    expect(instance.takeConsoleRequest({ sessionId: "ses_b", tenant: "tenant-b" }, "read").retryAfterSeconds).toBeUndefined()
  })
})

describe("process cache of shared-store 429s", () => {
  const PER_MINUTE = { ...LIMITS, readRequestsPerMinute: 600 }
  // 600 per minute is one token per 100 ms. The key bucket holds 0.5, so one token is available after 50 ms at the
  // earliest.
  const fakeStore = (tokens: () => readonly number[]): { store: SharedLimitStore; calls: () => number } => {
    let calls = 0
    return {
      calls: () => calls,
      store: {
        holder: "fake",
        async takeRate() {
          calls += 1
          const values = tokens()
          return { allowed: values.every((value) => value >= 1), tokens: values }
        },
        async takeSlots() { return 0 },
        async releaseSlots() { /* Unused. */ },
        async stop() { /* Unused. */ },
      },
    }
  }

  afterEach(() => configureSharedLimits(undefined))

  test("within Retry-After the same buckets are not sent to the store and the decision matches; afterwards the store is asked again", async () => {
    const { store, calls } = fakeStore(() => [0.5, 100])
    configureSharedLimits(store)
    const instance = createDeveloperLimiter(PER_MINUTE)
    const first = await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)
    expect(first).toMatchObject({ limit: 600, remaining: 0, retryAfterSeconds: 1 })
    for (let i = 0; i < 20; i += 1) {
      expect(await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)).toMatchObject({ limit: 600, remaining: 0, retryAfterSeconds: 1 })
    }
    expect(calls()).toBe(1)
    // Other keys and rate classes are cached separately.
    await takeRequestDecision(instance, auth("key_b"), "read", PER_MINUTE)
    expect(calls()).toBe(2)
    await new Promise((resolve) => setTimeout(resolve, 80))
    await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)
    expect(calls()).toBe(3)
  })

  test("a slow store reply is timed from the request, so the cache never admits later than the store", async () => {
    // With 0.5 tokens at 600 per minute, one token is available 50 ms after the store's decision. The reply takes 300
    // ms, so that moment has passed on arrival.
    const { store, calls } = fakeStore(() => [0.5, 100])
    const slow: SharedLimitStore = {
      ...store,
      async takeRate(buckets) {
        const taken = await store.takeRate(buckets)
        await new Promise((resolve) => setTimeout(resolve, 300))
        return taken
      },
    }
    configureSharedLimits(slow)
    const instance = createDeveloperLimiter(PER_MINUTE)
    expect((await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)).retryAfterSeconds).toBe(1)
    await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)
    expect(calls()).toBe(2)
  })

  test("allowed decisions are not cached and a different store has its own cache", async () => {
    const allowed = fakeStore(() => [5, 100])
    configureSharedLimits(allowed.store)
    const instance = createDeveloperLimiter(PER_MINUTE)
    for (let i = 0; i < 3; i += 1) await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)
    expect(allowed.calls()).toBe(3)
    const denying = fakeStore(() => [0, 100])
    configureSharedLimits(denying.store)
    await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)
    const fresh = fakeStore(() => [5, 100])
    configureSharedLimits(fresh.store)
    expect((await takeRequestDecision(instance, auth("key_a"), "read", PER_MINUTE)).retryAfterSeconds).toBeUndefined()
    expect(fresh.calls()).toBe(1)
  })
})

describe("task records per hour", () => {
  const refusal = (take: () => unknown): TaskRecordLimitError => {
    try {
      take()
    } catch (error) {
      if (error instanceof TaskRecordLimitError) return error
      throw error
    }
    throw new Error("the record was allowed")
  }

  test("a key writes the hourly figure at once, then one more every 3600 / figure seconds", () => {
    const clock = { nowMs: 0 }
    const records = createTaskRecordLimiter(200, () => clock.nowMs)
    for (let index = 0; index < 200; index += 1) records.take(auth("key-a"))
    const refused = refusal(() => records.take(auth("key-a")))
    expect(refused).toMatchObject({ code: "rate_limited", status: 429, retryAfterSeconds: 18 })
    expect(refused.message).toBe("too many task records: a key writes at most 200 per hour")
    clock.nowMs = 9_000
    expect(refusal(() => records.take(auth("key-a"))).retryAfterSeconds).toBe(9)
    // A refusal takes nothing and does not restart the refill.
    clock.nowMs = 18_000
    records.take(auth("key-a"))
    expect(refusal(() => records.take(auth("key-a"))).retryAfterSeconds).toBe(18)
    clock.nowMs = 18_000 + 3_600_000
    for (let index = 0; index < 200; index += 1) records.take(auth("key-a"))
    expect(() => records.take(auth("key-a"))).toThrow(TaskRecordLimitError)
  })

  test("keys are counted apart; a record that was not written is given back, once", () => {
    const records = createTaskRecordLimiter(2, () => 0)
    records.take(auth("key-a"))
    const giveBack = records.take(auth("key-a"))
    expect(() => records.take(auth("key-a"))).toThrow(TaskRecordLimitError)
    records.take(auth("key-b"))
    giveBack()
    giveBack()
    records.take(auth("key-a"))
    expect(() => records.take(auth("key-a"))).toThrow(TaskRecordLimitError)
  })

  test("a tenant writes at most its own figure whatever the number of keys; a refusal takes from neither bucket", () => {
    const records = createTaskRecordLimiter(3, () => 0, 4)
    const giveBack = records.take(auth("key-a"))
    records.take(auth("key-a"))
    records.take(auth("key-a"))
    records.take(auth("key-b"))
    const refused = refusal(() => records.take(auth("key-b")))
    expect(refused.message).toBe("too many task records: an account writes at most 4 per hour")
    expect(refused.retryAfterSeconds).toBe(900)
    // key-b's own bucket still holds two: once the tenant has room again, key-b writes.
    giveBack()
    records.take(auth("key-b"))
    expect(() => records.take(auth("key-c"))).toThrow(/an account writes at most 4/u)
  })

  test("a bucket idle for an hour is dropped", () => {
    const clock = { nowMs: 0 }
    const records = createTaskRecordLimiter(200, () => clock.nowMs)
    records.take(auth("key-a"))
    clock.nowMs = 3_600_000
    records.take(auth("key-b"))
    // key-b's bucket and the tenant's: key-a's went idle and was dropped.
    expect(records.trackedBuckets()).toBe(2)
  })
})
