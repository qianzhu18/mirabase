import { randomBytes } from "node:crypto"
import type { Server } from "node:http"
import type { Http2SecureServer, Http2Server } from "node:http2"
import type { Socket } from "node:net"

type ParserError = Error & { readonly code?: string }

/** The response Node is writing on this socket, if any (`http.Server` keeps it on the socket). */
type WithResponseInFlight = { readonly _httpMessage?: { readonly _headerSent?: boolean; readonly writableEnded?: boolean } | null }

/** Node's own answers for the errors that are not a 400; kept byte for byte. */
const NODE_DEFAULT: Readonly<Record<string, string>> = {
  HPE_HEADER_OVERFLOW: "HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n",
  HPE_CHUNK_EXTENSIONS_OVERFLOW: "HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n",
  ERR_HTTP_REQUEST_TIMEOUT: "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n",
}

/** ASCII only: the message is written to the socket as it is. */
const INVALID_URL_MESSAGE = "the request URL has characters that are not allowed as they are: percent-encode spaces and non-ASCII "
  + "characters, for example ?path=/notes/%E5%87%BA%E6%B5%B7.md for a Chinese file name (SDKs and `curl -G --data-urlencode` do this)"
const REQUEST_LINE_MESSAGE = "the request line could not be read as HTTP/1.1: if the URL has a space in it, percent-encode it as %20, "
  + "for example ?path=/my%20notes/a.md (SDKs and `curl -G --data-urlencode` do this)"
const NOT_HTTP_MESSAGE = "the request could not be read as HTTP/1.1"

const MESSAGES: Readonly<Record<string, string>> = {
  HPE_INVALID_URL: INVALID_URL_MESSAGE,
  // A space ends the URL early; the parser then fails on what follows it, where it expects `HTTP/`.
  HPE_INVALID_CONSTANT: REQUEST_LINE_MESSAGE,
}

/** The whole response, status line included, for an error of Node's HTTP parser. */
export function malformedRequestResponse(code: string | undefined): string {
  const kept = code === undefined ? undefined : NODE_DEFAULT[code]
  if (kept !== undefined) return kept
  const body = JSON.stringify({
    error: {
      code: "invalid_request", type: "invalid_request", status: 400, retryable: false,
      message: (code === undefined ? undefined : MESSAGES[code]) ?? NOT_HTTP_MESSAGE,
      request_id: `req_${randomBytes(8).toString("hex")}`,
    },
  })
  return [
    "HTTP/1.1 400 Bad Request",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "Cache-Control: no-store",
    "X-Content-Type-Options: nosniff",
    "", body,
  ].join("\r\n")
}

/**
 * Gives a request Node's parser cannot read a reason. Node refuses it before any handler runs
 * and answers `400 Bad Request` with no body. On this API the usual cause is a file path sent as typed, such as
 * `?path=/guides/出海指南.md`: a request line carries only ASCII without spaces, the client did not encode it, and
 * the caller saw an empty 400, also through the load balancer.
 *
 * Follows Node's default handling otherwise: 431, 413 and 408 keep Node's bytes, nothing is written when a response
 * is already under way on the socket, and the connection is closed.
 */
export function answerMalformedRequests(server: Server | Http2Server | Http2SecureServer): void {
  (server as Server).on("clientError", (error: ParserError, socket: Socket & WithResponseInFlight) => {
    const inFlight = socket._httpMessage
    const untouched = inFlight === undefined || inFlight === null || (inFlight._headerSent !== true && inFlight.writableEnded !== true)
    if (!socket.writable || !untouched) {
      socket.destroy(error)
      return
    }
    // `end` flushes before closing; the sockets of an HTTP server stay half open, so the read side is closed too.
    socket.end(malformedRequestResponse(error.code), () => { socket.destroy() })
  })
}
