type Env = Readonly<Record<string, string | undefined>>

/**
 * Deployment switch of the experience layer, phase 0: task records written from
 * an agent's structured trace. Off by default and dependent on the developer API: `resolveDeveloperApiConfig` reads it
 * only after it finds that on, so other deployments that set it are unaffected. Only the literals `on` and `off` are
 * accepted; anything else fails at startup with a message naming only the variable.
 *
 * On, it adds `POST /v2/spaces/{space_id}/tasks` (spec feature `experience`, reconciled as
 * `cloud_developer_experience`), its `/llms.txt` section, and makes `/.mirabase/tasks/…` a user-writable prefix. Off, the
 * route table, the MCP list and `/llms.txt` are those of the baseline, and `/.mirabase/tasks/` stays reserved.
 */
export const EXPERIENCE_ENV = "MIRABASE_EXPERIENCE"

/** Whether the value is something other than `on`, `off` or unset, for the caller's startup error. */
export function invalidExperienceSwitch(env: Env): boolean {
  return !["", "on", "off"].includes(env[EXPERIENCE_ENV]?.trim() ?? "")
}

/** Called by `resolveDeveloperApiConfig`, so only when the developer API is on. */
export function resolveExperience(env: Env): boolean {
  return env[EXPERIENCE_ENV]?.trim() === "on"
}

/** Runtime check where only the environment is at hand: both switches must be the literal `on`. */
export function experienceEnabled(env: Env): boolean {
  return env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && resolveExperience(env)
}
