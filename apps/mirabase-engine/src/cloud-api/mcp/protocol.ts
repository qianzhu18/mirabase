import { z } from "zod"
import { hasCapability, type AuthContext, type Capability } from "../../access/auth/index.js"
import type { CloudApiLanes } from "../lanes.js"
import type { CloudMcpToolName } from "./tool-schemas.js"
import { MIRABASE_ENGINE_VERSION, MIRABASE_MCP_PROTOCOL_VERSION } from "../../version.js"

/** Maximum number of items in the JSON-RPC batch of one POST /mcp. */
export const MAX_MCP_BATCH_ITEMS = 32

const JsonRpcIdSchema = z.union([z.string(), z.number(), z.null()])
const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema.optional(),
  method: z.string(),
  params: z.unknown().optional(),
}).strict()
// MCP clients (Cursor, Claude) attach `_meta` and other extension fields on
// tools/call params. `.strict()` rejected those as -32602 and made a healthy
// staging cloud look unreachable. Keep required shape; pass unknown keys through.
const ToolCallParamsSchema = z.object({
  name: z.string(),
  arguments: z.unknown().optional(),
}).passthrough()

export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>
export type JsonRpcError = {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}
export type JsonRpcResponse =
  | { readonly jsonrpc: "2.0"; readonly id: JsonRpcId; readonly result: unknown }
  | { readonly jsonrpc: "2.0"; readonly id: JsonRpcId; readonly error: JsonRpcError }

export type McpToolCall<Name extends string> = {
  readonly id: JsonRpcId
  readonly name: Name
  readonly arguments: unknown
  readonly auth: AuthContext
  /**
   * Protocol version this request is answered in. Set only by catalogs that negotiate the protocol (the developer API).
   */
  readonly protocolVersion?: string
}
export type CloudMcpToolCall = McpToolCall<CloudMcpToolName>
export type McpToolCaller<Name extends string> = (call: McpToolCall<Name>) => Promise<JsonRpcResponse>
export type CloudMcpToolCaller = McpToolCaller<CloudMcpToolName>

/**
 * The tool surface of one `/mcp`. The developer API and the deployment with it off each have their own: the latter's tools use `/v1`, which
 * does not exist on `cloud_developer`, so the developer API has its own list (`developer-tools.ts`) and the two
 * `tools/list` results are independent. The protocol itself (batches, notifications, order of error codes) is shared.
 */
export type McpToolCatalog<Name extends string> = {
  /** `protocolVersion` has a value only when the catalog sets `negotiation`. */
  readonly list: (auth: AuthContext, lanes: CloudApiLanes, protocolVersion?: string) => readonly unknown[]
  readonly definition: (name: string, lanes: CloudApiLanes) => { readonly name: Name; readonly requiredCapability: Capability } | undefined
  readonly allows: (auth: AuthContext, name: Name) => boolean
  /**
   * Includes the internal tool list (`dev.mirabase/internal_tools`, an array of tool names) in `initialize` and
   * `tools/list`. This is a private contract with a first-party gateway, and only the catalog served with the developer
   * API off sets it. The
   * developer API serves arbitrary MCP clients: the specification requires every value of `capabilities.experimental`
   * to be an object, and a strict client rejects a handshake that contains an array, so that catalog must not set it.
   */
  readonly advertisesInternalTools?: boolean
  /**
   * Response when the key lacks the capability a tool needs. The default is JSON-RPC -32003 (developer API off). The developer
   * API sets it because it promises agents that a failed call returns a tool result with code, retryable and next; most
   * clients do not pass protocol-level errors to the model.
   */
  readonly capabilityDenied?: (id: JsonRpcId, capability: Capability, auth: AuthContext) => JsonRpcResponse
  /**
   * Protocol version negotiation and server name. When omitted (developer API off), `initialize` always answers
   * `MIRABASE_MCP_PROTOCOL_VERSION` with server name `mirabase`; `protocol.test.ts` pins the bytes.
   */
  readonly negotiation?: McpProtocolNegotiation
  /**
   * Called once after a successful `initialize` (developer API product analytics: first MCP connection, client name).
   * The implementation swallows its own errors: a handshake must not fail because of analytics.
   */
  readonly onInitialize?: (auth: AuthContext, params: unknown, protocolVersion: string) => Promise<void>
  /**
   * MCP resources, set by the developer API when `MIRABASE_MCP_RESOURCES` is on. When omitted, `initialize` does not
   * advertise `resources` and the three methods return `-32601`. Reading a resource needs the request context, which
   * the transport passes as `readResource` to `handleMcpPayload`.
   */
  readonly resources?: {
    readonly list: (auth: AuthContext) => readonly unknown[]
    readonly templates: (auth: AuthContext) => readonly unknown[]
    /** Whether this protocol version advertises `resources`. */
    readonly advertised: (protocolVersion: string) => boolean
  }
}

/** Implementation of `resources/read`, supplied by the transport with the request context. */
export type McpResourceReader = (id: JsonRpcId, uri: string, auth: AuthContext) => Promise<JsonRpcResponse>

const ResourceReadParamsSchema = z.object({ uri: z.string().min(1).max(4096) }).passthrough()

/**
 * Negotiation per the MCP lifecycle: a requested version that the server supports is echoed; otherwise the server
 * answers with its latest and the client decides whether to disconnect. Afterwards the `MCP-Protocol-Version` header of
 * each request names its version: an unsupported version is a 400, and a missing header means `2025-03-26` per the
 * specification.
 */
export type McpProtocolNegotiation = {
  /** Newest to oldest; the first item is the latest. */
  readonly versions: readonly [string, ...string[]]
  readonly serverName: string
}

/**
 * From 2025-06-18 the specification says to assume this version when a request has no `MCP-Protocol-Version` header and
 * the version is not otherwise known.
 */
export const MCP_ASSUMED_PROTOCOL_VERSION = "2025-03-26"

export function negotiateMcpProtocolVersion(negotiation: McpProtocolNegotiation, requested: unknown): string {
  return typeof requested === "string" && negotiation.versions.includes(requested) ? requested : negotiation.versions[0]
}

/**
 * Extra behavior of the developer API tool surface per protocol version:
 * - `structuredOutput`: `tools/list` carries `outputSchema`, and tools that have one return
 *   `structuredContent` on success.
 * - `inputErrorsAsToolResults`: invalid arguments are an `isError` tool result that the model can see
 *   and correct, not -32602.
 * Earlier versions do neither.
 */
export type McpProtocolFeatures = {
  readonly structuredOutput: boolean
  readonly inputErrorsAsToolResults: boolean
}

export function mcpProtocolFeatures(protocolVersion: string | undefined): McpProtocolFeatures {
  // Versions are YYYY-MM-DD, so string comparison is date comparison.
  const atLeast = (version: string): boolean => protocolVersion !== undefined && protocolVersion >= version
  return { structuredOutput: atLeast("2025-06-18"), inputErrorsAsToolResults: atLeast("2025-11-25") }
}

/** Source of `initialize.result.instructions`. The field is omitted when it returns undefined. */
export type CloudMcpInstructions = (auth: AuthContext) => Promise<string | undefined>
export type CloudMcpInternalTools = (auth: AuthContext) => Promise<readonly CloudMcpToolName[]>
export const INTERNAL_TOOLS_CAPABILITY = "dev.mirabase/internal_tools"

export function rpcSuccess(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result }
}

export function rpcError(id: JsonRpcId, error: JsonRpcError): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error }
}

async function handleRpc<Name extends string>(
  catalog: McpToolCatalog<Name>,
  value: unknown,
  auth: AuthContext,
  lanes: CloudApiLanes,
  callTool: McpToolCaller<Name>,
  instructions: CloudMcpInstructions | undefined,
  internalTools: CloudMcpInternalTools | undefined,
  protocolVersion: string | undefined,
  readResource: McpResourceReader | undefined,
): Promise<JsonRpcResponse | null> {
  const parsed = JsonRpcRequestSchema.safeParse(value)
  if (!parsed.success) return rpcError(null, { code: -32_600, message: "Invalid Request" })
  // JSON-RPC 2.0: a request without an id is a notification and must not be answered. It is deliberately not dispatched
  // either: MCP clients send only notifications/* as notifications, and silently running a tools/call without a receipt
  // (especially a governance operation) is more dangerous than dropping it.
  if (parsed.data.id === undefined) return null
  const id = parsed.data.id

  switch (parsed.data.method) {
    case "initialize": {
      const text = await instructions?.(auth)
      const negotiation = catalog.negotiation
      const negotiated = negotiation === undefined
        ? MIRABASE_MCP_PROTOCOL_VERSION
        : negotiateMcpProtocolVersion(negotiation, initializeRequestedVersion(parsed.data.params))
      await catalog.onInitialize?.(auth, parsed.data.params, negotiated)
      return rpcSuccess(id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: {},
          ...(catalog.resources?.advertised(negotiated) === true ? { resources: {} } : {}),
          ...(catalog.advertisesInternalTools === true
            ? { experimental: { [INTERNAL_TOOLS_CAPABILITY]: await internalTools?.(auth) ?? [] } }
            : {}),
        },
        serverInfo: { name: negotiation?.serverName ?? "mirabase", version: MIRABASE_ENGINE_VERSION },
        ...(text === undefined ? {} : { instructions: text }),
      })
    }
    case "ping":
      return rpcSuccess(id, {})
    case "tools/list":
      return rpcSuccess(id, {
        tools: catalog.list(auth, lanes, protocolVersion),
        ...(catalog.advertisesInternalTools === true
          ? { _meta: { [INTERNAL_TOOLS_CAPABILITY]: await internalTools?.(auth) ?? [] } }
          : {}),
      })
    case "tools/call": {
      const params = ToolCallParamsSchema.safeParse(parsed.data.params)
      if (!params.success) {
        return rpcError(id, { code: -32_602, message: "tools/call params must be an object" })
      }
      // A tool outside the lanes takes the same exit as an unknown tool name: this replica does not have the method. Do
      // not move this after the capability check: a caller without write access would then get -32003 for a missing
      // knowledge:write on a retrieval replica and assume that adding the capability helps, while this replica never
      // accepts writes.
      const definition = catalog.definition(params.data.name, lanes)
      if (definition === undefined) {
        return rpcError(id, { code: -32_601, message: `Unknown tool: ${params.data.name}` })
      }
      if (!catalog.allows(auth, definition.name)) {
        return rpcError(id, {
          code: -32_003,
          message: "Delegation does not permit this action",
        })
      }
      if (!hasCapability(auth, definition.requiredCapability)) {
        if (catalog.capabilityDenied !== undefined) return catalog.capabilityDenied(id, definition.requiredCapability, auth)
        return rpcError(id, {
          code: -32_003,
          message: `Missing required capability: ${definition.requiredCapability}`,
        })
      }
      return callTool({
        id,
        name: definition.name,
        arguments: params.data.arguments ?? {},
        auth,
        ...(protocolVersion === undefined ? {} : { protocolVersion }),
      })
    }
    case "resources/list":
      if (catalog.resources === undefined) break
      return rpcSuccess(id, { resources: catalog.resources.list(auth) })
    case "resources/templates/list":
      if (catalog.resources === undefined) break
      return rpcSuccess(id, { resourceTemplates: catalog.resources.templates(auth) })
    case "resources/read": {
      if (catalog.resources === undefined || readResource === undefined) break
      const params = ResourceReadParamsSchema.safeParse(parsed.data.params)
      if (!params.success) return rpcError(id, { code: -32_602, message: "resources/read params must carry a uri" })
      return readResource(id, params.data.uri, auth)
    }
    default:
      break
  }
  return rpcError(id, { code: -32_601, message: `Method not found: ${parsed.data.method}` })
}

/** Returns `initialize.params.protocolVersion`, or nothing when the shape is wrong. */
export function initializeRequestedVersion(params: unknown): unknown {
  return params !== null && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)["protocolVersion"]
    : undefined
}

export type McpPayloadResponse = JsonRpcResponse | readonly JsonRpcResponse[] | null

export async function handleMcpPayload<Name extends string>(
  catalog: McpToolCatalog<Name>,
  payload: unknown,
  auth: AuthContext,
  lanes: CloudApiLanes,
  callTool: McpToolCaller<Name>,
  instructions?: CloudMcpInstructions,
  internalTools?: CloudMcpInternalTools,
  /**
   * Protocol version this request is answered in, taken by the transport from the `MCP-Protocol-Version` header. Passed
   * only by catalogs that set `negotiation`.
   */
  protocolVersion?: string,
  /** Reads for `resources/read` when the catalog sets `resources`. */
  readResource?: McpResourceReader,
): Promise<McpPayloadResponse> {
  if (!Array.isArray(payload)) return handleRpc(catalog, payload, auth, lanes, callTool, instructions, internalTools, protocolVersion, readResource)
  // JSON-RPC 2.0: an empty batch is an invalid request and gets a single Invalid Request object. No response is
  // reserved for a batch of notifications only.
  if (payload.length === 0) return rpcError(null, { code: -32_600, message: "Invalid Request" })
  // Every item may be a write or a governance action, and all responses are held in memory, so the item count is
  // capped. An oversized batch is rejected whole and no item runs: failing halfway would leave writes without a
  // receipt.
  if (payload.length > MAX_MCP_BATCH_ITEMS) {
    return rpcError(null, { code: -32_600, message: `Invalid Request: batch exceeds ${MAX_MCP_BATCH_ITEMS} items` })
  }
  const responses: JsonRpcResponse[] = []
  for (const item of payload) {
    const response = await handleRpc(catalog, item, auth, lanes, callTool, instructions, internalTools, protocolVersion, readResource)
    if (response !== null) responses.push(response)
  }
  return responses.length === 0 ? null : responses
}
