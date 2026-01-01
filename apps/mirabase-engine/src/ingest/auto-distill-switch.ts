type EnvMap = Readonly<Record<string, string | undefined>>

/**
 * Environment variable name of the auto-distillation switch. Deployment templates should set it explicitly (`on` /
 * `off`).
 */
export const AUTO_DISTILL_ENV = "MIRABASE_AUTO_DISTILL"

const ENABLED_VALUES = new Set(["on", "1", "true", "yes"])
const DISABLED_VALUES = new Set(["off", "0", "false", "no"])

/**
 * Returns whether auto-distillation is on. Unset or empty defaults to on. When off, publishing does not enqueue
 * distillation and already queued jobs do not call the model.
 *
 * Only explicit on and off values are accepted; anything else throws, because this switch controls model spend and a
 * misspelled off value must not leave distillation running. `createEngine` calls this before opening the database, so a
 * bad value fails at startup rather than inside a job.
 */
export function autoDistillEnabled(env: EnvMap): boolean {
  const raw = env[AUTO_DISTILL_ENV]?.trim().toLowerCase()
  if (raw === undefined || raw === "") return true
  if (ENABLED_VALUES.has(raw)) return true
  if (DISABLED_VALUES.has(raw)) return false
  throw new Error(
    `${AUTO_DISTILL_ENV}=${env[AUTO_DISTILL_ENV]?.trim()} is not recognised; expected on / off, true / false, 1 / 0 or yes / no (unset means on)`,
  )
}
