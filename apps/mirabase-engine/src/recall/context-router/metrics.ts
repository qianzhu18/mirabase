import { counter, histogram, type Counter, type Histogram } from "../../observability/metrics.js"
import type { ContextPurpose, ContextSource, ContextTier } from "./plan.js"

/**
 * Evaluation metrics of the context router. Registered on demand and not listed in `metric-defs.ts`: `renderPrometheus`
 * emits HELP/TYPE even for metrics without observations, so listing them there would add lines to `/metrics` of
 * deployments that never call `contextMetrics()`.
 *
 * Label bounds: tier 3, purpose 4, source 6, kind 2, outcome 2, all closed sets. Per-tenant data lives in
 * `context_pack_feedback` and traces.
 */
export type ContextMetrics = {
  readonly packs: Counter
  readonly itemsServed: Counter
  readonly itemsUsed: Counter
  readonly tokens: Counter
  readonly budgetOverruns: Counter
  readonly highScoreOmissions: Counter
  readonly evidenceRedos: Counter
}

let metrics: ContextMetrics | undefined

export function contextMetrics(): ContextMetrics {
  metrics ??= {
    packs: counter("mirabase_context_packs_total", "Context packs returned, by tier and purpose.", ["tier", "purpose"]),
    itemsServed: counter("mirabase_context_items_served_total", "Items returned in context packs, by source.", ["source"]),
    // Divided by the previous counter, this gives the share of items used.
    itemsUsed: counter("mirabase_context_items_used_total", "Items callers reported using, by source.", ["source"]),
    tokens: counter("mirabase_context_tokens_total", "Context pack tokens, by kind: budget asked for, used by the response.", ["kind"]),
    // Must always stay 0: this is not an alert threshold, any increase is a bug.
    budgetOverruns: counter("mirabase_context_budget_overruns_total", "Context packs that exceeded budget_tokens."),
    highScoreOmissions: counter("mirabase_context_high_score_omissions_total", "Context packs that left out a candidate scoring at or above the high-score line."),
    // Times the final recheck found changed evidence and the server rebuilt the pack. `changed_again` means it changed
    // again after the rebuild and the request returned 409.
    evidenceRedos: counter("mirabase_context_evidence_redos_total", "Context packs rebuilt because evidence changed during the request, by outcome.", ["outcome"]),
  }
  return metrics
}

/**
 * Metrics of the planning step (`planner-run.ts`). All labels are closed sets: `outcome` is planned / cache_hit /
 * fallback; `reason` is none / timeout / error / quota / aborted / invalid_json / invalid_schema / no_needs; `tier` is
 * standard / deep. For the coverage check, `outcome` is covered / filled / unfilled / skipped.
 */
export type ContextPlannerMetrics = {
  readonly calls: Counter
  readonly latency: Histogram
  readonly coverage: Counter
}

let plannerMetrics: ContextPlannerMetrics | undefined

const PLANNER_BUCKETS_SECONDS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 5] as const

export function contextPlannerMetrics(): ContextPlannerMetrics {
  plannerMetrics ??= {
    calls: counter("mirabase_context_planner_total", "Context planner outcomes, by tier, outcome and fallback reason.", ["tier", "outcome", "reason"]),
    // Records only real model calls (not cache hits); a timed-out call is recorded up to the deadline.
    latency: histogram("mirabase_context_planner_seconds", "Context planner model call latency, by outcome.", ["outcome"], PLANNER_BUCKETS_SECONDS),
    coverage: counter("mirabase_context_coverage_total", "Deep-tier coverage pass results per planned need, by outcome.", ["outcome"]),
  }
  return plannerMetrics
}

/**
 * The line for high-score omissions. Rerank scores are calibrated to 0–1; this value is provisional. Packs without
 * calibrated scores do not count: neither a `partial` pack nor a `fast` pack has a rerank score as `max_score`, and
 * `fast` must be excluded separately because its `partial` is false.
 */
export const HIGH_SCORE_OMISSION_LINE = 0.7

export type ContextPackObservation = {
  readonly tier: ContextTier
  readonly purpose: ContextPurpose
  readonly itemSources: readonly ContextSource[]
  readonly tokensUsed: number
  readonly budgetTokens: number
  readonly maxOmittedScore: number | null
  readonly partial: boolean
}

/** Call only when the pack is certain to be returned: rounds that end in 409 or a revocation do not count. */
export function observeContextPack(pack: ContextPackObservation): void {
  const recorded = contextMetrics()
  recorded.packs.inc({ tier: pack.tier, purpose: pack.purpose })
  for (const source of pack.itemSources) recorded.itemsServed.inc({ source })
  recorded.tokens.inc({ kind: "budget" }, pack.budgetTokens)
  recorded.tokens.inc({ kind: "used" }, pack.tokensUsed)
  if (pack.tokensUsed > pack.budgetTokens) recorded.budgetOverruns.inc()
  if (pack.tier !== "fast" && !pack.partial && pack.maxOmittedScore !== null && pack.maxOmittedScore >= HIGH_SCORE_OMISSION_LINE) {
    recorded.highScoreOmissions.inc()
  }
}
