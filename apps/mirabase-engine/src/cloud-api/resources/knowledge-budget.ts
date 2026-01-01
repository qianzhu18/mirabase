import { countContextTokens } from "../../adapters/context-tokenizer.js"

/** Tokens of a value as the response carries it, counted like context packs (`countContextTokens`). */
export function tokensOf(value: unknown): number {
  return countContextTokens(JSON.stringify(value))
}

/**
 * Keeps whole items while the running total stays within the budget; at least one item, so a caller always makes
 * progress. Never cuts an item or a quote in half.
 */
export function fitItems<T>(items: readonly T[], budget: number): { readonly kept: readonly T[]; readonly tokens: number; readonly cut: boolean } {
  const kept: T[] = []
  let tokens = 0
  for (const item of items) {
    const cost = tokensOf(item)
    if (kept.length > 0 && tokens + cost > budget) return { kept, tokens, cut: true }
    kept.push(item)
    tokens += cost
  }
  return { kept, tokens, cut: false }
}

