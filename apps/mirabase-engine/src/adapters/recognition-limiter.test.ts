import { expect, test } from "vitest"

import { createRecognitionLimiter } from "./parsers.js"

// Releasing with `running -= 1` before waking the queued caller, which only does `running += 1` after its await
// resumes, leaves a microtask gap: a new caller sees `running < limit` and enters, so limit + 1 commands run at once
// and the head of the queue is overtaken.
//
// The schedule is deterministic: A's task is a bare promise, so once it resolves, the continuation of `await task()` in
// the limiter (X, including finally) is queued at once, and queueMicrotask then places C's arrival right after X.
// Microtasks are FIFO, so C lands exactly between X releasing and B resuming.

test("a released slot is handed to the queued caller atomically, so no extra task slips in", async () => {
  const limit = createRecognitionLimiter(1)
  const started: string[] = []
  let active = 0
  let maxActive = 0
  const enter = (name: string): void => {
    started.push(name)
    active += 1
    maxActive = Math.max(maxActive, active)
  }

  const releaseA = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  const releaseC = Promise.withResolvers<void>()

  // Return the bare promise without `.then`: one more then adds a microtask, C would run before X, and the test would
  // miss the gap.
  const a = limit(() => {
    enter("A")
    return releaseA.promise
  })
  const b = limit(async () => {
    enter("B")
    await releaseB.promise
    active -= 1
  })
  // A holds the slot and B is queued.
  await Promise.resolve()
  expect(started).toEqual(["A"])

  let c: Promise<void> | undefined
  // A's work is done; the count is decremented here rather than after its promise, for the reason above.
  active -= 1
  releaseA.resolve()
  queueMicrotask(() => {
    c = limit(async () => {
      enter("C")
      await releaseC.promise
      active -= 1
    })
  })
  await a

  // Give B and C each a chance to enter.
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
  expect(started).toEqual(["A", "B"])
  expect(maxActive).toBe(1)

  releaseB.resolve()
  await b
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
  expect(started).toEqual(["A", "B", "C"])
  expect(maxActive).toBe(1)

  releaseC.resolve()
  await c
  expect(active).toBe(0)
})

test("the slot is really returned once the queue drains, and later callers enter directly", async () => {
  const limit = createRecognitionLimiter(2)
  let active = 0
  let maxActive = 0
  const run = (): Promise<void> =>
    limit(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await Promise.resolve()
      active -= 1
    })

  await Promise.all([run(), run(), run(), run(), run()])
  expect(maxActive).toBe(2)
  expect(active).toBe(0)

  // All slots are free at the end: two callers enter together without waiting.
  const gate = Promise.withResolvers<void>()
  let entered = 0
  const held = [1, 2].map(() => limit(async () => { entered += 1; await gate.promise }))
  await Promise.resolve()
  expect(entered).toBe(2)
  gate.resolve()
  await Promise.all(held)
})

test("a task that throws still hands over its slot and does not starve the queue", async () => {
  const limit = createRecognitionLimiter(1)
  const failing = limit(() => Promise.reject(new Error("recognizer crashed")))
  const next = limit(() => Promise.resolve("ran"))
  await expect(failing).rejects.toThrow("recognizer crashed")
  await expect(next).resolves.toBe("ran")
})
