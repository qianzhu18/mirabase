/**
 * Price table for model providers, versioned by effective date.
 *
 * Every price is a placeholder copied from the provider's public price page (`sourceUrl`), without discounts, free
 * allowances, packs or tax; the provider's statement is authoritative. To confirm or change a price, do not edit an old
 * row: add a row with the same provider / model / unit and a new `effectiveFrom`, and increment `PRICE_TABLE_VERSION`.
 * Each ledger row is priced as of the day it happened; price changes are not retroactive.
 *
 * The table lives in code so that changes are reviewed and kept in history.
 *
 * An effective date is always UTC midnight: cost is aggregated per UTC day before pricing, and only a day boundary
 * keeps that equal to pricing per row.
 */

export type PriceUnit = "input_token" | "output_token" | "total_token" | "call" | "image" | "page" | "second"

export type PriceEntry = {
  /** Same value set as `provider_call_events.provider` in the ledger. */
  readonly provider: string
  /** The model string recorded in the ledger (the one actually sent). Aliases with the same price each get a row. */
  readonly model: string
  readonly unit: PriceUnit
  /** Price per `per` units. */
  readonly price: number
  readonly per: number
  readonly currency: "USD"
  /** `YYYY-MM-DD`; takes effect at UTC midnight. */
  readonly effectiveFrom: string
  readonly sourceUrl: string
  /** false marks a placeholder price that has not been confirmed. */
  readonly confirmed: boolean
  readonly note?: string
}

export const PRICE_TABLE_VERSION = "2026-11-27.1"

const MODEL_STUDIO_PRICING = "https://www.alibabacloud.com/help/en/model-studio/model-pricing"
const JINA_PRICING = "https://jina.ai/pricing"
const PER_MILLION = 1_000_000
/**
 * The ledger starts with migration 0071; prices start on the earliest possible ledger day so existing rows are priced.
 */
const SEED_FROM = "2026-10-01"

function tokens(
  provider: string,
  model: string,
  input: number,
  output: number | undefined,
  sourceUrl: string,
  note?: string,
): readonly PriceEntry[] {
  const base = { provider, model, per: PER_MILLION, currency: "USD" as const, effectiveFrom: SEED_FROM, sourceUrl, confirmed: false }
  return [
    { ...base, unit: "input_token", price: input, ...(note === undefined ? {} : { note }) },
    ...(output === undefined ? [] : [{ ...base, unit: "output_token" as const, price: output, ...(note === undefined ? {} : { note }) }]),
  ]
}

function perToken(provider: string, model: string, price: number, sourceUrl: string, note: string): PriceEntry {
  return { provider, model, unit: "total_token", price, per: PER_MILLION, currency: "USD", effectiveFrom: SEED_FROM, sourceUrl, confirmed: false, note }
}

function perSecond(model: string, price: number, note: string): PriceEntry {
  return {
    provider: "dashscope", model, unit: "second", price, per: 1, currency: "USD",
    effectiveFrom: SEED_FROM, sourceUrl: MODEL_STUDIO_PRICING, confirmed: false, note,
  }
}

export const PRICE_TABLE: readonly PriceEntry[] = [
  ...tokens("dashscope", "text-embedding-v4", 0.07, undefined, MODEL_STUDIO_PRICING, "Singapore list price; 1M free tokens for 90 days not modelled"),
  // Distillation and answers: qwen-flash and qwen-plus at the 0–256K tier, thinking off.
  ...tokens("dashscope", "qwen-flash", 0.05, 0.4, MODEL_STUDIO_PRICING, "0-256K input tier"),
  ...tokens("dashscope", "qwen-flash-2025-07-28", 0.05, 0.4, MODEL_STUDIO_PRICING, "0-256K input tier"),
  ...tokens("dashscope", "qwen-plus", 0.4, 1.2, MODEL_STUDIO_PRICING, "0-256K input tier, non-thinking output (thinking output is 4.00)"),
  ...tokens("dashscope", "qwen-plus-latest", 0.4, 1.2, MODEL_STUDIO_PRICING, "0-256K input tier, non-thinking output (thinking output is 4.00)"),
  // Distillation (and answers where no answer model is configured) on the hosted service. International (Singapore)
  // list prices read from the pricing page on 2026-11-27; thinking and non-thinking output cost the same.
  // qwen3.7-flash is tiered by the input of one request (32K-256K: 0.10 / 0.40, 256K-1M: 0.20 / 0.80); the table holds
  // one price per model and distillation requests stay under 32K, so the first tier is listed.
  ...tokens("dashscope", "qwen3.7-flash-2026-07-15", 0.03, 0.13, MODEL_STUDIO_PRICING, "International (Singapore), 0-32K input tier; larger requests cost more"),
  ...tokens("dashscope", "qwen3.8-flash", 0.15, 0.47, MODEL_STUDIO_PRICING, "International (Singapore), single tier 0-1M"),
  ...tokens("dashscope", "qwen-vl-ocr", 0.07, 0.16, MODEL_STUDIO_PRICING),
  ...tokens("dashscope", "qwen-vl-ocr-2025-11-20", 0.07, 0.16, MODEL_STUDIO_PRICING),
  // ASR: USD 0.000035 per second (0.126 per hour). The model strings recorded by the engine are internal names priced
  // the same.
  perSecond("qwen3-asr-flash", 0.000035, "10 h free not modelled"),
  perSecond("qwen3-asr-flash-filetrans", 0.000035, "10 h free not modelled"),
  perSecond("qwen-audio-3.0-asr-flash", 0.000035, "engine model id; assumed priced as qwen3-asr-flash, confirm"),
  perSecond("qwen-audio-3.1-asr-flash-filetrans", 0.000035, "engine model id; assumed priced as qwen3-asr-flash-filetrans, confirm"),
  // Rerank: the fallback qwen3-rerank costs USD 0.10 per million tokens; the primary Jina model is priced from its
  // token pack.
  perToken("dashscope", "qwen3-rerank", 0.1, MODEL_STUDIO_PRICING, "Singapore list price; 1M free tokens not modelled"),
  perToken("jina", "jina-reranker-v3.5", 0.05, JINA_PRICING, "token pack USD 50 / 1B tokens; 11B pack is 0.0455 per 1M"),
  perToken("jina", "jina-reranker-v3", 0.05, JINA_PRICING, "token pack USD 50 / 1B tokens; 11B pack is 0.0455 per 1M"),
]

const DAY = /^\d{4}-\d{2}-\d{2}$/

/**
 * Validates the price table: date shape, positive prices, no duplicate (provider, model, unit, effective date). Run by
 * tests and at startup.
 */
export function validatePriceTable(table: readonly PriceEntry[]): readonly string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const entry of table) {
    const key = `${entry.provider}/${entry.model}/${entry.unit}/${entry.effectiveFrom}`
    if (seen.has(key)) problems.push(`duplicate ${key}`)
    seen.add(key)
    if (!DAY.test(entry.effectiveFrom) || Number.isNaN(Date.parse(`${entry.effectiveFrom}T00:00:00Z`))) problems.push(`effectiveFrom is not a UTC day: ${key}`)
    if (!(Number.isFinite(entry.price) && entry.price >= 0)) problems.push(`price is not a non-negative number: ${key}`)
    if (!(Number.isFinite(entry.per) && entry.per > 0)) problems.push(`per is not positive: ${key}`)
    if (!/^https:\/\//u.test(entry.sourceUrl)) problems.push(`sourceUrl is not https: ${key}`)
  }
  return problems
}

/** Unit prices (per single unit) of a model on a given UTC day. A missing unit is undefined. */
export type UnitPrices = Partial<Record<PriceUnit, number>>

export function pricesOn(table: readonly PriceEntry[], provider: string, model: string, day: string): UnitPrices {
  const out: UnitPrices = {}
  const chosen = new Map<PriceUnit, PriceEntry>()
  for (const entry of table) {
    if (entry.provider !== provider || entry.model !== model || entry.effectiveFrom > day) continue
    const current = chosen.get(entry.unit)
    if (current === undefined || current.effectiveFrom < entry.effectiveFrom) chosen.set(entry.unit, entry)
  }
  for (const [unit, entry] of chosen) out[unit] = entry.price / entry.per
  return out
}

/** Usage of one model on one day. Tokens are already normalized per row in SQL (see `cost-facts.ts`). */
export type PricedUsage = {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly units: Partial<Record<"calls" | "images" | "pages" | "seconds", number>>
}

const UNIT_PRICE: Record<"calls" | "images" | "pages" | "seconds", PriceUnit> = {
  calls: "call",
  images: "image",
  pages: "page",
  seconds: "second",
}

/**
 * Usage × unit price:
 * - Separate input / output prices are used when present; with only a total price, total tokens are priced (rerank).
 * - Per-call, per-image, per-page and per-second units are added when priced.
 * - Usage that matches no price gives `priced = false`; it is reported as unpriced, not as zero cost.
 */
export function costOf(prices: UnitPrices, usage: PricedUsage): { readonly usd: number; readonly priced: boolean } {
  let usd = 0
  let matched = false
  const hasTokens = usage.inputTokens > 0 || usage.outputTokens > 0 || usage.totalTokens > 0
  if (prices.input_token !== undefined || prices.output_token !== undefined) {
    usd += usage.inputTokens * (prices.input_token ?? 0) + usage.outputTokens * (prices.output_token ?? 0)
    matched = true
  } else if (prices.total_token !== undefined) {
    usd += usage.totalTokens * prices.total_token
    matched = true
  }
  let hasUnits = false
  for (const [unit, amount] of Object.entries(usage.units) as [keyof typeof UNIT_PRICE, number][]) {
    if (!(amount > 0)) continue
    hasUnits = true
    const price = prices[UNIT_PRICE[unit]]
    if (price !== undefined) {
      usd += amount * price
      matched = true
    }
  }
  return { usd, priced: matched || (!hasTokens && !hasUnits) }
}
