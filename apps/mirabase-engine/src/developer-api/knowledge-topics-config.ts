type Env = Readonly<Record<string, string | undefined>>

/**
 * Deployment switch of the knowledge layer's background topics (phase 2a, `knowledge/`). Off by default and dependent
 * on the developer API: `resolveDeveloperApiConfig` validates it only after it finds that on, so other deployments that
 * set it are unaffected. Only the literals `on` and `off` are accepted; anything else fails at startup with a message
 * naming only the variable.
 *
 * Off means no statement at all: no worker hook is installed (`knowledgeWorkerOptions` returns `{}`), nothing is
 * scheduled or claimed, and purge issues no statement on the knowledge tables beyond what the developer API already
 * does. On means topics are computed in the background for every Space whose setting is not `off` (no row means on),
 * and one short model call names each new or changed topic.
 *
 * `MIRABASE_KNOWLEDGE_TOPICS_RATE_PER_HOUR`: naming calls per tenant per hour (default 60, 1 to 100000), read only when
 * the switch is on.
 */
export const KNOWLEDGE_TOPICS_ENV = "MIRABASE_KNOWLEDGE_TOPICS"
export const KNOWLEDGE_TOPICS_RATE_ENV = "MIRABASE_KNOWLEDGE_TOPICS_RATE_PER_HOUR"
export const DEFAULT_KNOWLEDGE_TOPICS_RATE_PER_HOUR = 60

export const KNOWLEDGE_TOPICS_ENV_KEYS = [KNOWLEDGE_TOPICS_ENV, KNOWLEDGE_TOPICS_RATE_ENV] as const

/** The variable whose value is invalid, for the caller's startup error; undefined when both are valid. */
export function invalidKnowledgeTopicsSetting(env: Env): string | undefined {
  if (!["", "on", "off"].includes(env[KNOWLEDGE_TOPICS_ENV]?.trim() ?? "")) return KNOWLEDGE_TOPICS_ENV
  const rate = env[KNOWLEDGE_TOPICS_RATE_ENV]?.trim()
  if (rate !== undefined && rate !== "" && parseRate(rate) === undefined) return KNOWLEDGE_TOPICS_RATE_ENV
  return undefined
}

function parseRate(raw: string): number | undefined {
  if (!/^[0-9]{1,6}$/u.test(raw)) return undefined
  const value = Number(raw)
  return value >= 1 && value <= 100_000 ? value : undefined
}

/** Runtime check: both switches must be the literal `on`. */
export function knowledgeTopicsEnabled(env: Env): boolean {
  return env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env[KNOWLEDGE_TOPICS_ENV]?.trim() === "on"
}

export function knowledgeTopicsRatePerHour(env: Env): number {
  const raw = env[KNOWLEDGE_TOPICS_RATE_ENV]?.trim()
  return (raw === undefined || raw === "" ? undefined : parseRate(raw)) ?? DEFAULT_KNOWLEDGE_TOPICS_RATE_PER_HOUR
}
