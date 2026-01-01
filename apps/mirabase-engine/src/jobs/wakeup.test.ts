import { describe, expect, test } from "vitest"

import { idleWaiterCount, sleepUntilWork, wakeIdleWorkers } from "./wakeup.js"

describe("sleepUntilWork", () => {
  test("returns true at once when woken", async () => {
    const started = Date.now()
    const sleeping = sleepUntilWork(10_000)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(idleWaiterCount()).toBe(1)
    wakeIdleWorkers()

    expect(await sleeping).toBe(true)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(idleWaiterCount()).toBe(0)
  })

  test("sleeps to the timeout and returns false when nobody wakes it", async () => {
    expect(await sleepUntilWork(20)).toBe(false)
    expect(idleWaiterCount()).toBe(0)
  })

  test("one wake-up wakes every sleeping loop", async () => {
    const sleepers = [sleepUntilWork(10_000), sleepUntilWork(10_000), sleepUntilWork(10_000)]
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(idleWaiterCount()).toBe(3)

    wakeIdleWorkers()
    expect(await Promise.all(sleepers)).toEqual([true, true, true])
    expect(idleWaiterCount()).toBe(0)
  })

  test("a wake-up with no sleeper is a no-op", () => {
    expect(idleWaiterCount()).toBe(0)
    expect(() => wakeIdleWorkers()).not.toThrow()
  })

  test("a loop that woke is not settled again by the next wake-up", async () => {
    const sleeping = sleepUntilWork(10_000)
    await new Promise((resolve) => setTimeout(resolve, 5))
    wakeIdleWorkers()
    await sleeping
    expect(idleWaiterCount()).toBe(0)
    wakeIdleWorkers()
    expect(idleWaiterCount()).toBe(0)
  })
})
