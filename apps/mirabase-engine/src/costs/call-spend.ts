import type { ProviderCallEstimate } from "../observability/provider-calls.js"
import { costOf, PRICE_TABLE, pricesOn, type PricedUsage, type PriceEntry, type UnitPrices } from "./price-table.js"

/**
 * List-price spend of one provider call, used by the free plan's model quota (`developer-api/model-budget.ts`) and by the
 * deployment-wide model spend metric (`observability/provider-call-tally.ts`, `Mirabase/Costs`). Pure functions over
 * `price-table.ts`, with the same conversion as the cost view (`costOf`).
 */

/**
 * Conservative prices for models or units missing from the price table. Each is at least the most expensive listed
 * price of its kind. Used for the free plan quota and the spend metric; the cost view still reports such usage as
 * unpriced.
 */
export const FALLBACK_PRICES: Required<Pick<UnitPrices, "input_token" | "output_token" | "second" | "page" | "image" | "call">> = {
  input_token: 4 / 1_000_000,
  output_token: 4 / 1_000_000,
  second: 0.0001,
  page: 0.005,
  image: 0.005,
  call: 0.01,
}

/**
 * Prices one day's usage of one model with the price table, exactly as the cost view does (`costOf`). Usage that
 * matches no listed price is priced with `FALLBACK_PRICES` instead of zero.
 */
export function quotaCostOf(table: readonly PriceEntry[], provider: string, model: string, day: string, usage: PricedUsage): number {
  const listed = costOf(pricesOn(table, provider, model, day), usage)
  return listed.priced ? listed.usd : costOf(FALLBACK_PRICES, usage).usd
}

export const toMicros = (usd: number): number => Math.ceil(usd * 1_000_000 - 1e-9)

function nonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.ceil(value) : 0
}

/** The priced usage of one call or estimate: tokens split as reported, units under the unit's name. */
export function pricedUsageOf(estimate: Omit<ProviderCallEstimate, "stage">): PricedUsage {
  const input = nonNegative(estimate.inputTokens)
  const output = nonNegative(estimate.outputTokens)
  const total = nonNegative(estimate.totalTokens) || input + output
  const units = nonNegative(estimate.units)
  return {
    inputTokens: input || (output === 0 ? total : 0),
    outputTokens: output,
    totalTokens: total,
    units: estimate.unit === undefined || units === 0 ? {} : { [estimate.unit]: units },
  }
}

/** Micro-USD of one call at list price on `day` (`YYYY-MM-DD`, UTC). */
export function callMicroUsd(call: Omit<ProviderCallEstimate, "stage">, day: string, table: readonly PriceEntry[] = PRICE_TABLE): number {
  return toMicros(quotaCostOf(table, call.provider, call.model, day, pricedUsageOf(call)))
}
