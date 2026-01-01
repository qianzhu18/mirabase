import type { RuntimeEnvironment } from "./runtime-boundary.js"

/**
 * Strength of the two deployment secrets that are used as keys, not only compared:
 *
 * - `MIRABASE_API_KEY` guards `/metrics` and signs change-feed cursors;
 * - `MIRABASE_OBJECT_STORE_KEY_SECRET` derives object names and, with the local driver, the key that signs upload and
 *   download URLs. Anyone who has seen one signed URL can test guesses of a weak secret offline and then sign URLs.
 *
 * The open build's server refuses to start with a weak one (`developer-server.ts`). The hosted build and the App line
 * only log a warning: their secrets come from a secret manager this code cannot inspect, and a deployment that ran
 * yesterday must still start today.
 */
export const MIN_SECRET_LENGTH = 32
/** A random 32-character value over even a 16-symbol alphabet has fewer than 8 distinct symbols with negligible odds. */
const MIN_DISTINCT_CHARACTERS = 8

export const STRENGTH_CHECKED_SECRETS = ["MIRABASE_API_KEY", "MIRABASE_OBJECT_STORE_KEY_SECRET"] as const

export type WeakSecretReason = "too_short" | "low_entropy"

/** True when the value is one unit repeated, such as `abcdabcdabcd…`: length says little about such a value. */
function isRepeatedUnit(value: string): boolean {
  for (let unit = 1; unit <= value.length / 2; unit += 1) {
    if (value.length % unit === 0 && value.slice(0, unit).repeat(value.length / unit) === value) return true
  }
  return false
}

export function weakSecretReason(value: string): WeakSecretReason | undefined {
  if (value.length < MIN_SECRET_LENGTH) return "too_short"
  if (new Set(value).size < MIN_DISTINCT_CHARACTERS || isRepeatedUnit(value)) return "low_entropy"
  return undefined
}

export type WeakSecret = { readonly variable: (typeof STRENGTH_CHECKED_SECRETS)[number]; readonly reason: WeakSecretReason }

/** The configured secrets that are weak. An unset variable is not reported here: whether it is required is decided elsewhere. */
export function weakSecrets(environment: RuntimeEnvironment): readonly WeakSecret[] {
  return STRENGTH_CHECKED_SECRETS.flatMap((variable) => {
    const value = environment[variable]?.trim()
    if (value === undefined || value === "") return []
    const reason = weakSecretReason(value)
    return reason === undefined ? [] : [{ variable, reason }]
  })
}

/** Names the variables only, never a value: startup failure logs tend to be pasted in full. */
export class WeakSecretError extends Error {
  override readonly name = "WeakSecretError"
}

export function weakSecretMessage(weak: readonly WeakSecret[]): string {
  const described = weak.map(({ variable, reason }) =>
    `${variable} (${reason === "too_short" ? `shorter than ${String(MIN_SECRET_LENGTH)} characters` : "repeats a few characters"})`)
  return `${described.join(" and ")}: use a random value of at least ${String(MIN_SECRET_LENGTH)} characters, for example from \`openssl rand -hex 32\``
}

/**
 * `refuse` throws; `warn` reports through `warn` and lets the process start. Returns the weak secrets found.
 */
export function checkSecretStrength(
  environment: RuntimeEnvironment,
  mode: "refuse" | "warn",
  warn: (message: string, variables: readonly string[]) => void,
): readonly WeakSecret[] {
  const weak = weakSecrets(environment)
  if (weak.length === 0) return weak
  if (mode === "refuse") throw new WeakSecretError(weakSecretMessage(weak))
  warn(weakSecretMessage(weak), weak.map((entry) => entry.variable))
  return weak
}
