import type { AuthContext, Capability } from "../../access/auth/index.js"

/**
 * Mapping between MCP OAuth scopes and key capabilities. Shared by open code and the hosted authorization server: the
 * server uses it to set the capabilities of a connection's key, and the MCP tool layer uses it to turn a missing
 * capability into the scope to add (step-up).
 *
 * `knowledge:manage` and `tenant_admin` can never be obtained through OAuth: no scope maps to them.
 */
export const MCP_OAUTH_SCOPES = ["mcp:read", "mcp:write", "mcp:memory", "mcp:answer"] as const
export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number]

export const MCP_SCOPE_CAPABILITIES: Readonly<Record<McpOAuthScope, readonly Capability[]>> = {
  "mcp:read": ["knowledge:read"],
  "mcp:write": ["knowledge:write", "memory:candidate"],
  "mcp:memory": ["memory:confirm"],
  "mcp:answer": ["knowledge:answer"],
}

/** Scopes listed in the protected resource metadata: the two a client requests by default. */
export const MCP_DEFAULT_SCOPES: readonly McpOAuthScope[] = ["mcp:read", "mcp:write"]

/**
 * Write capabilities: those removed from a connection's capabilities when it is read-only or the account disabled MCP
 * writes.
 */
export const MCP_WRITE_CAPABILITIES: readonly Capability[] = ["knowledge:write", "memory:candidate", "memory:confirm"]

export function isMcpOAuthScope(value: string): value is McpOAuthScope {
  return (MCP_OAUTH_SCOPES as readonly string[]).includes(value)
}

/** Returns the capabilities a set of scopes grants, deduplicated, in `MCP_OAUTH_SCOPES` order. */
export function capabilitiesForScopes(scopes: readonly string[]): readonly Capability[] {
  const out: Capability[] = []
  for (const scope of MCP_OAUTH_SCOPES) {
    if (!scopes.includes(scope)) continue
    for (const capability of MCP_SCOPE_CAPABILITIES[scope]) if (!out.includes(capability)) out.push(capability)
  }
  return out
}

/** Returns the scope that grants this capability, or `undefined` when OAuth cannot grant it (`knowledge:manage`). */
export function scopeForCapability(capability: Capability): McpOAuthScope | undefined {
  return MCP_OAUTH_SCOPES.find((scope) => MCP_SCOPE_CAPABILITIES[scope].includes(capability))
}

/** Sorts into canonical order and deduplicates: `mcp:read mcp:write …`. */
export function normalizeScopes(scopes: readonly string[]): readonly McpOAuthScope[] {
  return MCP_OAUTH_SCOPES.filter((scope) => scopes.includes(scope))
}

/**
 * Returns the step-up scopes: those the connection holds plus the required one. A client that re-authorizes with the
 * set from the challenge keeps its existing access.
 */
export function stepUpScopes(held: readonly string[], required: McpOAuthScope): readonly McpOAuthScope[] {
  return normalizeScopes([...held, required])
}

/**
 * Returns the address of the protected resource metadata (RFC 9728): resource `https://api.example/mcp/lean` maps to
 * `https://api.example/.well-known/oauth-protected-resource/mcp/lean`.
 */
export function protectedResourceMetadataUrl(resource: string): string {
  const url = new URL(resource)
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname === "/" ? "" : url.pathname}`
}

function quoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`
}

/** Builds `WWW-Authenticate: Bearer …` (RFC 6750 §3). All parameter values are quoted. */
export function bearerChallenge(parameters: Readonly<Record<string, string | undefined>>): string {
  const parts = Object.entries(parameters)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${quoted(value)}`)
  return parts.length === 0 ? "Bearer" : `Bearer ${parts.join(", ")}`
}

/** Returns the MCP OAuth grant when the call came in through an MCP OAuth connection. */
export function oauthGrantOf(auth: AuthContext) {
  return auth.api_key?.oauth
}
