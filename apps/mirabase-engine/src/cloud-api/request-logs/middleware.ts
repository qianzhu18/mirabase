import type { Context, MiddlewareHandler } from "hono"

import { isDeveloperMcpTransportPath } from "../mcp/paths.js"
import { EngineError } from "../../engine-error.js"
import { newId } from "../../ids.js"
import { AuthBoundaryError } from "../../access/auth/index.js"
import type { CloudHonoEnv } from "../http.js"
import { detectClient, type DetectedClient } from "../../request-logs/client.js"
import type { RequestLogRecord, RequestLogSink } from "../../request-logs/sink.js"

/**
 * What a request leaves in the request log and routes can add to: the retrieval trace id and the error code at the end
 * of a streamed answer. Stored as `requestLog` on the context, only by the developer API. A streamed answer sends its
 * headers before the stream ends: the route calls `defer()` and then calls the returned function when the stream
 * finishes, and the row is written and the duration measured at that point.
 */
export type RequestLogState = {
  traceId?: string
  errorCode?: string
  defer(): (outcome?: { readonly errorCode?: string }) => void
}

/**
 * Records the trace id from a route (`trace_id` of search, `pack_id` of context and answer). Does nothing outside the
 * developer API.
 */
export function noteRequestTrace(context: Context<CloudHonoEnv>, traceId: string): void {
  const state = context.get("requestLog")
  if (state !== undefined) state.traceId = traceId
}

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/u
const ROUTE_MAX = 200

/**
 * Returns the error code: first from the error thrown by the handler (`context.error`), otherwise from an envelope
 * written by other middleware, by reading the response body (only for 4xx/5xx).
 */
async function errorCodeOf(context: Context<CloudHonoEnv>): Promise<string | undefined> {
  const error = context.error
  if (error instanceof EngineError || error instanceof AuthBoundaryError) return ERROR_CODE.test(error.code) ? error.code : undefined
  const response = context.res
  if (response.headers.get("content-type")?.startsWith("application/json") !== true) return undefined
  const body = await response.clone().json().catch(() => undefined) as { error?: { code?: unknown } } | undefined
  const code = body?.error?.code
  return typeof code === "string" && ERROR_CODE.test(code) ? code : undefined
}

/**
 * The Space a request was about, as the server resolved it. The raw path segment is kept only when the request
 * succeeded and the segment is a Space id: a refused request names whatever the caller typed (another tenant's Space
 * id, a guess), and `ext:<external_id>` is the integrator's own identifier for an end user, often an email address.
 * Neither belongs in a log the tenant reads back for 14 days.
 */
function spaceIdOf(context: Context<CloudHonoEnv>): string | undefined {
  const resolved = context.get("defaultSpaceId")
  if (resolved !== undefined) return resolved
  if (context.res.status >= 400) return undefined
  try {
    const raw = context.req.param("space_id")
    return typeof raw === "string" && raw !== "" && raw.length <= 256 && !raw.startsWith("ext:") ? raw : undefined
  } catch {
    return undefined
  }
}

/**
 * The client of a developer API request, for the request log and for the attribution of what the request writes
 * (`noteRequestClient`). Requests of a console session, or sent with a key from a console page (the retrieval
 * playground: their origin is the console address), are `console`. A tool call through `/mcp` and the in-process `/v2`
 * request it becomes are `mcp`; the session id is read from the request, and on `initialize` itself from the response
 * that issues it.
 */
export function requestClientOf(context: Context<CloudHonoEnv>, consoleOrigin: string | undefined): DetectedClient {
  const fromConsole = context.get("consoleSession") !== undefined
    || (consoleOrigin !== undefined && context.req.header("origin") === consoleOrigin)
  const via = fromConsole ? "console" as const : isDeveloperMcpTransportPath(context.req.path) || context.req.header("x-mirabase-via") === "mcp" ? "mcp" as const : undefined
  const session = via === "mcp" ? context.req.header("mcp-session-id") ?? (context.finalized ? context.res.headers.get("mcp-session-id") : undefined) : undefined
  return detectClient(context.req.header("user-agent"), via, session)
}

/**
 * Request log of the developer API (`/v2`, `/mcp`). It is the outermost middleware, so it sees the status and error
 * code the caller sees, after the error envelope is rewritten.
 *
 * Cost on the request path: one `performance.now()`, one object and one array push; only 4xx/5xx read the response body
 * for the error code. Rows are written in batches by the timer in `sink.ts`. Requests without a recognized identity
 * (401, no credentials) are not recorded, because there is no tenant to record them under.
 */
export function requestLogMiddleware(sink: RequestLogSink, consoleOrigin?: string): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    const started = performance.now()
    const createdAt = new Date().toISOString()
    let deferred = false
    let settled: { readonly errorCode?: string } | undefined
    let finalize: ((outcome?: { readonly errorCode?: string }) => void) | undefined
    const state: RequestLogState = {
      defer: () => {
        deferred = true
        return (outcome) => {
          if (finalize !== undefined) finalize(outcome)
          else settled = outcome ?? {}
        }
      },
    }
    context.set("requestLog", state)
    await next()
    const auth = context.get("cloudAuth")
    if (auth === undefined) return
    const errorCode = context.res.status >= 400 ? await errorCodeOf(context) : undefined
    const session = context.get("consoleSession") !== undefined
    const { client, version, name } = requestClientOf(context, consoleOrigin)
    const routePath = context.req.routePath
    const route = `${context.req.method} ${routePath === undefined || routePath === "" || routePath.endsWith("*") ? "unmatched" : routePath}`.slice(0, ROUTE_MAX)
    const spaceId = spaceIdOf(context)
    const base = {
      tenant: auth.tenant_id,
      id: newId("rql"),
      createdAt,
      method: context.req.method,
      route,
      status: context.res.status,
      authKind: session ? "console" as const : auth.api_key !== undefined ? "api_key" as const : "token" as const,
      principalId: auth.principal_id,
      ...(auth.api_key === undefined ? {} : { keyId: auth.api_key.key_id }),
      ...(spaceId === undefined ? {} : { spaceId }),
      requestId: context.get("requestId") ?? newId("req"),
      client,
      ...(version === undefined ? {} : { clientVersion: version }),
      ...(name === undefined ? {} : { clientName: name }),
    }
    const commit = (outcome?: { readonly errorCode?: string }): void => {
      const code = outcome?.errorCode ?? state.errorCode ?? errorCode
      const record: RequestLogRecord = {
        ...base,
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        ...(code === undefined || !ERROR_CODE.test(code) ? {} : { errorCode: code }),
        ...(state.traceId === undefined ? {} : { traceId: state.traceId.slice(0, 128) }),
      }
      sink.push(record)
    }
    if (!deferred || settled !== undefined) {
      commit(settled)
      return
    }
    finalize = commit
  }
}
