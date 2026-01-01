/**
 * `MIRABASE_CONTEXT_ENTRY_SHARE_LIFT` (default `off`): when a source cannot fit a single item under the per-entry
 * share, it is packed again without the share (`packSource` in `assemble.ts`; `route.rules_fired` records
 * `budget:entry_share_lifted:<source>`).
 *
 * Off by default because it trades tokens for recall: it raises recall but lowers the share of returned items that are
 * used and spends more tokens. When off, packing is unchanged. Only `on` and `off` are accepted and anything else fails
 * at startup (`engine.ts` checks once when it builds the engine for the developer API). Only the developer API context
 * router reads it.
 */
export const CONTEXT_ENTRY_SHARE_LIFT_ENV = "MIRABASE_CONTEXT_ENTRY_SHARE_LIFT"

export function contextEntryShareLiftEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const value = env[CONTEXT_ENTRY_SHARE_LIFT_ENV]?.trim().toLowerCase() ?? ""
  if (value === "" || value === "off") return false
  if (value === "on") return true
  throw new Error(`${CONTEXT_ENTRY_SHARE_LIFT_ENV}=${value} is invalid; expected on or off`)
}
