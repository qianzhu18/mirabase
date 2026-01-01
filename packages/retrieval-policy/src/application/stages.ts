import type { RecallObservedStage, RecallStageObservation, RecallStageSkipReason } from "../domain/stages.js"

export type RecallStageTimings = {
  readonly start: (stage: RecallObservedStage) => (status: "succeeded" | "failed" | "cancelled") => void
  readonly skip: (stage: RecallObservedStage, reason: RecallStageSkipReason) => void
  readonly snapshot: () => readonly RecallStageObservation[]
}

/** The host supplies a monotonic clock. Overlapping durations must never be summed as total latency. */
export function createRecallStageTimings(now: () => number): RecallStageTimings {
  const origin = now()
  const observations: RecallStageObservation[] = []
  return {
    start(stage) {
      const startedAt = now()
      let finished = false
      return (status) => {
        if (finished) return
        finished = true
        observations.push({ stage, status, offset_ms: startedAt - origin, duration_ms: now() - startedAt })
      }
    },
    skip(stage, reason) {
      observations.push({ stage, status: "skipped", reason, offset_ms: now() - origin, duration_ms: null })
    },
    // Copies prevent late completion from mutating an already returned trace snapshot.
    snapshot: () => observations.map((observation) => ({ ...observation })),
  }
}
