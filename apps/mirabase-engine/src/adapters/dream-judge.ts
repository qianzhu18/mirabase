import { DREAM_JUDGE_SYSTEM_PROMPT, dreamPromptTokens } from "../dreaming/d4-prompt.js"
import { DREAM_JUDGE_PROMPT_VERSION, NOOP_DREAM_JUDGE, NO_DREAM_USAGE, type DreamJudge, type DreamJudgeResult, type DreamUsage } from "../dreaming/d4-judge.js"
import { countContextTokens } from "./context-tokenizer.js"
import {
  createJsonExtractorFromEnv, isFactExtractorConfigured, ProviderCallsAbortedError, type FactExtractor, type LlmTelemetryOptions,
  type ProviderCall,
} from "./llm.js"

/**
 * Production implementation of the dreaming model judge: a third prompt on the same `LLM_*` / `LLM_FALLBACK_*`
 * endpoints, reusing the distillation JSON session (JSON mode, endpoint chain with retries, timeouts, billing hand-back
 * through `ProviderCallsAbortedError`, `providerCalls` telemetry). Telemetry uses the existing `consolidation` stage:
 * `PROVIDER_CALL_STAGES` is a closed set that other consumers read, so no value is added.
 */

/**
 * Reports usage in `countContextTokens` units, the same unit as the token limits in `d4-gates.ts`. `ProviderCall`
 * carries only character counts: a reply with known text is counted exactly, and other replies (discarded retries,
 * failures, aborts) count one token per character, which is close for Chinese and high for English, so limits trip
 * early rather than late.
 */
function usageOf(prompt: string, calls: readonly ProviderCall[], completion?: string): DreamUsage {
  const totalPrompt = promptCharsOf(prompt) * calls.length
  const completionChars = calls.reduce((total, call) => total + call.completionChars, 0)
  const unknownChars = Math.max(0, completionChars - (completion?.length ?? 0))
  const completionTokens = completion === undefined ? completionChars : countContextTokens(completion) + unknownChars
  return {
    modelCalls: calls.length, promptChars: totalPrompt, completionChars,
    estimatedTokens: dreamPromptTokens(prompt) * calls.length + completionTokens,
  }
}

function promptCharsOf(prompt: string): number {
  return DREAM_JUDGE_SYSTEM_PROMPT.length + prompt.length
}

/**
 * Maps a `FactExtractor` result to the three outcomes of the narrow port. Model replies contain user content, so
 * `reason` comes only from adapter reason codes.
 */
export function createDreamJudge(extractor: FactExtractor, model?: string): DreamJudge {
  return {
    configured: true,
    promptVersion: DREAM_JUDGE_PROMPT_VERSION,
    ...(model === undefined ? {} : { model }),
    judge: async (prompt, signal): Promise<DreamJudgeResult> => {
      try {
        const result = await extractor.extractFacts(prompt, signal)
        if (result.kind === "not_configured") return result
        const calls = result.calls ?? (result.kind === "generated" ? [{ completionChars: result.json.length }] : [])
        const usage = usageOf(prompt, calls, result.kind === "generated" ? result.json : undefined)
        return result.kind === "generated"
          ? { kind: "generated", json: result.json, usage }
          : { kind: "failed", reason: result.reason, usage }
      } catch (error) {
        // Abort (timeout, shutdown, lost lease): calls the provider already accepted are still billed. Other errors,
        // such as a cancel before sending, record zero usage.
        if (error instanceof ProviderCallsAbortedError) {
          return { kind: "failed", reason: "aborted", usage: usageOf(prompt, error.calls) }
        }
        if (signal.aborted) return { kind: "failed", reason: "aborted", usage: NO_DREAM_USAGE }
        throw error
      }
    },
  }
}

export function createDreamJudgeFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  telemetry: LlmTelemetryOptions,
): DreamJudge {
  const extractor = createJsonExtractorFromEnv(DREAM_JUDGE_SYSTEM_PROMPT, { ...env }, { ...telemetry, stage: "consolidation" })
  if (!isFactExtractorConfigured(extractor)) return NOOP_DREAM_JUDGE
  const model = env["LLM_MODEL"]?.trim()
  return createDreamJudge(extractor, model === "" ? undefined : model)
}
