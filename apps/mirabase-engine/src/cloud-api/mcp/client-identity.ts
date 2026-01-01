/**
 * MCP tool calls go through the inner `/v2` again (`mcp/developer-bridge.ts` sets this header) and are attributed to
 * `mcp`. An external client that sets the header only affects product analytics, and makes the forget requests of its
 * conversation batches proposals instead of requests in effect (`cloud-api/entry-ingest.ts`, `conversationDirectives`).
 */
export const MCP_TRANSPORT_HEADER = "x-mirabase-transport"

/**
 * Normalizes `clientInfo.name` from MCP `initialize`: lowercase, letters, digits and hyphens only, at most 40
 * characters. Returns `unknown` when absent.
 */
export function mcpClientName(raw: unknown): string {
  if (typeof raw !== "string") return "unknown"
  const words = raw.normalize("NFKC").toLowerCase().split(/[^a-z0-9]/u).filter((word) => word !== "")
  const name = words.join("-").slice(0, 40)
  return name === "" ? "unknown" : name.endsWith("-") ? name.slice(0, -1) : name
}
