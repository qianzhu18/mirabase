import { resolveDeveloperLimits } from "../../developer-api/config.js"
import { planLimits } from "../../developer-api/plans.js"
import { expect, test } from "vitest"

import {
  MAX_CLOUD_ANSWER_WAITERS_PER_PRINCIPAL,
  MAX_CLOUD_ANSWERS_PER_PRINCIPAL,
  MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL,
  acquireCloudAnswerLease,
  developerAnswerLeaseLimit,
  acquireCloudRetrievalLease,
  queuedCloudRetrievals,
  retrievalLeaseLimit,
  retrievalTenantLimit,
  retrievalWaitersLimit,
  waitForCloudAnswerLease,
  waitForCloudRetrievalLease,
  waitForDeveloperRetrievalLease,
} from "./retrieval-concurrency.js"
import { answerLeaseWaitMs, DEFAULT_ANSWER_LEASE_WAIT_MS, developerAnswerLeaseWaitMs } from "./answer-lease-wait.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../../access/auth/index.js"

test("caps concurrent retrievals per principal", () => {
  const tenantId = "tenant-cap-test"
  const principalId = "principal-cap-test"
  const leases = Array.from(
    { length: MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL },
    () => acquireCloudRetrievalLease(tenantId, principalId),
  )
  try {
    expect(() => acquireCloudRetrievalLease(tenantId, principalId)).toThrow(expect.objectContaining({
      code: "rate_limited",
      status: 429,
    }))
  } finally {
    for (const lease of leases) lease.release()
  }
})

test("a configured limit widens the same pool", () => {
  const tenantId = "tenant-configured-test"
  const principalId = "principal-configured-test"
  const leases = Array.from({ length: 8 }, () => acquireCloudRetrievalLease(tenantId, principalId, 8))
  try {
    expect(() => acquireCloudRetrievalLease(tenantId, principalId, 8)).toThrow(expect.objectContaining({ status: 429 }))
    // Same pool: a caller using the default limit sees the same usage.
    expect(() => acquireCloudRetrievalLease(tenantId, principalId)).toThrow(expect.objectContaining({ status: 429 }))
  } finally {
    for (const lease of leases) lease.release()
  }
})

test("only a key gets a configurable tier, and only an agent key gets the wide one", () => {
  const session: AuthContext = {
    principal_id: PrincipalIdSchema.parse("principal-tier"),
    tenant_id: TenantIdSchema.parse("tenant-tier"),
    roles: ["agent"],
    entitlements: [],
    capabilities: [],
  }
  const key = { api_key: { key_id: "key_tier" } }
  // Without a key the config is not read, so bad values have no effect on the App.
  expect(retrievalLeaseLimit({ MIRABASE_DEVELOPER_AGENT_RETRIEVAL_CONCURRENCY: "junk" }, session))
    .toBe(MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL)
  expect(retrievalLeaseLimit({}, { ...session, ...key })).toBe(8)
  // Since the deployment default for keys without the agent role is 8 (was 2: measured, 38 % of one key's
  // searches at 10 in flight were refused on an idle task). It applies where the plan is known (`/v2`, `/mcp`), which
  // pass the plan's limits. What a route that does not know the plan gets is the plan policy's decision
  // (`hosted-seam/plan-policy.test.ts`).
  const standard = resolveDeveloperLimits({})
  expect(retrievalLeaseLimit({}, { ...session, ...key, roles: ["member"] }, standard)).toBe(8)
  expect(retrievalLeaseLimit({}, { ...session, ...key, roles: ["member"] }, { retrievalConcurrency: 2, agentRetrievalConcurrency: 8 })).toBe(2)
  expect(retrievalLeaseLimit({ MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "1" }, { ...session, ...key, roles: ["member"] })).toBe(1)
  expect(retrievalLeaseLimit({}, { ...session, ...key }, { retrievalConcurrency: 2, agentRetrievalConcurrency: 8 })).toBe(8)
  // The plan's limits never reach a caller without a key.
  expect(retrievalLeaseLimit({}, session, { retrievalConcurrency: 16, agentRetrievalConcurrency: 16 })).toBe(MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL)
  expect(retrievalLeaseLimit({ MIRABASE_DEVELOPER_AGENT_RETRIEVAL_CONCURRENCY: "16" }, { ...session, ...key })).toBe(16)
  const four = { MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "4" }
  expect(retrievalLeaseLimit(four, { ...session, ...key, roles: [] }, resolveDeveloperLimits(four))).toBe(4)
})

test("keeps timed-out work in the concurrency count until it really settles", async () => {
  const tenantId = "tenant-detached-test"
  const principalId = "principal-detached-test"
  let settle = (): void => undefined
  const pending = new Promise<void>((resolve) => {
    settle = resolve
  })
  const first = acquireCloudRetrievalLease(tenantId, principalId)
  const second = acquireCloudRetrievalLease(tenantId, principalId)
  first.holdUntil(pending)
  second.holdUntil(pending)
  first.release()
  second.release()

  expect(() => acquireCloudRetrievalLease(tenantId, principalId)).toThrow(expect.objectContaining({ status: 429 }))
  settle()
  await pending
  await Promise.resolve()

  const next = acquireCloudRetrievalLease(tenantId, principalId)
  next.release()
})

test("does not share a concurrency budget across tenants with the same principal id", () => {
  const principalId = "principal-shared-label"
  const tenantALeases = Array.from(
    { length: MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL },
    () => acquireCloudRetrievalLease("tenant-a", principalId),
  )
  const tenantBLease = acquireCloudRetrievalLease("tenant-b", principalId)
  tenantBLease.release()
  for (const lease of tenantALeases) lease.release()
})

test("caps model answers independently from pure retrievals", () => {
  const tenantId = "tenant-answer-cap-test"
  const principalId = "principal-answer-cap-test"
  const answers = Array.from(
    { length: MAX_CLOUD_ANSWERS_PER_PRINCIPAL },
    () => acquireCloudAnswerLease(tenantId, principalId),
  )
  const retrievals = Array.from(
    { length: MAX_CLOUD_RETRIEVALS_PER_PRINCIPAL },
    () => acquireCloudRetrievalLease(tenantId, principalId),
  )
  try {
    expect(() => acquireCloudAnswerLease(tenantId, principalId)).toThrow(expect.objectContaining({
      code: "rate_limited",
      status: 429,
    }))
    expect(() => acquireCloudRetrievalLease(tenantId, principalId)).toThrow(expect.objectContaining({
      code: "rate_limited",
      status: 429,
    }))
  } finally {
    for (const lease of answers) lease.release()
    for (const lease of retrievals) lease.release()
  }
})

test("does not share an answer budget across tenants with the same principal id", () => {
  const principalId = "principal-shared-answer-label"
  const tenantALeases = Array.from(
    { length: MAX_CLOUD_ANSWERS_PER_PRINCIPAL },
    () => acquireCloudAnswerLease("tenant-answer-a", principalId),
  )
  const tenantBLease = acquireCloudAnswerLease("tenant-answer-b", principalId)
  tenantBLease.release()
  for (const lease of tenantALeases) lease.release()
})

test("an answer waits for the busy slot instead of failing at once, and gets it when the holder releases", async () => {
  const tenantId = "tenant-answer-queue"
  const principalId = "principal-answer-queue"
  const holder = acquireCloudAnswerLease(tenantId, principalId)
  const waiting = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000 })
  let settled = false
  void waiting.then(() => { settled = true }, () => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(settled).toBe(false)

  holder.release()
  const lease = await waiting
  // With the slot held, the same principal still runs only one answer.
  expect(() => acquireCloudAnswerLease(tenantId, principalId)).toThrow(expect.objectContaining({ status: 429 }))
  lease.release()
  acquireCloudAnswerLease(tenantId, principalId).release()
})

test("a queued answer gives up with 429 after the bounded wait", async () => {
  const tenantId = "tenant-answer-timeout"
  const principalId = "principal-answer-timeout"
  const holder = acquireCloudAnswerLease(tenantId, principalId)
  try {
    const started = Date.now()
    await expect(waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 50 })).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
    })
    expect(Date.now() - started).toBeGreaterThanOrEqual(45)
  } finally {
    holder.release()
  }
  // A waiter that timed out holds no slot and is no longer in the queue.
  acquireCloudAnswerLease(tenantId, principalId).release()
})

test("waiting is bounded in length and maxWaitMs 0 keeps the old immediate 429", async () => {
  const tenantId = "tenant-answer-queue-cap"
  const principalId = "principal-answer-queue-cap"
  const holder = acquireCloudAnswerLease(tenantId, principalId)
  await expect(waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 0 })).rejects.toMatchObject({ status: 429 })
  const waiters = Array.from({ length: MAX_CLOUD_ANSWER_WAITERS_PER_PRINCIPAL }, () =>
    waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000 }))
  try {
    await expect(waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000 })).rejects.toMatchObject({ status: 429 })
  } finally {
    holder.release()
  }
  // Slots are handed out one at a time in arrival order.
  for (const waiter of waiters) (await waiter).release()
})

test("a client that disconnects while queued leaves the queue without taking a slot", async () => {
  const tenantId = "tenant-answer-queue-abort"
  const principalId = "principal-answer-queue-abort"
  const holder = acquireCloudAnswerLease(tenantId, principalId)
  const controller = new AbortController()
  const waiting = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000, signal: controller.signal })
  controller.abort(new DOMException("client gone", "AbortError"))
  await expect(waiting).rejects.toMatchObject({ status: 499 })
  holder.release()
  acquireCloudAnswerLease(tenantId, principalId).release()
})

test("two queued answers are served first come, first served", async () => {
  const tenantId = "tenant-answer-fifo"
  const principalId = "principal-answer-fifo"
  const holder = acquireCloudAnswerLease(tenantId, principalId)
  const order: string[] = []
  const first = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000 }).then((lease) => {
    order.push("first")
    return lease
  })
  const second = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000 }).then((lease) => {
    order.push("second")
    return lease
  })

  holder.release()
  const firstLease = await first
  // The second is still queued: the only slot went to the first.
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(order).toEqual(["first"])
  firstLease.release()
  ;(await second).release()
  expect(order).toEqual(["first", "second"])
  acquireCloudAnswerLease(tenantId, principalId).release()
})

test("a head waiter that gives up right after a release hands the freed slot to the next waiter (no lost wakeup)", async () => {
  const tenantId = "tenant-answer-lost-wakeup"
  const principalId = "principal-answer-lost-wakeup"
  const holder = acquireCloudAnswerLease(tenantId, principalId)
  const head = new AbortController()
  const headWait = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000, signal: head.signal })
  // The second waits only 1 second: a lost wake-up would leave it asleep until the timeout and a 429.
  const next = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 1_000 })
  await new Promise((resolve) => setTimeout(resolve, 10))

  // The slot is released and the head is woken, but the client disconnects before the head takes over.
  holder.release()
  head.abort(new DOMException("client gone", "AbortError"))

  await expect(headWait).rejects.toMatchObject({ status: 499 })
  const started = Date.now()
  const lease = await next
  expect(Date.now() - started).toBeLessThan(500)
  lease.release()
  acquireCloudAnswerLease(tenantId, principalId).release()
})

test("the answer queue wait reads MIRABASE_ANSWER_LEASE_WAIT_MS and falls back to the default on bad values", () => {
  expect(answerLeaseWaitMs({})).toBe(DEFAULT_ANSWER_LEASE_WAIT_MS)
  expect(answerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: "0" })).toBe(0)
  expect(answerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: "2500" })).toBe(2_500)
  for (const bad of ["-1", "abc", "1.5", "999999"]) {
    expect(answerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: bad })).toBe(DEFAULT_ANSWER_LEASE_WAIT_MS)
  }
})

test("the tenant limit holds across principals, frees slots on release, and ignores callers without one", () => {
  const tenantId = "tenant-total-test"
  const leases = [
    acquireCloudRetrievalLease(tenantId, "principal-1", 2, 3),
    acquireCloudRetrievalLease(tenantId, "principal-1", 2, 3),
    acquireCloudRetrievalLease(tenantId, "principal-2", 2, 3),
  ]
  try {
    expect(() => acquireCloudRetrievalLease(tenantId, "principal-3", 2, 3)).toThrow(expect.objectContaining({ code: "rate_limited", status: 429 }))
    const app = acquireCloudRetrievalLease(tenantId, "principal-3")
    app.release()
    leases.pop()?.release()
    leases.push(acquireCloudRetrievalLease(tenantId, "principal-3", 2, 3))
  } finally {
    for (const lease of leases) lease.release()
  }
})

test("the tenant limit comes from config for keys only and the App does not read it", () => {
  const session: AuthContext = {
    principal_id: PrincipalIdSchema.parse("principal-total"),
    tenant_id: TenantIdSchema.parse("tenant-total"),
    roles: [],
    entitlements: [],
    capabilities: [],
  }
  expect(retrievalTenantLimit({ MIRABASE_DEVELOPER_TENANT_RATE_MULTIPLIER: "junk" }, session)).toBeUndefined()
  const key = { ...session, api_key: { key_id: "key_total" } }
  expect(retrievalTenantLimit({}, key)).toBe(80)
  expect(retrievalTenantLimit({ MIRABASE_DEVELOPER_TENANT_RATE_MULTIPLIER: "3" }, key)).toBe(24)
})

// Developer API retrieval (search, context) queues briefly when slots are busy; `/v1` still returns 429 at once.

test("a retrieval waits for a busy slot and gets it when a holder releases; the pool is never over-issued", async () => {
  const tenantId = "tenant-retrieval-queue"
  const principalId = "principal-retrieval-queue"
  const holders = [acquireCloudRetrievalLease(tenantId, principalId), acquireCloudRetrievalLease(tenantId, principalId)]
  const waiting = waitForCloudRetrievalLease(tenantId, principalId, { limit: 2, maxWaitMs: 5_000 })
  let settled = false
  void waiting.then(() => { settled = true }, () => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(settled).toBe(false)
  expect(queuedCloudRetrievals(tenantId, principalId)).toBe(1)

  holders[0]?.release()
  const lease = await waiting
  expect(queuedCloudRetrievals(tenantId, principalId)).toBe(0)
  expect(() => acquireCloudRetrievalLease(tenantId, principalId)).toThrow(expect.objectContaining({ status: 429 }))
  lease.release()
  holders[1]?.release()
  acquireCloudRetrievalLease(tenantId, principalId).release()
})

test("a queued retrieval gives up with 429 after the bounded wait and leaves nothing behind", async () => {
  const tenantId = "tenant-retrieval-timeout"
  const principalId = "principal-retrieval-timeout"
  const holder = acquireCloudRetrievalLease(tenantId, principalId, 1)
  try {
    const started = Date.now()
    await expect(waitForCloudRetrievalLease(tenantId, principalId, { limit: 1, maxWaitMs: 40 })).rejects.toMatchObject({
      code: "rate_limited", status: 429, message: "too many concurrent retrieval requests",
    })
    expect(Date.now() - started).toBeGreaterThanOrEqual(35)
    expect(queuedCloudRetrievals(tenantId, principalId)).toBe(0)
  } finally {
    holder.release()
  }
  acquireCloudRetrievalLease(tenantId, principalId, 1).release()
})

test("the retrieval queue is bounded, serves first come first served, and a freed slot goes to the queue before a newcomer", async () => {
  const tenantId = "tenant-retrieval-fifo"
  const principalId = "principal-retrieval-fifo"
  const holder = acquireCloudRetrievalLease(tenantId, principalId, 1)
  const order: number[] = []
  const waiters = Array.from({ length: retrievalWaitersLimit(1) }, (_, index) =>
    waitForCloudRetrievalLease(tenantId, principalId, { limit: 1, maxWaitMs: 5_000 }).then((lease) => { order.push(index); return lease }))
  await expect(waitForCloudRetrievalLease(tenantId, principalId, { limit: 1, maxWaitMs: 5_000 })).rejects.toMatchObject({ status: 429 })
  holder.release()
  for (const waiter of waiters) (await waiter).release()
  expect(order).toEqual(waiters.map((_, index) => index))
})

test("a client that disconnects while queued for a retrieval leaves the queue with 499", async () => {
  const tenantId = "tenant-retrieval-abort"
  const principalId = "principal-retrieval-abort"
  const holder = acquireCloudRetrievalLease(tenantId, principalId, 1)
  const controller = new AbortController()
  const waiting = waitForCloudRetrievalLease(tenantId, principalId, { limit: 1, maxWaitMs: 5_000, signal: controller.signal })
  controller.abort(new DOMException("client gone", "AbortError"))
  await expect(waiting).rejects.toMatchObject({ status: 499, code: "request_aborted" })
  expect(queuedCloudRetrievals(tenantId, principalId)).toBe(0)
  holder.release()
  acquireCloudRetrievalLease(tenantId, principalId, 1).release()
})

test("a full tenant limit rejects with 429 without queueing, and a waiter blocked by it passes the slot on", async () => {
  const tenantId = "tenant-retrieval-total"
  // Tenant limit 1, held by another principal: this principal's own slots are free, yet it is rejected at once.
  const other = acquireCloudRetrievalLease(tenantId, "principal-other", 2, 1)
  await expect(waitForCloudRetrievalLease(tenantId, "principal-me", { limit: 2, tenantLimit: 1, maxWaitMs: 5_000 }))
    .rejects.toMatchObject({ status: 429 })
  expect(queuedCloudRetrievals(tenantId, "principal-me")).toBe(0)
  other.release()

  // Principal limit 1, tenant limit 2: this principal holds one slot and another principal fills the tenant limit. The
  // two waiters are blocked by the tenant limit when their turn comes and each gets 429 instead of waiting on.
  const mine = acquireCloudRetrievalLease(tenantId, "principal-me", 1, 2)
  const filler = acquireCloudRetrievalLease(tenantId, "principal-filler", 1, 2)
  const queued = [0, 1].map(() => waitForCloudRetrievalLease(tenantId, "principal-me", { limit: 1, tenantLimit: 1, maxWaitMs: 5_000 }))
  const started = Date.now()
  mine.release()
  for (const waiter of queued) await expect(waiter).rejects.toMatchObject({ status: 429 })
  expect(Date.now() - started).toBeLessThan(2_000)
  filler.release()
})

test("developer API retrieval routes take slots and wait time from deployment config, and a 1 ms wait means no queueing", async () => {
  const session: AuthContext = {
    principal_id: PrincipalIdSchema.parse("principal-dev-wait"), tenant_id: TenantIdSchema.parse("tenant-dev-wait"),
    roles: [], entitlements: [], capabilities: [],
  }
  const auth = { ...session, api_key: { key_id: "key_wait" } }
  const env = { MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "1" }
  const holder = await waitForDeveloperRetrievalLease(env, auth)
  await expect(waitForDeveloperRetrievalLease(env, auth)).rejects.toMatchObject({ status: 429 })
  // Default wait is 5 seconds: the holder releases after 30 ms and the waiter gets the slot.
  const patient = waitForDeveloperRetrievalLease({ MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "1" }, auth)
  setTimeout(() => { holder.release() }, 30)
  ;(await patient).release()
})

test("the retrieval wait has its own setting, and an explicit slot wait still applies when it is not set", async () => {
  expect(resolveDeveloperLimits({})).toMatchObject({ slotWaitMs: 1000, retrievalSlotWaitMs: 5000 })
  expect(resolveDeveloperLimits({ MIRABASE_DEVELOPER_SLOT_WAIT_MS: "250" })).toMatchObject({ slotWaitMs: 250, retrievalSlotWaitMs: 250 })
  expect(resolveDeveloperLimits({ MIRABASE_DEVELOPER_SLOT_WAIT_MS: "250", MIRABASE_DEVELOPER_RETRIEVAL_SLOT_WAIT_MS: "40" }))
    .toMatchObject({ slotWaitMs: 250, retrievalSlotWaitMs: 40 })
  expect(() => resolveDeveloperLimits({ MIRABASE_DEVELOPER_RETRIEVAL_SLOT_WAIT_MS: "0" })).toThrow(/positive integer/u)

  const auth: AuthContext = {
    principal_id: PrincipalIdSchema.parse("principal-own-wait"), tenant_id: TenantIdSchema.parse("tenant-own-wait"),
    roles: [], entitlements: [], capabilities: [], api_key: { key_id: "key_own_wait" },
  } as AuthContext
  // A long write-slot wait does not make retrieval queue once retrieval has its own, short one.
  const env = { MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "60000", MIRABASE_DEVELOPER_RETRIEVAL_SLOT_WAIT_MS: "1" }
  const holder = await waitForDeveloperRetrievalLease(env, auth)
  await expect(waitForDeveloperRetrievalLease(env, auth)).rejects.toMatchObject({ status: 429 })
  // The plan's slot count is the one enforced: one slot on the plan although the deployment allows eight.
  holder.release()
  const planned = { ...resolveDeveloperLimits({}), retrievalConcurrency: 1 }
  const shortWait = { MIRABASE_DEVELOPER_RETRIEVAL_SLOT_WAIT_MS: "1" }
  const first = await waitForDeveloperRetrievalLease(shortWait, auth, undefined, planned)
  await expect(waitForDeveloperRetrievalLease(shortWait, auth, undefined, planned)).rejects.toMatchObject({ status: 429 })
  ;(await waitForDeveloperRetrievalLease(shortWait, auth, undefined, resolveDeveloperLimits({}))).release()
  first.release()
})


test("the developer answer queue waits 20 seconds by default and follows MIRABASE_ANSWER_LEASE_WAIT_MS when it is set", () => {
  expect(developerAnswerLeaseWaitMs({})).toBe(20_000)
  expect(developerAnswerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: "" })).toBe(20_000)
  expect(developerAnswerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: "0" })).toBe(0)
  expect(developerAnswerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: "2500" })).toBe(2_500)
  expect(developerAnswerLeaseWaitMs({ MIRABASE_ANSWER_LEASE_WAIT_MS: "30001" })).toBe(20_000)
  // With the developer API off the setting keeps its own default.
  expect(answerLeaseWaitMs({})).toBe(10_000)
})

test("developer API answer slots follow the plan (6 by default) while App and console sessions stay at 1", async () => {
  const session = { tenant_id: "tenant-answer-limit", principal_id: "principal-answer-limit", roles: [] } as unknown as Parameters<typeof developerAnswerLeaseLimit>[1]
  const keyed = { ...session, api_key: { id: "key_x" } } as unknown as Parameters<typeof developerAnswerLeaseLimit>[1]
  expect(developerAnswerLeaseLimit({}, session)).toBe(MAX_CLOUD_ANSWERS_PER_PRINCIPAL)
  // With the plan's limits (what the `/v2` rate middleware puts in the request): 6 by default since 2026-11-27.
  // Without them the plan is not known and the caller gets the plan policy's figure for an unknown plan, as for
  // retrieval slots (`hosted-seam/plan-policy.test.ts`).
  expect(developerAnswerLeaseLimit({}, keyed, resolveDeveloperLimits({}))).toBe(6)
  expect(developerAnswerLeaseLimit({}, keyed, planLimits(resolveDeveloperLimits({}), "standard"))).toBe(6)
  const five = { MIRABASE_DEVELOPER_ANSWER_CONCURRENCY: "5" }
  expect(developerAnswerLeaseLimit(five, keyed, resolveDeveloperLimits(five))).toBe(5)
  // A deployment that sets fewer than any plan's figure applies it to every caller.
  const two = { MIRABASE_DEVELOPER_ANSWER_CONCURRENCY: "2" }
  expect(developerAnswerLeaseLimit(two, keyed)).toBe(2)

  // Limit 3: three run at once, the fourth queues and enters when one releases a slot.
  const tenantId = "tenant-answer-three"
  const principalId = "principal-answer-three"
  const held = await Promise.all(Array.from({ length: 3 }, () => waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000, limit: 3 })))
  let entered = false
  const fourth = waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 5_000, limit: 3 }).then((lease) => { entered = true; return lease })
  await Promise.resolve()
  expect(entered).toBe(false)
  held[0]?.release()
  const lease = await fourth
  expect(entered).toBe(true)
  // A caller that passes no limit (the App) still sees 1: this principal already has an answer in flight, so it gets no
  // slot.
  await expect(waitForCloudAnswerLease(tenantId, principalId, { maxWaitMs: 1 })).rejects.toMatchObject({ code: "rate_limited", status: 429 })
  lease.release()
  for (const other of held.slice(1)) other.release()
})
