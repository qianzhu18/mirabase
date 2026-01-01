import type { AuthContext } from "../../access/auth/index.js"
import { keyMetadataScope } from "../key-metadata-scope.js"
import { requestDeveloperResource, requestDeveloperText } from "./developer-bridge.js"
import { parseEntryUri } from "./lean-tools.js"
import { rpcError, rpcSuccess, type JsonRpcId, type JsonRpcResponse } from "./protocol.js"
import type { CloudMcpResourceContext } from "./resource-bridge.js"

/**
 * MCP resources: the memory summary and entries by id. They ship with OAuth (`MIRABASE_MCP_RESOURCES` defaults to
 * `MIRABASE_MCP_OAUTH`). When off, `initialize` does not advertise `resources` and the three methods return `-32601`.
 *
 * All reads go through `/v2`: `MEMORY.md` is rendered per caller (`memory-index-read.ts`, never cached across callers),
 * and Space narrowing, the read root and the key's metadata scope are enforced by that route. There are no
 * subscriptions.
 */
export const MEMORY_SUMMARY_URI = "mirabase://memory/summary"
const SPACE_SUMMARY = /^mirabase:\/\/spaces\/([^/?#]+)\/memory\/summary$/u
const MEMORY_FILE = "/.mirabase/memory/MEMORY.md"

/** `resources` is advertised from this protocol version on. The handshake result for earlier clients is unchanged. */
export const RESOURCES_MIN_PROTOCOL = "2025-03-26"

export function resourcesAdvertised(protocolVersion: string | undefined): boolean {
  return protocolVersion !== undefined && protocolVersion >= RESOURCES_MIN_PROTOCOL
}

/**
 * A key with a metadata scope lists no resources. It could not read them either: the route that reads files by path is
 * not on its allowlist.
 */
export function listMcpResources(auth: AuthContext): readonly unknown[] {
  if (keyMetadataScope(auth) !== undefined) return []
  return [{
    uri: MEMORY_SUMMARY_URI,
    name: "memory-summary",
    title: "Memory summary",
    description: "What is remembered about this user and their default Space (MEMORY.md), rendered for this connection.",
    mimeType: "text/markdown",
  }]
}

export function listMcpResourceTemplates(auth: AuthContext): readonly unknown[] {
  if (keyMetadataScope(auth) !== undefined) return []
  return [
    {
      uriTemplate: "mirabase://spaces/{space_id}/memory/summary", name: "space-memory-summary", title: "Space memory summary",
      description: "MEMORY.md of one Space: space_id is a Space id, default, or ext:<external_id>.", mimeType: "text/markdown",
    },
    {
      uriTemplate: "mirabase://entries/{entry_id}", name: "entry", title: "Stored item",
      description: "The text of one stored item, as cited by mira_search (add ?version=<version_id> for one version).", mimeType: "text/plain",
    },
  ]
}

function notFound(id: JsonRpcId, uri: string): JsonRpcResponse {
  // The code the MCP specification gives for a missing resource. Invisible and missing resources get the same answer.
  return rpcError(id, { code: -32_002, message: "Resource not found", data: { uri } })
}

async function textOf(context: CloudMcpResourceContext, resource: string, query: URLSearchParams): Promise<string | JsonRpcResponse> {
  query.set("view", "text")
  const result = await requestDeveloperResource(context, { method: "GET", path: `${resource}?${query}` })
  if (result.ok) {
    const body = result.body as { readonly text?: unknown }
    return typeof body.text === "string" ? body.text : rpcError(context.id, { code: -32_603, message: "Internal error" })
  }
  if (result.error?.code === "view_not_available") {
    query.set("view", "raw")
    const raw = await requestDeveloperText(context, `${resource}?${query}`)
    if (raw !== undefined) return raw
  }
  if (result.status === 404 || result.status === 403) return notFound(context.id, "")
  return result.response
}

export async function readMcpResource(context: CloudMcpResourceContext, uri: string): Promise<JsonRpcResponse> {
  if (keyMetadataScope(context.auth) !== undefined) return notFound(context.id, uri)
  const space = uri === MEMORY_SUMMARY_URI ? "default" : SPACE_SUMMARY.exec(uri)?.[1]
  let loaded: string | JsonRpcResponse
  let mimeType = "text/markdown"
  if (space !== undefined) {
    let spaceId: string
    try {
      spaceId = decodeURIComponent(space)
    } catch {
      return notFound(context.id, uri)
    }
    loaded = await textOf(context, `/v2/spaces/${encodeURIComponent(spaceId)}/files`, new URLSearchParams({ path: MEMORY_FILE }))
  } else {
    const entry = parseEntryUri(uri)
    if (entry === undefined) return notFound(context.id, uri)
    mimeType = "text/plain"
    loaded = await textOf(context, `/v2/entries/${encodeURIComponent(entry.entryId)}/content`,
      new URLSearchParams(entry.versionId === undefined ? {} : { version: entry.versionId }))
  }
  if (typeof loaded !== "string") {
    return "error" in loaded && loaded.error.code === -32_002 ? notFound(context.id, uri) : loaded
  }
  return rpcSuccess(context.id, { contents: [{ uri, mimeType, text: loaded }] })
}
