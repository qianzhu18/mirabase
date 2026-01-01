type Env = Readonly<Record<string, string | undefined>>

/**
 * Deployment switches of the two read-only memory views. Both are off by default and depend on the developer API:
 * `resolveDeveloperApiConfig` reads them only after it finds that on, so other deployments that set them are
 * unaffected. Only the literals `on` and `off` are accepted; anything else fails at startup with a message naming only
 * the variable.
 *
 * - `MIRABASE_MEMORY_LINKING`: `GET /v2/memories/{id}/related`, `POST /v2/spaces/{id}/memory/graph` and the MCP tool
 *   `mira.memory.related` (spec feature `memory-linking`).
 * - `MIRABASE_MEMORY_PROFILE`: `GET /v2/spaces/{id}/profile`, the virtual file `/.mirabase/memory/PROFILE.md` and the
 *   MCP tool `mira.profile.get` (spec feature `memory-profile`).
 *
 * Neither calls a model, writes a row or changes an existing response: with both off the route table, the MCP list
 * and `/llms.txt` are those of the baseline.
 */
export const MEMORY_LINKING_ENV = "MIRABASE_MEMORY_LINKING"
export const MEMORY_PROFILE_ENV = "MIRABASE_MEMORY_PROFILE"

export const MEMORY_GRAPH_ENV_KEYS = [MEMORY_LINKING_ENV, MEMORY_PROFILE_ENV] as const

/** The variable whose value is neither `on` nor `off`, for the caller's startup error. */
export function invalidMemoryGraphSwitch(env: Env): string | undefined {
  return MEMORY_GRAPH_ENV_KEYS.find((name) => !["", "on", "off"].includes(env[name]?.trim() ?? ""))
}

function resolveSwitch(env: Env, name: string): boolean {
  return env[name]?.trim() === "on"
}

export type MemoryGraphConfig = { readonly memoryLinking: boolean; readonly memoryProfile: boolean }

/** Called by `resolveDeveloperApiConfig` after `invalidMemoryGraphSwitch`, so only when the developer API is on. */
export function resolveMemoryGraphConfig(env: Env): MemoryGraphConfig {
  return { memoryLinking: resolveSwitch(env, MEMORY_LINKING_ENV), memoryProfile: resolveSwitch(env, MEMORY_PROFILE_ENV) }
}

/** Runtime check for the relation reads (the feature list of the handshake): both switches must be the literal `on`. */
export function memoryLinkingEnabled(env: Env): boolean {
  return env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env[MEMORY_LINKING_ENV]?.trim() === "on"
}

/** Runtime check for the virtual profile file and the feature list: both switches must be the literal `on`. */
export function memoryProfileEnabled(env: Env): boolean {
  return env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env[MEMORY_PROFILE_ENV]?.trim() === "on"
}
