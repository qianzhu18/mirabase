import type { Hono } from "hono"
import { z } from "zod"

import type { AuthContext } from "../../access/auth/index.js"
import { runWithInternalCloudAuth } from "../../access/auth/internal-request-context.js"
import { runWithUnusedTagDeletion } from "../internal-tag-deletion.js"
import type { CloudHonoEnv } from "../http.js"
import { currentContext } from "../../observability/context.js"
import { rpcError, rpcSuccess, type JsonRpcId, type JsonRpcResponse } from "./protocol.js"

const ResourceErrorSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    status: z.number().int().min(400).max(599),
    message: z.string().min(1),
    request_id: z.string().min(1),
    retryable: z.boolean(),
    field: z.string().min(1).optional(),
  }).strict(),
}).strict()

export type CloudMcpResourceContext = {
  readonly id: JsonRpcId
  readonly app: Hono<CloudHonoEnv>
  readonly source: Request
  readonly auth: AuthContext
}

export type CloudResourceRequest<T> = {
  readonly method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT"
  readonly path: string
  readonly responseSchema: z.ZodType<T>
  readonly body?: string
  readonly idempotencyKey?: string
  readonly onlyUnusedTag?: true
}

export type CloudResourceError = z.infer<typeof ResourceErrorSchema>["error"]

export type CloudResourceResult<T> =
  | { readonly ok: true; readonly body: T }
  /**
   * `error` is present only when the authoritative route returned a standard error envelope. The caller uses it to
   * decide whether to wait and retry.
   */
  | { readonly ok: false; readonly response: JsonRpcResponse; readonly error?: CloudResourceError; readonly status?: number }

export function forwardedHeaders(
  context: CloudMcpResourceContext,
  request: Pick<CloudResourceRequest<unknown>, "body" | "idempotencyKey">,
): Headers {
  const headers = new Headers()
  for (const name of ["authorization", "traceparent", "x-request-id", "x-mirabase-client"] as const) {
    // A delegated access token is valid only at /mcp. The in-process REST authority receives the
    // already-verified AuthContext through AsyncLocalStorage, never by replaying that public token.
    if (name === "authorization" && context.auth.delegation !== undefined) continue
    const value = context.source.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  // The inner REST request builds its own log context. It reuses the request id resolved by the outer /mcp request
  // (generated there when the header is absent) so that the model call ledger and the logs refer to the same request.
  // The client identifier is forwarded unchanged and validated again by the inner request.
  const outer = currentContext()
  if (outer?.request_id !== undefined) headers.set("x-request-id", outer.request_id)
  if (request.body !== undefined) headers.set("content-type", "application/json")
  if (request.idempotencyKey !== undefined) headers.set("idempotency-key", request.idempotencyKey)
  return headers
}

export async function requestCloudResource<T>(
  context: CloudMcpResourceContext,
  request: CloudResourceRequest<T>,
): Promise<CloudResourceResult<T>> {
  try {
    const dispatch = () => context.app.request(request.path, {
      method: request.method,
      headers: forwardedHeaders(context, request),
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: context.source.signal,
    })
    const guardedDispatch = request.onlyUnusedTag === true ? () => runWithUnusedTagDeletion(dispatch) : dispatch
    const response = context.auth.delegation === undefined
      ? await guardedDispatch()
      : await runWithInternalCloudAuth(context.auth, guardedDispatch)
    const decoded: unknown = await response.json().catch(() => undefined)
    if (response.ok) {
      const parsed = request.responseSchema.safeParse(decoded)
      return parsed.success
        ? { ok: true, body: parsed.data }
        : { ok: false, response: rpcError(context.id, { code: -32_603, message: "Internal error" }) }
    }
    // A standard error envelope from the authoritative route, including 5xx (retrieval timeout 504, dependency
    // unavailable 503), is returned as a tool result, so the agent can read code and retryable and retry or narrow.
    // Only a failure without a parseable envelope becomes protocol error -32603.
    const parsed = ResourceErrorSchema.safeParse(decoded)
    return parsed.success
      ? { ok: false, response: toolResult(context.id, parsed.data, true), error: parsed.data.error, status: response.status }
      : { ok: false, response: rpcError(context.id, { code: -32_603, message: "Internal error" }), status: response.status }
  } catch {
    // This is the JSON-RPC boundary: transport and decoding failures must not
    // escape as an HTML/REST 500 or leak an adapter message to the MCP client.
    return { ok: false, response: rpcError(context.id, { code: -32_603, message: "Internal error" }) }
  }
}

export function cloudMcpToolSuccess(id: JsonRpcId, structuredContent: unknown, markdown?: string): JsonRpcResponse {
  return toolResult(id, structuredContent, false, markdown)
}

/**
 * Errors raised by the tool layer itself use the same tool result as standard error envelopes from the authoritative
 * routes.
 */
export function cloudMcpToolError(id: JsonRpcId, error: CloudResourceError): JsonRpcResponse {
  return toolResult(id, { error }, true)
}

/**
 * Text form of a tool error. Most clients pass only `content[].text` to the model, so code and retryable must be in it.
 */
function errorText(error: CloudResourceError): string {
  return `${error.message} (code: ${error.code}; retryable: ${error.retryable}${error.field === undefined ? "" : `; field: ${error.field}`})`
}

function toolResult(id: JsonRpcId, structuredContent: unknown, isError: boolean, markdown?: string): JsonRpcResponse {
  const error = isError ? ResourceErrorSchema.parse(structuredContent).error : undefined
  const text = error === undefined ? JSON.stringify(structuredContent) : errorText(error)
  return rpcSuccess(id, {
    content: [{ type: "text", text }, ...(markdown === undefined ? [] : [{ type: "text", text: markdown }])],
    structuredContent,
    isError,
    ...(error === undefined ? {} : { _meta: { "dev.mirabase/error": error } }),
  })
}

export async function dispatchCloudResource<T>(
  context: CloudMcpResourceContext,
  request: CloudResourceRequest<T>,
): Promise<JsonRpcResponse> {
  const result = await requestCloudResource(context, request)
  return result.ok ? cloudMcpToolSuccess(context.id, result.body) : result.response
}
