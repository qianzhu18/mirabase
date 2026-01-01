import { afterEach, beforeEach, expect, test } from "vitest"

import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { publishQueueGauges, QUEUE_GAUGE_STATES, startQueueGauges } from "./queue-gauges.js"
import type { QueueSnapshot, StageDepth } from "./queue-snapshot.js"
import { JOB_STAGES } from "./types.js"

// Queue depth used to exist only as EMF on standard output. A deployment that scrapes `/metrics` could not see a
// backlog at all. Pure functions and a timer: no database.

function stage(name: StageDepth["stage"], lane: StageDepth["lane"], fields: Partial<StageDepth>): StageDepth {
  return { stage: name, lane, due: 0, delayed: 0, paused: 0, running: 0, leaseExpired: 0, stranded: 0, oldestDueSeconds: undefined, ...fields }
}

const BACKED_UP: QueueSnapshot = {
  at: "2026-11-17T09:00:00.000Z",
  stages: [
    // `parse` appears once per lane; the gauges are per stage.
    stage("parse", "fast", { due: 40, running: 2, oldestDueSeconds: 30 }),
    stage("parse", "media", { due: 10, leaseExpired: 1, oldestDueSeconds: 600 }),
    stage("projection", "fast", { due: 890, delayed: 12, stranded: 3, oldestDueSeconds: 1800 }),
    stage("distill", "enrich", { paused: 7 }),
  ],
  tenantsWithDueWork: 2,
  pausedTenants: 1,
  fleet: { processes: 3, slots: 12, busy: 2, window: new Map(), windowMinutes: 15 },
}

const EMPTY: QueueSnapshot = {
  at: "2026-11-17T09:01:00.000Z",
  stages: [],
  tenantsWithDueWork: 0,
  pausedTenants: 0,
  fleet: { processes: 3, slots: 12, busy: 0, window: new Map(), windowMinutes: 15 },
}

beforeEach(() => resetMetrics())
afterEach(() => resetMetrics())

test("a snapshot becomes per-stage depth, oldest age, fleet and a timestamp on /metrics", () => {
  publishQueueGauges(BACKED_UP)
  const text = renderPrometheus()
  expect(text).toContain("# TYPE mirabase_queue_jobs gauge")
  expect(text).toContain('mirabase_queue_jobs{stage="parse",state="due"} 50')
  expect(text).toContain('mirabase_queue_jobs{stage="parse",state="running"} 2')
  expect(text).toContain('mirabase_queue_jobs{stage="parse",state="stuck"} 1')
  expect(text).toContain('mirabase_queue_jobs{stage="projection",state="due"} 890')
  expect(text).toContain('mirabase_queue_jobs{stage="projection",state="delayed"} 12')
  expect(text).toContain('mirabase_queue_jobs{stage="projection",state="stuck"} 3')
  expect(text).toContain('mirabase_queue_jobs{stage="distill",state="paused"} 7')
  expect(text).toContain('mirabase_queue_oldest_due_age_seconds{stage="parse"} 600')
  expect(text).toContain('mirabase_queue_oldest_due_age_seconds{stage="projection"} 1800')
  expect(text).toContain('mirabase_queue_workers{kind="processes"} 3')
  expect(text).toContain('mirabase_queue_workers{kind="slots"} 12')
  expect(text).toContain('mirabase_queue_workers{kind="busy"} 2')
  expect(text).toContain(`mirabase_queue_snapshot_timestamp_seconds ${String(Date.parse(BACKED_UP.at) / 1000)}`)
})

test("every stage and state always has a series, so an alert rule never meets a missing one", () => {
  publishQueueGauges(EMPTY)
  const text = renderPrometheus()
  for (const name of [...JOB_STAGES, "other"]) {
    for (const state of QUEUE_GAUGE_STATES) expect(text).toContain(`mirabase_queue_jobs{stage="${name}",state="${state}"} 0`)
    expect(text).toContain(`mirabase_queue_oldest_due_age_seconds{stage="${name}"} 0`)
  }
  // 13 stages (the twelve job stages and "other") × 5 states: far below the per-metric series cap.
  expect(text.split("\n").filter((line) => line.startsWith("mirabase_queue_jobs{"))).toHaveLength(65)
})

test("a backlog that was worked off goes back to 0 instead of keeping its last value", () => {
  publishQueueGauges(BACKED_UP)
  publishQueueGauges(EMPTY)
  const text = renderPrometheus()
  expect(text).toContain('mirabase_queue_jobs{stage="projection",state="due"} 0')
  expect(text).toContain('mirabase_queue_oldest_due_age_seconds{stage="projection"} 0')
  expect(text).toContain('mirabase_queue_workers{kind="busy"} 0')
})

test("the timer publishes at start, survives a failed read and stops cleanly", async () => {
  let reads = 0
  const gauges = startQueueGauges({
    intervalMs: 3_600_000,
    snapshot: () => {
      reads += 1
      return reads === 2 ? Promise.reject(new Error("database is away")) : Promise.resolve(reads === 1 ? BACKED_UP : EMPTY)
    },
  })
  await gauges.refresh()
  expect(renderPrometheus()).toContain('mirabase_queue_jobs{stage="projection",state="due"} 890')
  await gauges.refresh()
  // The failed round changed nothing; the timestamp still names the last good snapshot.
  expect(renderPrometheus()).toContain('mirabase_queue_jobs{stage="projection",state="due"} 890')
  await gauges.refresh()
  expect(renderPrometheus()).toContain('mirabase_queue_jobs{stage="projection",state="due"} 0')
  await gauges.stop()
  await gauges.refresh()
  expect(reads).toBe(3)
})
