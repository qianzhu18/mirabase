/**
 * Security headers on every response. The engine runs behind TLS termination:
 * - `strict-transport-security`: browsers use HTTPS only from then on (ignored over plain HTTP, so local development is
 *   unaffected).
 * - `x-content-type-options: nosniff`: browsers do not guess the type of any response.
 * Headers already set by a route are not overwritten.
 */
export const HSTS_VALUE = "max-age=31536000; includeSubDomains"

export function applySecurityHeaders(headers: Headers): void {
  if (!headers.has("strict-transport-security")) headers.set("strict-transport-security", HSTS_VALUE)
  if (!headers.has("x-content-type-options")) headers.set("x-content-type-options", "nosniff")
}

/**
 * File content served by the developer API (`GET .../files`, branch files, original downloads) is arbitrary user bytes:
 * an HTML or SVG file opened directly in a browser would be stored XSS. Every response that is neither JSON nor an
 * event stream carries a sandbox CSP: no scripts, no requests, no same-origin access.
 */
export const CONTENT_SANDBOX_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'"

export function applyContentSandbox(headers: Headers): void {
  if (headers.has("content-security-policy")) return
  const type = (headers.get("content-type") ?? "").toLowerCase()
  if (type.startsWith("application/json") || type.startsWith("application/problem+json") || type.startsWith("text/event-stream")) return
  headers.set("content-security-policy", CONTENT_SANDBOX_CSP)
}
