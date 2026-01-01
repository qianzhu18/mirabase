import type { IncomingMessage, Server, ServerResponse } from "node:http"
import type { Http2SecureServer, Http2Server } from "node:http2"
import { randomBytes } from "node:crypto"


/**
 * The `/v2` requests whose body is the file itself: `PUT /v2/spaces/{s}/files?path=` and the branch object store
 * `PUT …/branches/{b}/objects/{sha256}`. Both accept at most the limit the caller passes (`FILE_PUT_MAX_BYTES`; passed in
 * because this layer must not import the routes).
 */
const FILE_BODY_PATH = /^\/v2\/spaces\/[^/?#]+\/(?:files|branches\/[^/?#]+\/objects\/[^/?#]+)(?:[?#]|$)/u

/**
 * The body limit a request declares it will exceed, known from the request line and `Content-Length` alone; `undefined`
 * when there is nothing to refuse yet (no length, a route without a fixed ceiling). The route still enforces its limit
 * on the bytes it reads.
 */
export function declaredBodyOverLimit(method: string | undefined, url: string | undefined, contentLength: string | undefined, limit: number): number | undefined {
  if (method !== "PUT" || url === undefined || contentLength === undefined) return undefined
  if (!FILE_BODY_PATH.test(url)) return undefined
  const trimmed = contentLength.trim()
  if (!/^\d+$/u.test(trimmed)) return undefined
  return Number(trimmed) > limit ? limit : undefined
}

export function payloadTooLargeBody(limit: number): string {
  return JSON.stringify({
    error: {
      code: "payload_too_large", type: "invalid_request", status: 413, retryable: false, field: "body",
      message: `Content-Length exceeds the ${limit}-byte limit of a single PUT; send larger files through uploads (POST /v2/spaces/{space_id}/uploads)`,
      request_id: `req_${randomBytes(8).toString("hex")}`,
    },
  })
}

/**
 * Answers a too-large file write before its body is sent (usability audit,: a 17 MiB `PUT` waited 122
 * seconds for its 413 because the client uploaded the whole body first).
 *
 * A client that sends `Expect: 100-continue` (curl does for large bodies) gets the 413 instead of `100 Continue` and
 * never uploads; every other request is continued and dispatched as Node would. Without `Expect`, the route refuses on
 * `Content-Length` and closes the connection (`readCloudBytes`).
 */
export function refuseOversizedBodiesEarly(server: Server | Http2Server | Http2SecureServer, fileBodyLimit: number): void {
  const http = server as Server
  http.on("checkContinue", (request: IncomingMessage, response: ServerResponse) => {
    const limit = declaredBodyOverLimit(request.method, request.url, request.headers["content-length"], fileBodyLimit)
    if (limit === undefined) {
      response.writeContinue()
      http.emit("request", request, response)
      return
    }
    const body = payloadTooLargeBody(limit)
    response.writeHead(413, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      connection: "close",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    })
    response.end(body)
  })
}
