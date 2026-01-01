/**
 * Checks the path of the request line before any parsing. `@hono/node-server` builds the request URL with WHATWG URL,
 * which treats a backslash as a slash and collapses `..` segments: `/v2/..\ready` reaches the router as `/ready`, and
 * no route-level check sees the original. This inspects the line as received on the socket and rejects:
 * - backslashes and `.` or `..` segments;
 * - encoded dots, slashes, backslashes and NUL (`%2e`, `%2f`, `%5c`, `%00`, any case), including double-encoded forms
 *   (`%252e`, …).
 * Valid route paths contain only ids and fixed segments. File paths travel in the query string (`?path=`) and are not
 * affected.
 */
const ENCODED = /%(?:25)*(?:2e|2f|5c|00)/iu

export function unsafeRequestPath(rawUrl: string | undefined): boolean {
  if (rawUrl === undefined || rawUrl === "") return false
  const end = rawUrl.search(/[?#]/u)
  const path = end === -1 ? rawUrl : rawUrl.slice(0, end)
  if (path.includes("\\") || path.includes("\u0000")) return true
  if (ENCODED.test(path)) return true
  return path.split("/").some((segment) => segment === "." || segment === "..")
}

export const UNSAFE_PATH_BODY = JSON.stringify({
  error: { code: "invalid_request", message: "request path contains dot segments, backslashes or encoded separators", status: 400, retryable: false },
})

type IncomingLike = { readonly url?: string }

/** Wraps the `fetch` handler passed to `serve()`: an unsafe raw path gets 400 without reaching the application. */
export function guardRawPath<E>(handle: (request: Request, env: E) => Response | Promise<Response>):
  (request: Request, env: E) => Response | Promise<Response> {
  return (request, env) => {
    const incoming = (env as { readonly incoming?: IncomingLike } | undefined)?.incoming
    if (unsafeRequestPath(incoming?.url)) {
      return new Response(UNSAFE_PATH_BODY, {
        status: 400,
        headers: { "content-type": "application/json", "x-content-type-options": "nosniff", "strict-transport-security": "max-age=31536000; includeSubDomains" },
      })
    }
    return handle(request, env)
  }
}
