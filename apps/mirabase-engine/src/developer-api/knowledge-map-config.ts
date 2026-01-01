type Env = Readonly<Record<string, string | undefined>>

/**
 * Deployment switch of the knowledge layer (phase 1): `MIRABASE_KNOWLEDGE_MAP`. Off by default and dependent on the
 * developer API: `resolveDeveloperApiConfig` reads it only after it finds that on, so other deployments that set it are
 * unaffected. Only the literals `on` and `off` are accepted; anything else fails at startup with a message naming only
 * the variable.
 *
 * On, it adds four reads (spec feature `knowledge-map`, deployment state `cloud_developer_knowledge`):
 * `GET /v2/spaces/{id}/knowledge` (the map), `GET /v2/spaces/{id}/knowledge/items`, `GET /v2/knowledge/items/{id}` and
 * `POST /v2/spaces/{id}/knowledge/tables/{entry_id}/aggregate`; the virtual file `/.mirabase/knowledge/INDEX.md`; the
 * MCP toolset `knowledge` (`developerKnowledgeMcpTools`); a section of `/llms.txt`; the read-only `origin` field on
 * `/v2/memories`. None calls a model or writes a row. Off, the route table, the MCP list and `/llms.txt` are those of
 * the baseline.
 */
export const KNOWLEDGE_MAP_ENV = "MIRABASE_KNOWLEDGE_MAP"

/** The variable when its value is neither `on` nor `off`, for the caller's startup error. */
export function invalidKnowledgeMapSwitch(env: Env): string | undefined {
  return ["", "on", "off"].includes(env[KNOWLEDGE_MAP_ENV]?.trim() ?? "") ? undefined : KNOWLEDGE_MAP_ENV
}

/** Called by `resolveDeveloperApiConfig` after `invalidKnowledgeMapSwitch`, so only when the developer API is on. */
export function resolveKnowledgeMap(env: Env): boolean {
  return env[KNOWLEDGE_MAP_ENV]?.trim() === "on"
}

/** Runtime check for the virtual file and the `origin` field: both switches must be the literal `on`. */
export function knowledgeMapEnabled(env: Env): boolean {
  return env["MIRABASE_DEVELOPER_API"]?.trim() === "on" && env[KNOWLEDGE_MAP_ENV]?.trim() === "on"
}
