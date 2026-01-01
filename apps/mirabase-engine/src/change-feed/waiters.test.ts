import { expect, test } from "vitest"

import { EngineError } from "../engine-error.js"
import { changeCursor, type ChangePage } from "./read.js"
import { waitForChanges } from "./read.js"
import { createChangeWaiterHub, MAX_WAITERS_PER_OWNER } from "./waiters.js"

const LONG = 60_000
const empty: ChangePage = { data: [], cursor: changeCursor({ tenantId: "t", spaceId: "s" }, 0n), has_more: false }
const full: ChangePage = {
  ...empty,
  data: [{ seq: 1, op: "create", entry_id: "ent_1", created_at: "2026-11-06T00:00:00.000000Z" }],
}

test("keeps a notification that arrives after registration and before waiting", async () => {
  const hub = createChangeWaiterHub()
  const waiter = hub.enter({ owner: "k", topic: "a" })
  hub.publish("a")
  await waiter.next(LONG)
  waiter.leave()
})

test("a notification wakes only waiters of its own topic", async () => {
  const hub = createChangeWaiterHub()
  const mine = hub.enter({ owner: "k", topic: "a" })
  const other = hub.enter({ owner: "k", topic: "b" })
  let otherWoke = false
  const pending = other.next(LONG).then(() => { otherWoke = true })
  hub.publish("a")
  await mine.next(LONG)
  expect(otherWoke).toBe(false)
  other.leave()
  await pending
  mine.leave()
})

test("wakes all waiters after a reconnect", async () => {
  const hub = createChangeWaiterHub()
  const waiters = [hub.enter({ owner: "k", topic: "a" }), hub.enter({ owner: "k", topic: "b" })]
  const pending = waiters.map((waiter) => waiter.next(LONG))
  hub.wakeAll()
  await Promise.all(pending)
  for (const waiter of waiters) waiter.leave()
})

test("returns on timeout and on abort", async () => {
  const hub = createChangeWaiterHub()
  const waiter = hub.enter({ owner: "k", topic: "a" })
  await waiter.next(1)
  const abort = new AbortController()
  const pending = waiter.next(LONG, abort.signal)
  abort.abort()
  await pending
  await waiter.next(LONG, abort.signal)
  waiter.leave()
})

test("enforces the per-owner limit with 429, frees the slot on leave and does not affect other owners", () => {
  const hub = createChangeWaiterHub()
  const held = Array.from({ length: MAX_WAITERS_PER_OWNER }, () => hub.enter({ owner: "k", topic: "a" }))
  expect(() => hub.enter({ owner: "k", topic: "b" })).toThrow(expect.objectContaining({
    code: "too_many_waiters", status: 429,
  }) as EngineError)
  hub.enter({ owner: "other", topic: "a" }).leave()
  held[0]?.leave()
  held[0]?.leave()
  const next = hub.enter({ owner: "k", topic: "b" })
  expect(() => hub.enter({ owner: "k", topic: "b" })).toThrow()
  next.leave()
  for (const waiter of held) waiter.leave()
})

function pages(...sequence: readonly ChangePage[]) {
  const queue = [...sequence]
  return { reads: () => queue.length, read: () => Promise.resolve(queue.shift() ?? empty) }
}

test("does not enter the Hub when the first page has content", async () => {
  const hub = createChangeWaiterHub(0)
  const { read } = pages(full)
  await expect(waitForChanges({
    read, reauthorize: () => Promise.reject(new Error("没有等待就不用复查")),
    enter: () => hub.enter({ owner: "k", topic: "a" }), waitMs: 5_000,
  })).resolves.toBe(full)
})

test("does not wait when wait=0", async () => {
  const hub = createChangeWaiterHub(0)
  await expect(waitForChanges({
    read: () => Promise.resolve(empty), reauthorize: () => Promise.resolve(),
    enter: () => hub.enter({ owner: "k", topic: "a" }), waitMs: 0,
  })).resolves.toBe(empty)
})

test("reads again after registering so an event that arrives in between is returned without waiting", async () => {
  const hub = createChangeWaiterHub()
  const { read } = pages(empty, full)
  await expect(waitForChanges({
    read, reauthorize: () => Promise.resolve(), enter: () => hub.enter({ owner: "k", topic: "a" }), waitMs: LONG,
  })).resolves.toBe(full)
  hub.enter({ owner: "k", topic: "a" }).leave()
})

test("finds a missed notification at the recheck interval", async () => {
  const hub = createChangeWaiterHub()
  const { read } = pages(empty, empty, empty, full)
  await expect(waitForChanges({
    read, reauthorize: () => Promise.resolve(), enter: () => hub.enter({ owner: "k", topic: "a" }), waitMs: LONG, recheckMs: 1,
  })).resolves.toBe(full)
})

test("reauthorizes before returning awaited content and frees the slot on failure", async () => {
  const hub = createChangeWaiterHub(1)
  const { read } = pages(empty, full)
  await expect(waitForChanges({
    read, reauthorize: () => Promise.reject(new EngineError("unauthorized", 401, "revoked")),
    enter: () => hub.enter({ owner: "k", topic: "a" }), waitMs: LONG,
  })).rejects.toMatchObject({ code: "unauthorized" })
  hub.enter({ owner: "k", topic: "a" }).leave()
})

test("returns an empty page at the timeout without reauthorizing", async () => {
  const hub = createChangeWaiterHub()
  await expect(waitForChanges({
    read: () => Promise.resolve(empty), reauthorize: () => Promise.reject(new Error("空页不用复查")),
    enter: () => hub.enter({ owner: "k", topic: "a" }), waitMs: 2, recheckMs: 1,
  })).resolves.toBe(empty)
})
