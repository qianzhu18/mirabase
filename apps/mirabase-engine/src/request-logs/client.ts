/**
 * The kind of client that sent a request: name and version are recognized from `User-Agent`, and the raw string is not
 * stored (it can be long or carry the caller's own identifiers). Unrecognized clients are `other` and a missing header
 * is `unknown`. The names are a closed set that the console filters and displays by.
 */
export const REQUEST_LOG_CLIENTS = [
  "sdk-typescript", "sdk-python", "cli", "mcp", "console", "curl", "browser", "postman", "python", "node", "go", "other", "unknown",
] as const
export type RequestLogClient = (typeof REQUEST_LOG_CLIENTS)[number]

/**
 * `name` is set only for `mcp`, when the request carries the session id this service issued at `initialize`: the name
 * the MCP client gave in `clientInfo`, normalized. `version` is then that client's version (absent when it gave none).
 */
export type DetectedClient = { readonly client: RequestLogClient; readonly version?: string; readonly name?: string }

const VERSION = /^[0-9A-Za-z.+_-]{1,32}$/u

const PRODUCTS: readonly (readonly [RegExp, RequestLogClient])[] = [
  [/^mirabase-node\/(\S+)/u, "sdk-typescript"],
  [/^mirabase-python\/(\S+)/u, "sdk-python"],
  [/^mirabase-cli\/(\S+)/u, "cli"],
  [/^curl\/(\S+)/u, "curl"],
  [/^PostmanRuntime\/(\S+)/u, "postman"],
  [/^(?:python-requests|python-httpx|aiohttp|Python-urllib)\/(\S+)/u, "python"],
  [/^(?:node|undici|node-fetch|axios)(?:\/(\S+))?/u, "node"],
  [/^Go-http-client\/(\S+)/u, "go"],
]

const MCP_SESSION = /^ms1_[0-9a-f]{24}_([a-z0-9][a-z0-9-]{0,39})(?:_([0-9A-Za-z][0-9A-Za-z.+_-]{0,31}))?$/u

/**
 * The `Mcp-Session-Id` issued in answer to `initialize` on the developer API's MCP endpoints. The service keeps no
 * session state: the id is a random part followed by the client's own name and version from `clientInfo`, so that
 * later requests of the session can be attributed to that client on any replica. It carries no authority (every
 * request is authenticated by its credential) and nothing the client did not send itself. `name` is the normalized
 * name (`mcpClientName`); a name that is not known gives a session without one.
 */
export function mcpSessionId(random: string, name: string, clientVersion: string | undefined): string | undefined {
  const version = clientVersion?.trim().replace(/[^0-9A-Za-z.+_-]/gu, "").replace(/^[^0-9A-Za-z]+/u, "").slice(0, 32) ?? ""
  const id = `ms1_${random}_${name}${version === "" ? "" : `_${version}`}`
  return MCP_SESSION.test(id) ? id : undefined
}

/** Reads the client back from a session id. Anything this service would not have issued is ignored, never rejected. */
export function mcpSessionClient(sessionId: string | undefined | null): { readonly name: string; readonly version?: string } | undefined {
  if (sessionId === undefined || sessionId === null || sessionId.length > 128) return undefined
  const match = MCP_SESSION.exec(sessionId)
  const name = match?.[1]
  if (name === undefined || name === "unknown") return undefined
  return { name, ...(match?.[2] === undefined ? {} : { version: match[2] }) }
}

function version(raw: string | undefined): { readonly version?: string } {
  return raw !== undefined && VERSION.test(raw) ? { version: raw } : {}
}

/**
 * `via` is the marker set by the developer API's MCP forwarding: a tool call becomes an in-process `/v2` request whose
 * client is the MCP client. With the session id of that client (`mcpSession`), the name and version are the ones it gave
 * in `initialize`. Without one (a client that does not send the header back, or a session opened before this service
 * issued ids), the version is the first product token of its `User-Agent` (such as `claude-code/2.0.1`), cut to 32
 * characters, and there is no name.
 */
export function detectClient(
  userAgent: string | undefined, via: "mcp" | "console" | undefined, mcpSession?: string | null,
): DetectedClient {
  const agent = userAgent?.trim() ?? ""
  if (via === "console") return { client: "console" }
  if (via === "mcp") {
    const session = mcpSessionClient(mcpSession)
    if (session !== undefined) return { client: "mcp", name: session.name, ...(session.version === undefined ? {} : { version: session.version }) }
    const product = /^([0-9A-Za-z._-]{1,24}\/[0-9A-Za-z.+_-]{1,24})/u.exec(agent)?.[1]
    return { client: "mcp", ...(product === undefined ? {} : { version: product.slice(0, 32) }) }
  }
  if (agent === "") return { client: "unknown" }
  for (const [pattern, client] of PRODUCTS) {
    const match = pattern.exec(agent)
    if (match !== null) return { client, ...version(match[1]) }
  }
  if (/^Mozilla\//u.test(agent)) return { client: "browser" }
  return { client: "other" }
}
