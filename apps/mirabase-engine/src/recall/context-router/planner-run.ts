import { contextPlannerMetrics } from "./metrics.js"
import type { ContextTier } from "./plan.js"
import {
  isInvalidPlan,
  parsePlannerOutput,
  plannerCacheKey,
  type ContextNeedsPlan,
  type ContextPlanner,
  type PlannerInput,
} from "./planner.js"

/**
 * Runs one planning step: cache lookup, model call (with a hard deadline), validation and narrowing, metrics. Never
 * throws: a failure is a fallback to the rules with a fixed reason.
 */

export type PlannerFallbackReason =
  | "timeout" | "error" | "quota" | "aborted" | "invalid_json" | "invalid_schema" | "no_needs"

export type PlannerOutcome =
  | { readonly status: "planned"; readonly plan: ContextNeedsPlan; readonly latencyMs: number; readonly cached: boolean }
  | { readonly status: "fallback"; readonly reason: PlannerFallbackReason; readonly latencyMs: number }

/** The entry for `route.rules_fired`. Fixed words only. */
export function plannerRule(outcome: PlannerOutcome): string {
  if (outcome.status === "planned") return outcome.cached ? "planner:cache_hit" : "planner:planned"
  return `planner:fallback:${outcome.reason}`
}

const INVALID_REASON = { not_json: "invalid_json", schema: "invalid_schema", no_needs: "no_needs" } as const

/**
 * How long to keep waiting when the model ignores the abort. After that the plan is discarded, and the call still
 * settles its accounting and releases its reservation in the background.
 */
const SETTLE_GRACE_MS = 250

export async function runContextPlanner(options: {
  readonly planner: ContextPlanner
  readonly input: PlannerInput
  readonly tier: Exclude<ContextTier, "fast">
  readonly tenant: string
  readonly principal: string
  /**
   * Description of the credential (`plannerCredential` in `planner.ts`): the cache and in-flight deduplication are
   * keyed by it.
   */
  readonly credential: string
  readonly signal?: AbortSignal
}): Promise<PlannerOutcome> {
  const { planner, input, tier } = options
  const metrics = contextPlannerMetrics()
  const key = plannerCacheKey({ ...input, tenant: options.tenant, principal: options.principal, credential: options.credential, tier, model: planner.model })
  const cached = planner.cache.get(key)
  if (cached !== undefined) {
    if (isInvalidPlan(cached)) {
      const reason = INVALID_REASON[cached.invalid]
      metrics.calls.inc({ tier, outcome: "fallback", reason })
      return { status: "fallback", reason, latencyMs: 0 }
    }
    metrics.calls.inc({ tier, outcome: "cache_hit", reason: "none" })
    return { status: "planned", plan: cached, latencyMs: 0, cached: true }
  }
  // The same key is already calling the model: wait for that call instead of paying again (concurrent retries with the
  // same credential).
  const pending = planner.cache.inflight.get(key)
  if (pending !== undefined) {
    const shared = await pending
    if (shared.status === "planned") metrics.calls.inc({ tier, outcome: "cache_hit", reason: "none" })
    return shared.status === "planned" ? { ...shared, cached: true } : shared
  }
  const asking = askPlanner(planner, input, tier, key, options.signal)
  planner.cache.inflight.set(key, asking)
  try {
    return await asking
  } finally {
    planner.cache.inflight.delete(key)
  }
}

async function askPlanner(
  planner: ContextPlanner, input: PlannerInput, tier: Exclude<ContextTier, "fast">, key: string, signal: AbortSignal | undefined,
): Promise<PlannerOutcome> {
  const metrics = contextPlannerMetrics()
  const options = { signal }
  const started = performance.now()
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException("context planner timed out", "TimeoutError"))
  }, planner.timeoutMs)
  const onOuterAbort = (): void => controller.abort(options.signal?.reason)
  options.signal?.addEventListener("abort", onOuterAbort, { once: true })
  if (options.signal?.aborted === true) onOuterAbort()
  // The timer is ref'ed: even when the planner implementation ignores the abort signal, this step ends within the
  // deadline plus a short grace period.
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<{ readonly kind: "failed"; readonly reason: "timeout" }>((resolve) => {
    graceTimer = setTimeout(() => resolve({ kind: "failed", reason: "timeout" }), planner.timeoutMs + SETTLE_GRACE_MS)
  })
  let result: Awaited<ReturnType<ContextPlanner["plan"]>>
  try {
    result = await Promise.race([
      planner.plan(input, controller.signal).catch(() => ({ kind: "failed" as const, reason: "error" as const })),
      deadline,
    ])
  } finally {
    clearTimeout(timer)
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    options.signal?.removeEventListener("abort", onOuterAbort)
  }
  const latencyMs = Math.round(performance.now() - started)
  if (result.kind === "failed") {
    const reason: PlannerFallbackReason = timedOut || result.reason === "timeout" ? "timeout" : result.reason
    metrics.calls.inc({ tier, outcome: "fallback", reason })
    metrics.latency.observe({ outcome: "fallback" }, latencyMs / 1_000)
    return { status: "fallback", reason, latencyMs }
  }
  const parsed = parsePlannerOutput(result.json, { tier, sources: input.sources, today: input.today })
  if (parsed.kind === "invalid") {
    planner.cache.set(key, { invalid: parsed.reason })
    const reason = INVALID_REASON[parsed.reason]
    metrics.calls.inc({ tier, outcome: "fallback", reason })
    metrics.latency.observe({ outcome: "fallback" }, latencyMs / 1_000)
    return { status: "fallback", reason, latencyMs }
  }
  planner.cache.set(key, parsed.plan)
  metrics.calls.inc({ tier, outcome: "planned", reason: "none" })
  metrics.latency.observe({ outcome: "planned" }, latencyMs / 1_000)
  return { status: "planned", plan: parsed.plan, latencyMs, cached: false }
}
