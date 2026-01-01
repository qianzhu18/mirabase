/** Bounded internal observations; never carry queries, identities or provider errors. */
export type RecallObservedStage =
  | "embed" | "vector" | "entry_vector" | "fts" | "facts" | "relations"
  | "fuse" | "authorize" | "rerank" | "diversify" | "final_authorize" | "project"

export type RecallStageSkipReason =
  | "profile_disabled" | "embedding_unavailable" | "cancelled"
  | "budget" | "insufficient_candidates"
  /** Turned off by the caller (`rerank: false` or `tier: "fast"` in the developer API). */
  | "caller"

export type RecallStageObservation = {
  readonly stage: RecallObservedStage
  /** Offset from this observer's monotonic clock origin, not a wall-clock timestamp. */
  readonly offset_ms: number
} & (
  | { readonly status: "succeeded" | "failed" | "cancelled"; readonly duration_ms: number }
  | { readonly status: "skipped"; readonly reason: RecallStageSkipReason; readonly duration_ms: null }
)
