/**
 * Usage fields in provider responses, for the external model call ledger (`observability/provider-calls.ts`).
 *
 * Field names differ per provider. These functions only read the values and check that they are non-negative integers;
 * anything unreadable is undefined, and the caller decides whether to estimate from the text (marked `estimated`) or
 * leave it empty. An unknown shape counts as absent and never fails the call.
 */

export type TokenUsage = {
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  /**
   * Input tokens the provider served from its prompt cache (`usage.prompt_tokens_details.cached_tokens` on
   * OpenAI-compatible endpoints). Already included in `inputTokens`; used only for logging.
   */
  readonly cachedInputTokens?: number | undefined
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function seconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function compact(usage: TokenUsage): TokenUsage | undefined {
  if (usage.inputTokens === undefined && usage.outputTokens === undefined && usage.totalTokens === undefined) {
    return undefined
  }
  return {
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
    ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens }),
  }
}

/**
 * Later fields override earlier ones; fields that do not appear keep the earlier value (streams deliver usage across
 * several frames).
 */
export function mergeUsage(base: TokenUsage | undefined, next: TokenUsage | undefined): TokenUsage | undefined {
  if (next === undefined) return base
  if (base === undefined) return next
  return compact({
    inputTokens: next.inputTokens ?? base.inputTokens,
    outputTokens: next.outputTokens ?? base.outputTokens,
    totalTokens: next.totalTokens ?? base.totalTokens,
    cachedInputTokens: next.cachedInputTokens ?? base.cachedInputTokens,
  })
}

/** Fills in a missing total as input + output, only when both are present. */
export function withTotal(usage: TokenUsage | undefined): TokenUsage | undefined {
  if (usage === undefined || usage.totalTokens !== undefined) return usage
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return usage
  return { ...usage, totalTokens: usage.inputTokens + usage.outputTokens }
}

/**
 * OpenAI-compatible: `usage.prompt_tokens / completion_tokens / total_tokens`. DashScope compatible-mode chat and
 * embeddings (prompt and total only) have the same shape. In streams it is in the last frame (`choices: []`), provided
 * the request sets `stream_options.include_usage`.
 */
export function parseOpenAiUsage(body: unknown): TokenUsage | undefined {
  const usage = objectOf(objectOf(body)?.["usage"])
  if (usage === undefined) return undefined
  return compact({
    inputTokens: count(usage["prompt_tokens"]) ?? count(usage["input_tokens"]),
    outputTokens: count(usage["completion_tokens"]) ?? count(usage["output_tokens"]),
    totalTokens: count(usage["total_tokens"]),
    cachedInputTokens: count(objectOf(usage["prompt_tokens_details"])?.["cached_tokens"]),
  })
}

/**
 * DashScope native interface (multimodal-generation: OCR with positions, ASR): `usage.input_tokens / output_tokens /
 * total_tokens`. Image tokens are already included in `input_tokens`; ASR also reports audio seconds in
 * `usage.seconds`.
 */
export function parseDashscopeNativeUsage(
  body: unknown,
): { readonly tokens: TokenUsage | undefined; readonly seconds: number | undefined } {
  const usage = objectOf(objectOf(body)?.["usage"])
  if (usage === undefined) return { tokens: undefined, seconds: undefined }
  return {
    tokens: compact({
      inputTokens: count(usage["input_tokens"]),
      outputTokens: count(usage["output_tokens"]),
      totalTokens: count(usage["total_tokens"]),
    }),
    seconds: seconds(usage["seconds"]),
  }
}

/** Jina rerank: `usage.total_tokens` (total only). */
export function parseJinaUsage(body: unknown): TokenUsage | undefined {
  const usage = objectOf(objectOf(body)?.["usage"])
  if (usage === undefined) return undefined
  return compact({ totalTokens: count(usage["total_tokens"]) })
}

/**
 * Usage in a stream frame.
 * - openai: the frame carrying usage (usually the last, with `choices: []`).
 * - anthropic: `message_start.message.usage.input_tokens` plus `message_delta.usage.output_tokens`.
 * - gemini: any frame may carry `usageMetadata`; later frames override earlier ones.
 */
export function extractSseUsage(protocol: "openai" | "anthropic" | "gemini", frame: unknown): TokenUsage | undefined {
  const root = objectOf(frame)
  if (root === undefined) return undefined
  if (protocol === "anthropic") {
    if (root["type"] === "message_start") {
      const usage = objectOf(objectOf(root["message"])?.["usage"])
      return usage === undefined ? undefined : compact({
        inputTokens: count(usage["input_tokens"]),
        outputTokens: count(usage["output_tokens"]),
      })
    }
    if (root["type"] === "message_delta") {
      const usage = objectOf(root["usage"])
      return usage === undefined ? undefined : compact({ outputTokens: count(usage["output_tokens"]) })
    }
    return undefined
  }
  if (protocol === "gemini") {
    const usage = objectOf(root["usageMetadata"])
    if (usage === undefined) return undefined
    // Thinking tokens are not in candidates but are billed at the output price, so they are added to output.
    const candidates = count(usage["candidatesTokenCount"])
    const thoughts = count(usage["thoughtsTokenCount"])
    return compact({
      inputTokens: count(usage["promptTokenCount"]),
      outputTokens: candidates === undefined && thoughts === undefined ? undefined : (candidates ?? 0) + (thoughts ?? 0),
      totalTokens: count(usage["totalTokenCount"]),
    })
  }
  return parseOpenAiUsage(root)
}
