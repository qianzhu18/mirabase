import type { Context, MiddlewareHandler } from "hono"
import { matchedRoutes } from "hono/route"

import type { RequestMeter } from "../costs/request-meter.js"

import { newId } from "../ids.js"
import type { LogContext } from "./context.js"
import { newSpanId, newTraceId, parseTraceparent, runWithContext } from "./context.js"
import { log } from "./logger.js"
import { httpDuration, httpRequests, statusClass } from "./metric-defs.js"
import { requestLatency } from "./request-latency.js"
import { phasesLogField, runWithRequestPhases, serverTimingHeader, type RequestPhases } from "./request-phases.js"
import { insideRequestAttribution, parseClientHeader, runWithRequestAttribution, type RequestAttribution } from "./provider-calls.js"

export type ObservabilityVariables = { requestId: string }

// Client-controlled and echoed into error bodies and logs, so the length is bounded to prevent log injection.
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/
// Edge proxy request id (`cf-ray`, such as `8f1c2d3e4a5b6c7d-SIN`), used to match edge and origin logs. Clients can set
// this header too, so only this shape is accepted and it goes only into the access log.
const CF_RAY = /^[0-9a-f]{16}-[A-Z]{3,4}$/u

function resolveRequestId(supplied: string | undefined): string {
  const trimmed = supplied?.trim()
  return trimmed !== undefined && SAFE_REQUEST_ID.test(trimmed) ? trimmed : newId("req")
}

/**
 * Request correlation, access log and HTTP metrics.
 *
 * Must be mounted before every other middleware: a middleware that responds earlier would return an error without a
 * `request_id`.
 */
/**
 * Returns the route template the request resolved to (`POST /v2/files/:file_id`). Inside a middleware `routePath` is
 * the middleware's own pattern, so this takes the last matched route whose method is not ALL. Returns undefined when
 * only middleware matched.
 */
export function handlerRouteOf(context: Context): string | undefined {
  try {
    const routes = matchedRoutes(context)
    for (let index = routes.length - 1; index >= 0; index -= 1) {
      const route = routes[index]
      if (route !== undefined && route.method !== "ALL") return `${context.req.method} ${route.path}`
    }
  } catch {
  }
  return undefined
}

export function requestObservability(
  tenant: string,
  meter?: RequestMeter,
  options?: { readonly serverTiming?: boolean },
): MiddlewareHandler<{ Variables: ObservabilityVariables }> {
  return async (context, next) => {
    const requestId = resolveRequestId(context.req.header("x-request-id"))
    context.set("requestId", requestId)
    // Continues the upstream trace when `traceparent` is present; otherwise this process starts the chain.
    const parent = parseTraceparent(context.req.header("traceparent"))
    const client = parseClientHeader(context.req.header("x-mirabase-client"))
    const logContext: LogContext = {
      trace_id: parent?.traceId ?? newTraceId(),
      span_id: newSpanId(),
      request_id: requestId,
      tenant,
      // An unrecognized client value is treated as absent; the raw string reaches neither the log nor the ledger.
      ...(client === undefined ? {} : { client }),
    }
    // Returned on every response so that slow requests and wrong 200 responses can be reported too.
    context.header("x-request-id", requestId)

    const started = performance.now()
    // Cost attribution slot: the auth middleware fills in key, principal and route once the identity is resolved.
    const attribution: RequestAttribution = {}
    // An in-process forwarded hop (an MCP tool calling `/v2`): the outer request is already counted.
    const nested = insideRequestAttribution()
    // Where the server time went (`request-phases.ts`): fixed phase names only, summed per request.
    const phases: RequestPhases = new Map()
    await runWithContext(logContext, () => runWithRequestAttribution(attribution, () => runWithRequestPhases(phases, async () => {
      await next()
    })))

    const durationMs = performance.now() - started
    if (options?.serverTiming === true && !nested) {
      // Streamed bodies have their headers out already; setting it there is a no-op on the sent response.
      try {
        context.res.headers.set("server-timing", serverTimingHeader(phases, durationMs))
      } catch {
        // Immutable headers (a forwarded Response): the log line still carries the phases.
      }
    }
    const phaseFields = phasesLogField(phases)
    const routePath = context.req.routePath
    const route = routePath === undefined || routePath === "" ? "unmatched" : `${context.req.method} ${routePath}`
    const status = context.res.status
    const labels = { route, method: context.req.method, status_class: statusClass(status) }
    httpRequests.inc(labels)
    httpDuration.observe({ route, method: context.req.method }, durationMs / 1000)
    // Latency percentiles per route group (EMF, `request-latency.ts`), off by default. Grouped by the real path; the
    // path itself never leaves the process. Only authenticated requests are recorded, minus 429s: unauthenticated 401s
    // and rate-limited 429s return in a millisecond or two and would swamp the percentiles. 5xx responses are always
    // recorded, since auth itself returns 500 when the database is down.
    if (!nested && ((attribution.metered === true && status !== 429) || status >= 500)) {
      requestLatency.record(`${context.req.method} ${context.req.path}`, status, durationMs)
    }
    // Developer API request counts per hour, route and key (migration 0119). Only authenticated requests are counted.
    if (meter !== undefined && !nested && attribution.metered === true && attribution.tenant !== undefined) {
      meter.record({ tenant: attribution.tenant, route: attribution.route ?? route, apiKeyId: attribution.apiKeyId, status })
    }

    // Every request is logged. This line is the start of a call's trace and carries the final status. Volume is handled
    // by `MIRABASE_LOG_LEVEL` and collector retention, not by dropping events here.
    const cfRay = context.req.header("cf-ray")
    log.info("http.request", {
      ...logContext,
      route,
      method: context.req.method,
      status,
      duration_ms: Math.round(durationMs),
      ...(phaseFields === undefined ? {} : { phases: phaseFields }),
      ...(cfRay !== undefined && CF_RAY.test(cfRay) ? { cf_ray: cfRay } : {}),
    })
  }
}
