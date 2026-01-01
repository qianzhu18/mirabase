import { TOPIC_NAMING_PROMPT_VERSION, TOPIC_NAMING_SYSTEM_PROMPT } from "./topic-naming-prompt.js"
import { countContextTokens } from "./context-tokenizer.js"
import {
  createJsonExtractorFromEnv, isFactExtractorConfigured, ProviderCallsAbortedError, type FactExtractor, type LlmTelemetryOptions,
  type ProviderCall,
} from "./llm.js"

/**
 * Model port of the knowledge layer's topic naming. The runner (`knowledge/topics/`) knows only this narrow port: a
 * prompt goes in, JSON text and usage come out. The production implementation reuses the distillation JSON session on
 * the same `LLM_*` / `LLM_FALLBACK_*` endpoints (JSON mode, endpoint chain, timeouts, billing hand-back through
 * `ProviderCallsAbortedError`). Every call is admitted through the provider call ledger's reservation (`admit`), so the
 * free plan's monthly quota and daily spend ceiling apply. Telemetry uses the existing `consolidation` stage, which
 * counts toward `model_tokens`: `PROVIDER_CALL_STAGES` is a closed set read by other consumers, so no value is added.
 * The purpose is recorded separately in `llm_usage_events.stage = 'knowledge'` by the runner.
 *
 * Tests and evaluations use a recorded namer (`knowledge/topics/recorded-namer.ts`); no test sends a real request.
 */

export type TopicNamerUsage = {
  readonly modelCalls: number
  readonly promptChars: number
  readonly completionChars: number
  readonly estimatedTokens: number
}

export const NO_TOPIC_NAMER_USAGE: TopicNamerUsage = { modelCalls: 0, promptChars: 0, completionChars: 0, estimatedTokens: 0 }

export type TopicNamerResult =
  | { readonly kind: "generated"; readonly json: string; readonly usage: TopicNamerUsage }
  | { readonly kind: "not_configured" }
  /** `reason` is a short diagnostic text (`llm status 503`, `aborted`) and never contains user text. */
  | { readonly kind: "failed"; readonly reason: string; readonly usage: TopicNamerUsage }

export type TopicNamer = {
  readonly configured: boolean
  readonly promptVersion: number
  /** Model name of the primary endpoint, part of the naming cache key; a fallback endpoint may have served the call. */
  readonly model?: string
  name(prompt: string, signal: AbortSignal): Promise<TopicNamerResult>
}

/** Engines of other deployment modes, and deployments with the switch off: no session, no request. */
export const NOOP_TOPIC_NAMER: TopicNamer = {
  configured: false,
  promptVersion: TOPIC_NAMING_PROMPT_VERSION,
  name: () => Promise.resolve({ kind: "not_configured" }),
}

/** Estimated tokens of one naming prompt (system plus user), in `countContextTokens` units. */
export function topicPromptTokens(prompt: string): number {
  return countContextTokens(TOPIC_NAMING_SYSTEM_PROMPT) + countContextTokens(prompt)
}

function usageOf(prompt: string, calls: readonly ProviderCall[], completion?: string): TopicNamerUsage {
  const completionChars = calls.reduce((total, call) => total + call.completionChars, 0)
  const unknownChars = Math.max(0, completionChars - (completion?.length ?? 0))
  const completionTokens = completion === undefined ? completionChars : countContextTokens(completion) + unknownChars
  return {
    modelCalls: calls.length,
    promptChars: (TOPIC_NAMING_SYSTEM_PROMPT.length + prompt.length) * calls.length,
    completionChars,
    estimatedTokens: topicPromptTokens(prompt) * calls.length + completionTokens,
  }
}

export function createTopicNamer(extractor: FactExtractor, model?: string): TopicNamer {
  return {
    configured: true,
    promptVersion: TOPIC_NAMING_PROMPT_VERSION,
    ...(model === undefined ? {} : { model }),
    name: async (prompt, signal): Promise<TopicNamerResult> => {
      try {
        const result = await extractor.extractFacts(prompt, signal)
        if (result.kind === "not_configured") return result
        const calls = result.calls ?? (result.kind === "generated" ? [{ completionChars: result.json.length }] : [])
        const usage = usageOf(prompt, calls, result.kind === "generated" ? result.json : undefined)
        return result.kind === "generated"
          ? { kind: "generated", json: result.json, usage }
          : { kind: "failed", reason: result.reason, usage }
      } catch (error) {
        if (error instanceof ProviderCallsAbortedError) return { kind: "failed", reason: "aborted", usage: usageOf(prompt, error.calls) }
        if (signal.aborted) return { kind: "failed", reason: "aborted", usage: NO_TOPIC_NAMER_USAGE }
        throw error
      }
    },
  }
}

export function createTopicNamerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  telemetry: LlmTelemetryOptions,
): TopicNamer {
  const extractor = createJsonExtractorFromEnv(TOPIC_NAMING_SYSTEM_PROMPT, { ...env }, { ...telemetry, stage: "consolidation" })
  if (!isFactExtractorConfigured(extractor)) return NOOP_TOPIC_NAMER
  const model = env["LLM_MODEL"]?.trim()
  return createTopicNamer(extractor, model === "" ? undefined : model)
}
