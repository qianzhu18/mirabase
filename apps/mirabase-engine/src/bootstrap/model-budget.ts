import type { Db } from "@mirabase/database"

import { developerApiEnabled, resolveDeveloperLimits } from "../developer-api/config.js"
import { createModelBudgetGate } from "../developer-api/model-budget.js"
import { requireHostedPorts } from "../hosted-seam/ports.js"
import type { ProviderCallEventRecorder } from "../lifecycle/provider-call-events.js"

/**
 * Attaches the model quota gate of the developer API free plan to the process's call recorder
 * (`developer-api/model-budget.ts`), so every billed model call is reserved before it is sent (`admitProviderCall`).
 * Without it the recorder's `admit` allows everything and issues no SQL.
 *
 * With prepaid tokens on (`MIRABASE_DEVELOPER_BILLING=on`) the token-charging gate is
 * attached instead; the two gates are never both attached.
 */
export function attachModelBudgetGate(recorder: ProviderCallEventRecorder, db: Db, env: Readonly<Record<string, string | undefined>>): boolean {
  if (!developerApiEnabled(env)) return false
  const limits = resolveDeveloperLimits(env)
  recorder.attachGate(limits.prepaidBilling === true ? requireHostedPorts("prepaid tokens (MIRABASE_DEVELOPER_BILLING)").billing.createModelCallGate(db, limits) : createModelBudgetGate(db, limits))
  return true
}
