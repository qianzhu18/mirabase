/**
 * The single outbound seam for Qdrant.
 *
 * This is the only place in the adapter that calls `fetch`, so the rule that every outbound request carries
 * `AbortSignal.timeout` is enforced once and tests inject one stub. It knows nothing about collections, points or
 * filters: it sends a request and returns the status code and JSON.
 */

import { upstreamRequestOptions } from "../../adapters/upstream-connections.js"

export type QdrantMethod = "GET" | "PUT" | "POST" | "DELETE"

export type QdrantRequest = {
  readonly method: QdrantMethod
  readonly path: string
  readonly body?: unknown
}

export type QdrantResponse = {
  readonly status: number
  readonly body: unknown
}

export interface QdrantTransport {
  send(request: QdrantRequest): Promise<QdrantResponse>
}

/**
 * Qdrant answered with a non-2xx status.
 *
 * Not swallowed: the port contract expresses failure as an exception, and an empty result means no candidates. Turning
 * a 5xx into an empty array would disguise an index outage as quietly degraded recall.
 */
export class QdrantRequestError extends Error {
  override readonly name = "QdrantRequestError"
  readonly status: number

  constructor(request: QdrantRequest, response: QdrantResponse) {
    super(
      `Qdrant ${request.method} ${request.path} failed (${response.status}): ${describeError(response.body)}`,
    )
    this.status = response.status
  }
}

/** Unreachable, timed out or DNS failure: the request got no status code. */
export class QdrantUnavailableError extends Error {
  override readonly name = "QdrantUnavailableError"

  constructor(request: QdrantRequest, baseUrl: string, cause: unknown) {
    super(`Qdrant ${request.method} ${request.path} could not be delivered (${redactUserInfo(baseUrl)})`, { cause })
  }
}

/**
 * Removes embedded `user:pass@` credentials from a URL before it enters an error message.
 *
 * The error is stored in `jobs.error` and logged, and `MIRABASE_QDRANT_URL` is written by an operator. Log redaction
 * works on field names and cannot detect a credential inside a URL string. The host name is kept, because it shows
 * which address failed.
 */
function redactUserInfo(url: string): string {
  try {
    const parsed = new URL(url)
    if (parsed.username === "" && parsed.password === "") return url
    parsed.username = ""
    parsed.password = ""
    return parsed.toString()
  } catch {
    // `resolveQdrantConfig` rejects unparsable URLs, so this should not happen; on an error path it is safer to say
    // less.
    return "<unparseable address>"
  }
}

// Qdrant error bodies are `{status: {error: "..."}}` and success bodies are `{result, status: "ok"}`. Anything else is
// included truncated, so the upstream message is not lost.
function describeError(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 300)
  if (typeof body === "object" && body !== null && "status" in body) {
    const status: unknown = (body as { readonly status: unknown }).status
    if (typeof status === "object" && status !== null && "error" in status) {
      const error: unknown = (status as { readonly error: unknown }).error
      if (typeof error === "string") return error.slice(0, 300)
    }
  }
  return JSON.stringify(body).slice(0, 300)
}

/**
 * A hanging upstream would make fetch wait forever while the projection job keeps renewing its lease, leaving the
 * content in processing with no failure and no retry.
 *
 * 30 seconds covers both sides: writes go in batches of 128 points (about 1 MB) and a read is one HNSW query.
 */
const QDRANT_TIMEOUT_MS = 30_000

/**
 * Returns whether the peer closed the connection before or while the request was sent, which makes one retry safe.
 *
 * Node's fetch reuses keep-alive connections, and Qdrant or a load balancer in between closes idle ones; picking such a
 * connection yields `UND_ERR_SOCKET` / `other side closed`.
 *
 * Only this class is retried. A timeout (AbortError / TimeoutError) means the upstream is slow, and the job layer
 * reschedules anyway. Every operation of this adapter is idempotent (upsert by deterministic id, delete by filter,
 * scroll, query, create collection), so resending cannot amplify writes.
 */
function isConnectionClosed(error: unknown): boolean {
  const codes = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE", "ECONNABORTED"])
  for (let current: unknown = error, depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    if (typeof current !== "object") break
    const code: unknown = (current as { readonly code?: unknown }).code
    if (typeof code === "string" && codes.has(code)) return true
    const message: unknown = (current as { readonly message?: unknown }).message
    if (typeof message === "string" && message.includes("other side closed")) return true
    current = (current as { readonly cause?: unknown }).cause
  }
  return false
}

export function createQdrantTransport(options: {
  readonly baseUrl: string
  readonly apiKey: string | undefined
}): QdrantTransport {
  // Remove trailing slashes: otherwise paths become `//collections`, which Qdrant accepts but which looks like a
  // misconfiguration in logs.
  const baseUrl = options.baseUrl.replace(/(?<!\/)\/+$/, "")
  return {
    async send(request: QdrantRequest): Promise<QdrantResponse> {
      const headers: Record<string, string> = { accept: "application/json" }
      if (request.body !== undefined) headers["content-type"] = "application/json"
      // Qdrant's authentication header is `api-key`, not Authorization.
      if (options.apiKey !== undefined) headers["api-key"] = options.apiKey
      const init: RequestInit = {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      }
      const send = async (): Promise<Response> =>
        // Each attempt has its own timeout budget; a shared signal would charge the first attempt's time to the retry.
        fetch(`${baseUrl}${request.path}`, { ...init, signal: AbortSignal.timeout(QDRANT_TIMEOUT_MS), ...upstreamRequestOptions() })
      let response: Response
      try {
        response = await send()
      } catch (error) {
        if (!isConnectionClosed(error)) throw new QdrantUnavailableError(request, baseUrl, error)
        try {
          response = await send()
        } catch (retryError) {
          throw new QdrantUnavailableError(request, baseUrl, retryError)
        }
      }
      const text = await response.text()
      let body: unknown = text
      try {
        body = JSON.parse(text)
      } catch {
        // Raw text is kept: an HTML error page from a reverse proxy is recognizable only this way.
      }
      return { status: response.status, body }
    },
  }
}

/**
 * Sends one request, requires success and returns the `result` field.
 *
 * `acceptStatuses` lists status codes that are not failures for this call (409 on create, 404 on an existence probe);
 * every other non-2xx status throws.
 */
export async function qdrantCall(
  transport: QdrantTransport,
  request: QdrantRequest,
  acceptStatuses: readonly number[] = [],
): Promise<QdrantResponse> {
  const response = await transport.send(request)
  if (response.status >= 200 && response.status < 300) return response
  if (acceptStatuses.includes(response.status)) return response
  throw new QdrantRequestError(request, response)
}

/**
 * The success response has no `result`.
 *
 * Thrown instead of treating it as `undefined`: a missing payload field and a response of an unknown shape are
 * different problems. The latter means the address is not a Qdrant (a gateway, an auth redirect page, another API
 * version).
 */
export class QdrantResponseShapeError extends Error {
  override readonly name = "QdrantResponseShapeError"

  constructor(request: QdrantRequest, response: QdrantResponse) {
    super(
      `Qdrant ${request.method} ${request.path} returned ${response.status} but the response has no result field: `
        + JSON.stringify(response.body).slice(0, 200),
    )
  }
}

export function qdrantResult(request: QdrantRequest, response: QdrantResponse): unknown {
  if (typeof response.body !== "object" || response.body === null || !("result" in response.body)) {
    throw new QdrantResponseShapeError(request, response)
  }
  return (response.body as { readonly result: unknown }).result
}
