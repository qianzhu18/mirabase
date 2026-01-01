import { randomBytes } from "node:crypto"
import type { Hono } from "hono"
import { assertNoAuthContextOverrides, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { EngineError } from "../../engine-error.js"
import { authenticateCloudRequest, readCloudJson, type CloudHonoEnv } from "../http.js"
import { MIRABASE_ENGINE_VERSION, MIRABASE_MCP_PROTOCOL_VERSION } from "../../version.js"
import { mcpSessionId } from "../../request-logs/client.js"
import { mcpClientName } from "./client-identity.js"
import { initializeRequestedVersion, MCP_ASSUMED_PROTOCOL_VERSION, negotiateMcpProtocolVersion, rpcError, type McpPayloadResponse, type McpProtocolNegotiation } from "./protocol.js"

const SERVER_INFO = {
  name: "mirabase",
  version: MIRABASE_ENGINE_VERSION,
} as const

export function acceptsEventStream(value: string | undefined): boolean {
  return value?.split(",").some((entry) => entry.trim().split(";")[0] === "text/event-stream") === true
}

/**
 * `noTransform`: the developer API and public knowledge repositories add `no-transform` so that a proxy at the edge
 * does not compress or rewrite the stream. Without it the headers are unchanged.
 */
export function streamHeaders(protocolVersion: string, noTransform = false): Readonly<Record<string, string>> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": noTransform ? "no-cache, no-transform" : "no-cache",
    "x-accel-buffering": "no",
    "mcp-protocol-version": protocolVersion,
  }
}

export function eventStream(value: unknown): string {
  return `event: message\ndata: ${JSON.stringify(value)}\n\n`
}

/**
 * Streamable HTTP: the client uses GET to ask for an SSE stream only. This server sends no server-initiated messages.
 */
export function wantsOnlyEventStream(value: string | undefined): boolean {
  if (!acceptsEventStream(value)) return false
  return value?.split(",").some((entry) => {
    const type = entry.trim().split(";")[0]
    return type === "application/json" || type === "*/*" || type === "application/*"
  }) !== true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isInitializeWithClientCapabilities(
  value: unknown,
): value is Record<string, unknown> & {
  readonly params: Record<string, unknown> & { readonly capabilities: Record<string, unknown> }
} {
  return isRecord(value)
    && value.jsonrpc === "2.0"
    && value.method === "initialize"
    && isRecord(value.params)
    && isRecord(value.params.capabilities)
}

function isToolCallWithArguments(
  value: unknown,
): value is Record<string, unknown> & { readonly params: Record<string, unknown> } {
  return isRecord(value) && value.method === "tools/call" && isRecord(value.params) && "arguments" in value.params
}

/**
 * `initialize.params.capabilities` in MCP declares the client's protocol capabilities and is not the Mirabase auth
 * context. Only the field name itself is allowed at this standard position; its content is still checked recursively,
 * and the same field name in other methods and batch items is still rejected by the identity override guard.
 *
 * `argumentsCheckedByTools` (the developer API): `params.arguments` of `tools/call` is left to the tool. There every
 * tool is a `/v2` request that runs this same guard on its query and body, so a reserved name inside the arguments
 * (most often a metadata label called `user_id`) comes back as a failed tool result with `code: identity_override`
 * and the next step, which the model can read and act on, instead of a bare HTTP 403 that an MCP client reports as a
 * broken transport and that fails every item of a batch. The envelope (`jsonrpc`, `id`, `method`, the rest of
 * `params`) is still checked here. The catalog served with the developer API off does not set it: its tools do not all pass through such a guard.
 */
function assertNoMcpAuthContextOverrides(payload: unknown, argumentsCheckedByTools: boolean): void {
  const items = Array.isArray(payload) ? payload : [payload]
  const guardPayload = items.map((item) => {
    const skipped = isInitializeWithClientCapabilities(item)
      ? "capabilities"
      : argumentsCheckedByTools && isToolCallWithArguments(item) ? "arguments" : undefined
    if (skipped === undefined || !isRecord(item) || !isRecord(item.params)) return item
    const params = Object.fromEntries(
      Object.entries(item.params).filter(([field]) => field !== skipped),
    )
    return { ...item, params }
  })

  assertNoAuthContextOverrides(Array.isArray(payload) ? guardPayload : guardPayload[0], "body")
  for (const item of items) {
    if (isInitializeWithClientCapabilities(item)) {
      assertNoAuthContextOverrides(item.params.capabilities, "body")
    }
  }
}

/**
 * The layer above the transport: which tools the handshake lists and how one POST is handled. The two routes themselves
 * are independent of the tool surface.
 */
export type McpTransport = {
  /** `source` is the HTTP request, for transports that read its query string (the developer API `?toolsets=`). */
  readonly tools: (auth: AuthContext, source: Request) => readonly unknown[]
  /** `protocolVersion` has a value only when `negotiation` is set: the protocol version this request is answered in. */
  readonly handle: (payload: unknown, auth: AuthContext, source: Request, protocolVersion: string | undefined) => Promise<McpPayloadResponse>
  /**
   * Set by the developer API: negotiates the protocol version per request and uses its own server name. Without it
   * the responses are unchanged.
   */
  readonly negotiation?: McpProtocolNegotiation
  /** Mount path, `/mcp` by default. The developer API toolsets also mount `/mcp/lean` and `/mcp/full`. */
  readonly path?: string
  /**
   * True when every tool passes its arguments to a request that runs the identity override guard itself (the developer
   * API: each tool is a `/v2` request). The transport then checks only the JSON-RPC envelope; see
   * `assertNoMcpAuthContextOverrides`.
   */
  readonly argumentsCheckedByTools?: boolean
  /**
   * Extra headers and status for the response: an `insufficient_scope` tool result carries `WWW-Authenticate` so the
   * client can step up. With `status: 403` the response is a 403 with a JSON body (the JSON-RPC result is still
   * inside), even if the client asked for an event stream, because the specification requires the step-up challenge on
   * HTTP 403. When omitted or `undefined`, the response is unchanged.
   */
  readonly responseExtras?: (auth: AuthContext, response: McpPayloadResponse) => McpResponseExtras | undefined
  /**
   * Set by the developer API (`MIRABASE_MCP_CLIENT_SESSIONS`, on by default): a successful `initialize` is answered
   * with an `Mcp-Session-Id` that names the client (`request-logs/client.ts`), so the requests that follow can be
   * attributed to it. No session state is kept and a request is never refused for its session id; `DELETE` on the path
   * answers 405, which the specification defines as "sessions cannot be ended by the client". When omitted (developer API off,
   * or the switch off), no header is sent and `DELETE` is not handled.
   */
  readonly clientSessions?: boolean
}

export type McpResponseExtras = {
  readonly headers: Readonly<Record<string, string>>
  readonly status?: 403
}

/**
 * Returns the `initialize` request in the payload (single or a batch item). It is the only request the specification
 * allows without an `MCP-Protocol-Version` header.
 */
function initializeRequest(payload: unknown): Record<string, unknown> | undefined {
  const items = Array.isArray(payload) ? payload : [payload]
  return items.find((item): item is Record<string, unknown> => isRecord(item) && item["method"] === "initialize")
}

/** The session header for a single successful `initialize`; empty for anything else. */
function sessionHeaderFor(payload: unknown, response: McpPayloadResponse): Readonly<Record<string, string>> {
  if (Array.isArray(payload) || !isRecord(payload) || payload["method"] !== "initialize") return {}
  if (!isRecord(response) || !("result" in response)) return {}
  const info = isRecord(payload["params"]) && isRecord(payload["params"]["clientInfo"]) ? payload["params"]["clientInfo"] : {}
  const id = mcpSessionId(randomBytes(12).toString("hex"), mcpClientName(info["name"]), typeof info["version"] === "string" ? info["version"] : undefined)
  return id === undefined ? {} : { "Mcp-Session-Id": id }
}

type RequestVersion = { readonly ok: true; readonly version: string } | { readonly ok: false; readonly requested: string }

/**
 * Developer API: determines the protocol version of this request. `initialize` negotiates from the version it asks for.
 * Other requests use the `MCP-Protocol-Version` header: an unsupported version is a 400, and
 * a missing header means `2025-03-26`.
 */
export function requestVersion(negotiation: McpProtocolNegotiation, header: string | undefined, payload: unknown): RequestVersion {
  const initialize = initializeRequest(payload)
  if (initialize !== undefined) return { ok: true, version: negotiateMcpProtocolVersion(negotiation, initializeRequestedVersion(initialize["params"])) }
  if (header === undefined) return { ok: true, version: MCP_ASSUMED_PROTOCOL_VERSION }
  return negotiation.versions.includes(header) ? { ok: true, version: header } : { ok: false, requested: header }
}

/** Same shape as the official SDK server: HTTP 400, JSON-RPC error -32000, null `id`. */
export function unsupportedVersion(negotiation: McpProtocolNegotiation, requested: string) {
  return rpcError(null, {
    code: -32_000,
    message: `Bad Request: Unsupported protocol version: ${requested} (supported versions: ${negotiation.versions.join(", ")})`,
  })
}

export function registerMcpTransport(app: Hono<CloudHonoEnv>, authServices: AuthServices, transport: McpTransport): void {
  const negotiation = transport.negotiation
  const path = transport.path ?? "/mcp"
  const serverInfo = negotiation === undefined ? SERVER_INFO : { name: negotiation.serverName, version: MIRABASE_ENGINE_VERSION }

  app.get(path, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    let headerVersion: string = MIRABASE_MCP_PROTOCOL_VERSION
    if (negotiation !== undefined) {
      const version = requestVersion(negotiation, context.req.header("mcp-protocol-version"), undefined)
      if (!version.ok) return context.json(unsupportedVersion(negotiation, version.requested), 400)
      headerVersion = version.version
    }
    // MCP Streamable HTTP: a server without a server push stream answers 405 to this GET. A 200 with JSON would be
    // parsed by the SDK as an SSE stream, read to the end and retried with backoff.
    if (wantsOnlyEventStream(context.req.header("accept"))) {
      return context.body(null, 405, { Allow: "POST", "Mcp-Protocol-Version": headerVersion })
    }
    return context.json({
      ...serverInfo,
      protocol: negotiation === undefined ? MIRABASE_MCP_PROTOCOL_VERSION : negotiation.versions[0],
      // The developer API adds one field: the supported protocol versions, newest first. Without negotiation the
      // document is unchanged.
      ...(negotiation === undefined ? {} : { protocol_versions: negotiation.versions }),
      transport: "streamable-http",
      tools: transport.tools(auth, context.req.raw),
    }, 200, { "Mcp-Protocol-Version": headerVersion })
  })

  if (transport.clientSessions === true) {
    // Not a route: the operation is not part of the API surface, and the answer is the same for every caller.
    app.use(path, async (context, next) => {
      if (context.req.method !== "DELETE") return next()
      return context.body(null, 405, { Allow: "GET, POST" })
    })
  }

  app.post(path, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const stream = acceptsEventStream(context.req.header("accept"))
    // Without negotiation (developer API off) the header is always `MIRABASE_MCP_PROTOCOL_VERSION`. When parsing fails it is
    // not yet known whether the request is `initialize`, so the header decides.
    let headerVersion: string = negotiation === undefined
      ? MIRABASE_MCP_PROTOCOL_VERSION
      : negotiation.versions.find((version) => version === context.req.header("mcp-protocol-version")) ?? MCP_ASSUMED_PROTOCOL_VERSION
    let payload: unknown
    try {
      // Identity is already verified above. The body is still read under the byte limit for cloud JSON; over the limit
      // returns 413.
      payload = await readCloudJson(context, { content: true, authenticated: true })
    } catch (error) {
      if (error instanceof EngineError && error.status === 400) {
        const body = rpcError(null, { code: -32_700, message: "Parse error" })
        return stream
          ? context.body(eventStream(body), 200, streamHeaders(headerVersion, negotiation !== undefined))
          : context.json(body, 200, { "Mcp-Protocol-Version": headerVersion })
      }
      throw error
    }
    let protocolVersion: string | undefined
    if (negotiation !== undefined) {
      const version = requestVersion(negotiation, context.req.header("mcp-protocol-version"), payload)
      if (!version.ok) return context.json(unsupportedVersion(negotiation, version.requested), 400)
      protocolVersion = version.version
      headerVersion = version.version
    }
    assertNoMcpAuthContextOverrides(payload, transport.argumentsCheckedByTools === true)
    const response = await transport.handle(payload, auth, context.req.raw, protocolVersion)
    // A request with only notifications or responses: the specification requires 202 Accepted without a body.
    if (response === null) {
      return context.body(null, 202, { "Mcp-Protocol-Version": headerVersion })
    }
    const extras = transport.responseExtras?.(auth, response)
    const extra = { ...extras?.headers, ...(transport.clientSessions === true ? sessionHeaderFor(payload, response) : {}) }
    if (extras?.status === 403) return context.json(response, 403, { "Mcp-Protocol-Version": headerVersion, ...extra })
    return stream
      ? context.body(eventStream(response), 200, { ...streamHeaders(headerVersion, negotiation !== undefined), ...extra })
      : context.json(response, 200, { "Mcp-Protocol-Version": headerVersion, ...extra })
  })
}
