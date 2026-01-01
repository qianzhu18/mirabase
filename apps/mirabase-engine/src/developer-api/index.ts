import type { Hono } from "hono"

import { errorBody } from "../contract.js"
import type { ObservabilityVariables } from "../observability/http.js"

type DeveloperHonoEnv = {
  Variables: ObservabilityVariables
}

type RouteLike = { readonly method: string; readonly path: string }

const METHOD_ORDER = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]

/**
 * What an unknown path outside `/v2` and MCP is told (`GET /` on the base URL was a 404 with
 * nothing to go on). The load balancer of the hosted deployment answers such paths itself, with the same message
 *.
 */
export const OUTSIDE_API_MESSAGE = "route not found; the API is under /v2 and its guide is at /llms.txt"

function isApiPath(path: string): boolean {
  return path.startsWith("/v2/") || path === "/mcp" || path.startsWith("/mcp/")
}

function routePattern(path: string): RegExp {
  const source = path
    .split("/")
    .map((segment) => segment.startsWith(":") ? "[^/]+" : segment === "*" ? ".*" : segment.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("/")
  return new RegExp(`^${source}$`, "u")
}

/**
 * The methods registered for a `/v2` or MCP path that the request's method did not match: empty when the path itself
 * does not exist. `ALL` entries are middleware, not routes. Hono answers `HEAD` with the `GET` handler.
 */
export function allowedMethods(routes: readonly RouteLike[], path: string): readonly string[] {
  if (!isApiPath(path)) return []
  const methods = new Set<string>()
  for (const route of routes) {
    if (route.method === "ALL" || route.path.endsWith("*")) continue
    if (!routePattern(route.path).test(path)) continue
    methods.add(route.method)
    if (route.method === "GET") methods.add("HEAD")
  }
  return METHOD_ORDER.filter((method) => methods.has(method))
}

/**
 * Registers the shape of unmatched routes for this deployment mode. `/v1` lands here too: unregistered routes do not
 * exist, and the response is a JSON envelope instead of the framework's plain text so the caller gets a `request_id`.
 *
 * A `/v2` path that exists with other methods is 405 `method_not_allowed` with `Allow` (usability audit,
 * `DELETE /v2/whoami` was a 404 "route not found").
 *
 * The `/v2` routes are in `cloud-api/developer-routes.ts`: they reuse the cloud authentication and handlers. This
 * directory holds only configuration and shapes and must not depend on cloud-api.
 */
export function registerDeveloperApi(app: Hono<DeveloperHonoEnv>): void {
  app.notFound((context) => {
    const allowed = allowedMethods(app.routes, context.req.path)
    // A route of this very method whose pattern looks like the path but did not match (a constrained parameter such as
    // the `@owner` of a knowledge repository) is not "another method": that path does not exist, so it stays 404.
    if (allowed.length > 0 && !allowed.includes(context.req.method.toUpperCase())) {
      return context.json(
        errorBody("method_not_allowed", 405, `${context.req.method} is not supported on this path; use ${allowed.join(", ")}`, context.get("requestId")),
        405, { allow: allowed.join(", ") },
      )
    }
    const message = isApiPath(context.req.path) ? "route not found" : OUTSIDE_API_MESSAGE
    return context.json(errorBody("not_found", 404, message, context.get("requestId")), 404)
  })
}
