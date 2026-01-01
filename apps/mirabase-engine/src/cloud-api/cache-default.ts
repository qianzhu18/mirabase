import type { MiddlewareHandler } from "hono"

/**
 * Adds `cache-control: no-store` to every developer API response that sets no `cache-control` (errors, files, retrieval
 * results, 404s for unknown paths), so nothing is cached by default.
 *
 * A CDN in front of the API may cache responses whose path has a file extension, such as
 * `/v2/spaces/x/files/report.pdf`. Responses that set their own header are left alone.
 */
export function defaultNoStore(): MiddlewareHandler {
  return async (context, next) => {
    await next()
    if (context.res.headers.has("cache-control")) return
    try {
      context.res.headers.set("cache-control", "no-store")
    } catch {
      // Rare responses with immutable headers are rebuilt with the same body and headers.
      const response = new Response(context.res.body, context.res)
      response.headers.set("cache-control", "no-store")
      context.res = response
    }
  }
}
