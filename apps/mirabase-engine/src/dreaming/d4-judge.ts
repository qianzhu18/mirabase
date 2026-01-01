/**
 * Model judge port of D4. The runner knows only this narrow port: a prompt goes in, structured JSON text and usage come
 * out. The production implementation is `adapters/dream-judge.ts`; tests and evaluations use a stub. This file imports
 * neither `cloud-api/` nor the engine.
 */

/**
 * Increment whenever the system prompt (`d4-prompt.ts`) changes: the content cache and recorded fixtures are keyed by
 * it.
 */
export const DREAM_JUDGE_PROMPT_VERSION = 1

export type DreamUsage = {
  readonly modelCalls: number
  readonly promptChars: number
  readonly completionChars: number
  readonly estimatedTokens: number
}

export const NO_DREAM_USAGE: DreamUsage = { modelCalls: 0, promptChars: 0, completionChars: 0, estimatedTokens: 0 }

export type DreamJudgeResult =
  | { readonly kind: "generated"; readonly json: string; readonly usage: DreamUsage }
  | { readonly kind: "not_configured" }
  /** `reason` is a short diagnostic text (`llm status 503`, `aborted`) and never contains user text. */
  | { readonly kind: "failed"; readonly reason: string; readonly usage: DreamUsage }

export type DreamJudge = {
  readonly configured: boolean
  readonly promptVersion: number
  /** Model name of the primary endpoint, for labeling; a fallback endpoint may have served the call. */
  readonly model?: string
  judge(prompt: string, signal: AbortSignal): Promise<DreamJudgeResult>
}

/**
 * No-op implementation for engines of other deployment modes and for deployments with D4 off. It opens no session and sends
 * no request.
 */
export const NOOP_DREAM_JUDGE: DreamJudge = {
  configured: false,
  promptVersion: DREAM_JUDGE_PROMPT_VERSION,
  judge: () => Promise.resolve({ kind: "not_configured" }),
}
