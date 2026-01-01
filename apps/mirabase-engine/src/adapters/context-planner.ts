import { isSpendRefused } from "../processing-contracts/balance-insufficient.js"
import { providerOfUrl } from "../observability/provider-calls.js"
import {
  CONTEXT_PLANNER_SYSTEM_PROMPT,
  NOOP_CONTEXT_PLANNER,
  PlannerCache,
  plannerUserPrompt,
  type ContextPlanner,
  type PlannerCallResult,
} from "../recall/context-router/planner.js"
import type { ContextTier } from "../recall/context-router/plan.js"
import { jsonChatOnce, type LlmTelemetryOptions } from "./llm.js"
import { plannerEndpointFromEnv, type LlmEndpoint } from "./llm-protocol.js"

type Env = Readonly<Record<string, string | undefined>>
type PlannedTier = Exclude<ContextTier, "fast">

/**
 * Production implementation of the context planner port (`recall/context-router/planner.ts`).
 *
 * Configuration (all optional):
 * - `MIRABASE_CONTEXT_PLANNER`: `off` (default; rule-based, no model call), `deep` (plan only for the `deep` tier) or
 *   `on` (plan for `standard` and `deep`). Planning improves recall at the cost of precision, tokens and latency; see
 *   `evals/context-plan-v1/README.md`.
 * - `MIRABASE_CONTEXT_PLANNER_TIMEOUT_MS`: hard timeout, 200–5000, default `DEFAULT_PLANNER_TIMEOUT_MS`.
 * - Endpoint: `LLM_PLAN_*`, falling back to the distillation endpoint (`plannerEndpointFromEnv` in `llm-protocol.ts`).
 *
 * An invalid value fails at startup, so a planner believed to be on is never silently off.
 */
export const CONTEXT_PLANNER_ENV = "MIRABASE_CONTEXT_PLANNER"
export const CONTEXT_PLANNER_TIMEOUT_ENV = "MIRABASE_CONTEXT_PLANNER_TIMEOUT_MS"

/**
 * Default hard timeout. Planning runs in parallel with the full-query retrieval; if it does not return in time the
 * request falls back to the rules, so a request waits at most this long. Measurements are in
 * `evals/context-plan-v1/README.md`.
 */
export const DEFAULT_PLANNER_TIMEOUT_MS = 1_500

/**
 * Output cap for a plan. Plans are short; the free-plan reservation uses the cap written in the request
 * (`requestOutputCap`), so it must stay far below the distillation cap of 8192.
 */
const PLANNER_MAX_TOKENS = 400

function plannedTiers(raw: string | undefined): ReadonlySet<PlannedTier> | undefined {
  const value = raw?.trim().toLowerCase() ?? ""
  if (value === "on") return new Set<PlannedTier>(["standard", "deep"])
  if (value === "deep") return new Set<PlannedTier>(["deep"])
  if (value === "" || value === "off") return undefined
  throw new Error(`${CONTEXT_PLANNER_ENV}=${value} is invalid; expected on, deep or off`)
}

export function plannerTimeoutMs(env: Env): number {
  const raw = env[CONTEXT_PLANNER_TIMEOUT_ENV]?.trim() ?? ""
  if (raw === "") return DEFAULT_PLANNER_TIMEOUT_MS
  const value = Number(raw)
  if (Number.isInteger(value) && value >= 200 && value <= 5_000) return value
  throw new Error(`${CONTEXT_PLANNER_TIMEOUT_ENV}=${raw} is invalid; expected an integer from 200 to 5000 (milliseconds)`)
}

/**
 * Adapts a borrowed distillation endpoint for planning: caps output at `PLANNER_MAX_TOKENS`, and disables thinking and
 * requests JSON mode only when the endpoint is known to accept those fields (the DashScope compatible API, or a
 * deployment that already set a thinking switch). With thinking on, one plan costs far more tokens and time. A
 * dedicated endpoint is used as configured.
 */
export function plannerEndpoint(found: { readonly endpoint: LlmEndpoint; readonly explicit: boolean }): LlmEndpoint {
  const { endpoint, explicit } = found
  // A dedicated endpoint keeps its thinking setting, but output is still capped at `PLANNER_MAX_TOKENS`. Under the
  // openai protocol thinking tokens count toward `max_tokens`, so the requested cap equals the reserved cap
  // (`requestOutputCap`). The other two protocols always reserve and send 8192, so they cannot exceed the reservation
  // either.
  if (explicit) return { ...endpoint, maxTokens: Math.min(endpoint.maxTokens ?? PLANNER_MAX_TOKENS, PLANNER_MAX_TOKENS) }
  const dashscope = endpoint.protocol === "openai" && providerOfUrl(endpoint.baseUrl, "openai_compatible") === "dashscope"
  const thinkingOff = endpoint.protocol === "openai" && (dashscope || endpoint.enableThinking !== undefined)
  // A reasoning budget on the borrowed endpoint has no meaning once thinking is off, so it is not sent either.
  const { thinkingBudget, ...withoutBudget } = endpoint
  return {
    ...(thinkingOff || thinkingBudget === undefined ? withoutBudget : endpoint),
    maxTokens: Math.min(endpoint.maxTokens ?? PLANNER_MAX_TOKENS, PLANNER_MAX_TOKENS),
    ...(thinkingOff ? { enableThinking: false } : {}),
    ...(dashscope ? { jsonResponseFormat: "json_object" as const } : {}),
  }
}

/** Extracts the JSON from a model reply; some models wrap it in a ```json fence when JSON mode is off. */
export function plannerJsonText(text: string): string {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  return start >= 0 && end > start ? text.slice(start, end + 1) : text
}

/**
 * Creates the model-backed planner; only the developer API engine installs it (`engine.ts`). Calls are billed under the
 * `context_plan` stage (`PROVIDER_CALL_STAGES`), which counts toward the free plan's `model_tokens`
 * (`LLM_TOKEN_STAGES`).
 */
export function createContextPlannerFromEnv(env: Env, telemetry: LlmTelemetryOptions): ContextPlanner {
  const tiers = plannedTiers(env[CONTEXT_PLANNER_ENV])
  const timeoutMs = plannerTimeoutMs(env)
  if (tiers === undefined) return NOOP_CONTEXT_PLANNER
  const found = plannerEndpointFromEnv(env)
  if (found === undefined) return NOOP_CONTEXT_PLANNER
  const endpoint = plannerEndpoint(found)
  return {
    configured: true,
    tiers,
    timeoutMs,
    model: endpoint.model,
    cache: new PlannerCache(),
    plan: async (input, signal): Promise<PlannerCallResult> => {
      try {
        const result = await jsonChatOnce(endpoint, CONTEXT_PLANNER_SYSTEM_PROMPT, plannerUserPrompt(input), signal, telemetry, "context_plan")
        return result.ok ? { kind: "generated", json: plannerJsonText(result.text) } : { kind: "failed", reason: "error" }
      } catch (error) {
        // The free plan's quota (429) and, with prepaid tokens on, the balance, a key's token limit or the monthly budget (402).
        if (isSpendRefused(error)) return { kind: "failed", reason: "quota" }
        if (signal.aborted) return { kind: "failed", reason: signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "timeout" : "aborted" }
        return { kind: "failed", reason: "error" }
      }
    },
  }
}
