/**
 * Configuration of the forgetting policy (`memory/forgetting.ts` describes the rules). A leaf module: `engine.ts` reads
 * the variable names for its allowlist.
 */

export type ForgettingMode = "off" | "report" | "apply"

export type ForgettingPolicy = {
  /**
   * `sources_gone`, the only rule that erases. `report` (the default) lists what is due and deletes nothing.
   */
  readonly mode: ForgettingMode
  /** `superseded`: always applied; it is what replaces the retirement an edit used to cause at once. */
  readonly staleGraceSeconds: number
  readonly tombstoneRetentionSeconds: number
  /** `unused` never retires or erases: it is `off` or `report`. Decay of unused memories belongs to ranking. */
  readonly unused: { readonly mode: "off" | "report"; readonly days: number }
}

export const MEMORY_FORGETTING_ENV = "MIRABASE_MEMORY_FORGETTING"
export const MEMORY_STALE_GRACE_ENV = "MIRABASE_MEMORY_STALE_GRACE_MINUTES"
export const MEMORY_TOMBSTONE_RETENTION_ENV = "MIRABASE_MEMORY_TOMBSTONE_RETENTION_DAYS"
export const MEMORY_FORGET_UNUSED_ENV = "MIRABASE_MEMORY_FORGET_UNUSED"
export const MEMORY_FORGET_UNUSED_DAYS_ENV = "MIRABASE_MEMORY_FORGET_UNUSED_DAYS"

export const DEFAULT_STALE_GRACE_MINUTES = 360
export const DEFAULT_TOMBSTONE_RETENTION_DAYS = 30
export const DEFAULT_FORGET_UNUSED_DAYS = 180

type EnvMap = Readonly<Record<string, string | undefined>>

function modeOf(env: EnvMap, name: string, fallback: ForgettingMode): ForgettingMode {
  const raw = env[name]?.trim().toLowerCase()
  if (raw === undefined || raw === "") return fallback
  if (raw === "off" || raw === "report" || raw === "apply") return raw
  throw new Error(`${name} must be off, report or apply`)
}

function wholeNumber(env: EnvMap, name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${String(minimum)} and ${String(maximum)}`)
  }
  return value
}

/**
 * Defaults: `superseded` is always on (it is part of keeping memories consistent with their sources, and what it
 * retires stays a tombstone). `sources_gone` reports and erases nothing until an operator sets
 * `MIRABASE_MEMORY_FORGETTING=apply`. `unused` is off; turned on, it only reports.
 */
export function resolveForgettingPolicy(env: EnvMap): ForgettingPolicy {
  const unused = modeOf(env, MEMORY_FORGET_UNUSED_ENV, "off")
  if (unused === "apply") throw new Error(`${MEMORY_FORGET_UNUSED_ENV} must be off or report: unused memories are reported, never deleted`)
  return {
    mode: modeOf(env, MEMORY_FORGETTING_ENV, "report"),
    staleGraceSeconds: wholeNumber(env, MEMORY_STALE_GRACE_ENV, DEFAULT_STALE_GRACE_MINUTES, 0, 60 * 24 * 365) * 60,
    tombstoneRetentionSeconds: wholeNumber(env, MEMORY_TOMBSTONE_RETENTION_ENV, DEFAULT_TOMBSTONE_RETENTION_DAYS, 0, 3650) * 86_400,
    unused: { mode: unused, days: wholeNumber(env, MEMORY_FORGET_UNUSED_DAYS_ENV, DEFAULT_FORGET_UNUSED_DAYS, 1, 3650) },
  }
}
