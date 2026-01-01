import { mcpOAuthEnabled, memoryDreamingEnabled } from "./config.js"
import { experienceEnabled } from "./experience-config.js"
import { knowledgeMapEnabled } from "./knowledge-map-config.js"
import { knowledgeTopicsEnabled } from "./knowledge-topics-config.js"
import { memoryLinkingEnabled, memoryProfileEnabled } from "./memory-graph-config.js"

type Env = Readonly<Record<string, string | undefined>>

/**
 * The optional features a `cloud_developer` deployment reports in `GET /.well-known/mirabase` (`features`), so a client
 * can tell "this deployment does not have it" from "this caller may not use it" without probing a route: a console
 * session is refused (403) before routing, whether or not the route exists.
 *
 * A name says what the feature does, never which provider or model runs it. The list is sorted, and names are only
 * added: a client ignores the ones it does not know. Each entry is the same check the feature's own routes and workers
 * use, so the document cannot disagree with the route table.
 */
const FEATURE_CHECKS = [
  ["experience", experienceEnabled],
  ["knowledge_map", knowledgeMapEnabled],
  ["knowledge_topics", knowledgeTopicsEnabled],
  // MCP sign-in (`MIRABASE_MCP_OAUTH`): an agent can connect to `/mcp` by signing in instead of with a key. Clients read
  // it here rather than probing `/.well-known/oauth-protected-resource/mcp`, which is 404 without CORS headers when the
  // switch is off, so a browser logs the probe as a failed cross-origin request. An open build refuses to start with it on.
  ["mcp_oauth", mcpOAuthEnabled],
  // Memory consolidation (`MIRABASE_MEMORY_DREAMING`): the dreaming routes, `dormant` with `marked_at`, and
  // `last_served_at` on distilled memories. Dormancy is a Space setting of dreaming, not a switch of its own.
  ["memory_dreaming", memoryDreamingEnabled],
  ["memory_linking", memoryLinkingEnabled],
  ["memory_profile", memoryProfileEnabled],
] as const satisfies readonly (readonly [string, (env: Env) => boolean])[]

export type DeploymentFeature = (typeof FEATURE_CHECKS)[number][0]

export const DEPLOYMENT_FEATURES: readonly DeploymentFeature[] = FEATURE_CHECKS.map(([name]) => name)

export function deploymentFeatures(env: Env): readonly DeploymentFeature[] {
  return FEATURE_CHECKS.filter(([, enabled]) => enabled(env)).map(([name]) => name)
}
