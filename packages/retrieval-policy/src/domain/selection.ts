/** Outcome of the selection stage, not a claim about all retrieval branches. */
export type RecallRerankOutcome =
  | { readonly status: "skipped"; readonly reason: "insufficient_candidates" | "budget" | "caller" }
  | { readonly status: "succeeded"; readonly scored: boolean }
  | { readonly status: "failed" }

/** Counts from execution. Policy limits remain separate from these actual counts. */
export type RecallSelectionFunnel = {
  readonly candidate_count: number
  readonly authorized_count: number
  readonly rerank: RecallRerankOutcome
  /** Zero when no reranker was called, even if authorized candidates exist. */
  readonly rerank_pool_count: number
  /** Actual topN argument; null when no call was made. */
  readonly rerank_top_n: number | null
  /** Raw provider items and items resolving to pool indices; null without a response. */
  readonly rerank_returned_count: number | null
  readonly rerank_valid_count: number | null
  readonly score_floor_removed_count: number
  /** All scored candidates fell below the floor and the answer path kept this many as low-confidence. */
  readonly score_floor_fallback_count: number
  /** Authorized tail restored when the reranker provides no scores. */
  readonly unscored_refill_count: number
  readonly ranked_count: number
  readonly truncated_count: number
  /** Count after final authority rehydration, before any answer-specific filtering. */
  readonly final_count: number
}
