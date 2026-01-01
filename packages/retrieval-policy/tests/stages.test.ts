import { expect, test } from "vitest"
import { createRecallStageTimings } from "../src/index.js"

test("records overlapping work using start offsets, distinguishing failed, empty success and no call", () => {
  let now = 10
  const timings = createRecallStageTimings(() => now)
  const embed = timings.start("embed")
  now = 12
  const fts = timings.start("fts")
  now = 15
  fts("succeeded")
  now = 30
  embed("failed")
  timings.skip("vector", "embedding_unavailable")
  timings.skip("relations", "profile_disabled")
  expect(timings.snapshot()).toEqual([
    { stage: "fts", status: "succeeded", offset_ms: 2, duration_ms: 3 },
    { stage: "embed", status: "failed", offset_ms: 0, duration_ms: 20 },
    { stage: "vector", status: "skipped", reason: "embedding_unavailable", offset_ms: 20, duration_ms: null },
    { stage: "relations", status: "skipped", reason: "profile_disabled", offset_ms: 20, duration_ms: null },
  ])
})

test("snapshots are detached from late completion and each started operation settles once", () => {
  let now = 0
  const timings = createRecallStageTimings(() => now)
  const finish = timings.start("fts")
  const before = timings.snapshot()
  now = 4
  finish("cancelled")
  now = 9
  finish("succeeded")
  expect(before).toEqual([])
  expect(timings.snapshot()).toEqual([{ stage: "fts", status: "cancelled", offset_ms: 0, duration_ms: 4 }])
})
