/**
 * In-process tally of external model calls (the `ProviderCalls` and `ProviderErrors` metrics, and `ModelSpendMicroUsd`
 * in `Mirabase/Costs`, drained once per cycle by `jobs/queue-metrics.ts`). Every HTTP call, including retries and
 * fallback endpoints, is counted through `safeRecord` whether or not the ledger writes it. No labels: the spend is the
 * whole deployment's, every plan and tenant together.
 */
let calls = 0
let errors = 0
let spendMicroUsd = 0

export function tallyProviderCall(outcome: "ok" | "error", microUsd = 0): void {
  calls += 1
  if (outcome === "error") errors += 1
  if (Number.isFinite(microUsd) && microUsd > 0) spendMicroUsd += microUsd
}

export function drainProviderCallTally(): { readonly calls: number; readonly errors: number; readonly spendMicroUsd: number } {
  const value = { calls, errors, spendMicroUsd }
  calls = 0
  errors = 0
  spendMicroUsd = 0
  return value
}
