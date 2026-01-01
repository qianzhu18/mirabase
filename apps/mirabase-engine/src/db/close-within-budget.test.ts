import { expect, test, vi } from "vitest"

import { closeWithinBudget } from "./close-within-budget.js"

const never = (): Promise<void> => new Promise<void>(() => {})

test("returns at the deadline when closing the pool hangs", async () => {
  vi.useFakeTimers()
  try {
    const closeDb = vi.fn(never)
    const done = closeWithinBudget(async () => {}, closeDb, 3_000)
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(done).resolves.toBe(false)
    expect(closeDb).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

test("closing the pool still starts after the worker drain used the whole budget, but is not awaited", async () => {
  vi.useFakeTimers()
  try {
    const closeDb = vi.fn(never)
    const done = closeWithinBudget(never, closeDb, 3_000)
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(done).resolves.toBe(false)
    expect(closeDb).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

test("reports completion when both steps are fast", async () => {
  await expect(closeWithinBudget(async () => {}, async () => {}, 3_000)).resolves.toBe(true)
})
