import { createRecallStageTimings } from "@mirabase/retrieval-policy"
import { expect, test } from "vitest"
import { observeRecallStage, observeRecallStageSync } from "./recall-stage-timing.js"

test("synchronous observation preserves the result and records a thrown failure without swallowing it", () => {
  let now = 0
  const timings = createRecallStageTimings(() => now)
  const value = { count: 0 }
  expect(observeRecallStageSync(timings, "fuse", () => { now = 2; return value })).toBe(value)
  const error = new Error("private failure detail")
  expect(() => observeRecallStageSync(timings, "project", () => { now = 5; throw error })).toThrow(error)
  expect(timings.snapshot()).toEqual([
    { stage: "fuse", status: "succeeded", offset_ms: 0, duration_ms: 2 },
    { stage: "project", status: "failed", offset_ms: 2, duration_ms: 3 },
  ])
})

test.each(["resolved", "rejected"] as const)("async observation waits for cancelled %s work to actually settle", async (outcome) => {
  let now = 0
  const timings = createRecallStageTimings(() => now)
  const request = new AbortController()
  const pendingWork = Promise.withResolvers<readonly string[]>()
  const observed = observeRecallStage(timings, "fts", () => pendingWork.promise, request.signal)
  request.abort()
  now = 9
  expect(timings.snapshot()).toEqual([])
  const error = new Error("private provider diagnostic")
  if (outcome === "resolved") {
    pendingWork.resolve([])
    expect(await observed).toEqual([])
  } else {
    pendingWork.reject(error)
    await expect(observed).rejects.toBe(error)
  }
  expect(timings.snapshot()).toEqual([{ stage: "fts", status: "cancelled", offset_ms: 0, duration_ms: 9 }])
})
