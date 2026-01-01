import { expect, test } from "vitest"

import { resolveWorkerLanes, WORKER_POOL_HEADROOM } from "./worker-connections.js"

test("a worker with pool 10, 4 fast loops and lanes not set keeps the headroom: one loop per slow lane", () => {
  expect(resolveWorkerLanes({ MIRABASE_WORKERS: "4" }, 10, 4)).toEqual({ media: 1, enrich: 1, loops: 6 })
  expect(10 - 6).toBeGreaterThanOrEqual(WORKER_POOL_HEADROOM)
})

test("pools with room keep the defaults of two per slow lane, as before", () => {
  expect(resolveWorkerLanes({}, 12, 4)).toEqual({ media: 2, enrich: 2, loops: 8 }) // pool 12, 4 fast loops
  expect(resolveWorkerLanes({}, 16, 2)).toEqual({ media: 2, enrich: 2, loops: 6 }) // `pnpm dev:stack`
  expect(resolveWorkerLanes({ MIRABASE_MEDIA_WORKERS: "4", MIRABASE_ENRICH_WORKERS: "4" }, 24, 8)).toEqual({ media: 4, enrich: 4, loops: 16 }) // the developer worker
})

test("a lane that is set is kept, and the other one fits around it", () => {
  expect(resolveWorkerLanes({ MIRABASE_MEDIA_WORKERS: "3" }, 14, 4)).toEqual({ media: 3, enrich: 2, loops: 9 })
  expect(resolveWorkerLanes({ MIRABASE_MEDIA_WORKERS: "3" }, 12, 4)).toEqual({ media: 3, enrich: 1, loops: 8 })
})

test("a pool that cannot hold the loops and the headroom fails startup and says what to change", () => {
  expect(() => resolveWorkerLanes({ MIRABASE_MEDIA_WORKERS: "2", MIRABASE_ENRICH_WORKERS: "2" }, 10, 4)).toThrow(/MIRABASE_DB_POOL_SIZE=10.*at least 12/u)
  expect(() => resolveWorkerLanes({}, 8, 4)).toThrow(/at least 10/u)
  expect(() => resolveWorkerLanes({ MIRABASE_MEDIA_WORKERS: "x" }, 30, 4)).toThrow(/MIRABASE_MEDIA_WORKERS/u)
})
