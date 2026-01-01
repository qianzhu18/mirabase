/**
 * MCP transport paths of the developer API: `/mcp`, plus `/mcp/lean` and `/mcp/full` when toolsets are on. A leaf
 * module without dependencies, used wherever requests are classified by path: rate limits, request logs, analytics,
 * billing. The public knowledge repository path `/mcp/@{owner}/{slug}` is not included because it does not use that
 * middleware.
 */
export const DEVELOPER_MCP_TRANSPORT_PATHS: ReadonlySet<string> = new Set(["/mcp", "/mcp/lean", "/mcp/full"])

export function isDeveloperMcpTransportPath(path: string): boolean {
  return DEVELOPER_MCP_TRANSPORT_PATHS.has(path)
}
