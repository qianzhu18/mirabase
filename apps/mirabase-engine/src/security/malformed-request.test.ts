import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { connect, type AddressInfo } from "node:net"

import { afterEach, expect, test } from "vitest"

import { answerMalformedRequests, malformedRequestResponse } from "./malformed-request.js"

// `GET /v2/spaces/default/files?path=/guides/出海指南.md`, sent as typed, got Node's bare
// `400 Bad Request` with no body, locally and through the load balancer.

let server: Server | undefined
afterEach(async () => {
  server?.closeAllConnections()
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined))
})

async function listen(onRequest: (request: IncomingMessage, response: ServerResponse) => void): Promise<number> {
  server = createServer(onRequest)
  answerMalformedRequests(server)
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

/**
 * Sends bytes as they are (an HTTP client would refuse or encode them) and returns everything the server wrote.
 * `thenSend` goes out on the same connection once `after` has arrived. A reset counts as the end of the answer:
 * the server closes right after it writes, and bytes it has not read by then turn the close into a reset.
 */
function sendRaw(port: number, bytes: Buffer, thenSend?: { readonly after: string; readonly bytes: Buffer }): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let followUpSent = false
    const received = (): string => Buffer.concat(chunks).toString("utf8")
    const socket = connect(port, "127.0.0.1", () => { socket.write(bytes) })
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      if (thenSend === undefined || followUpSent || !received().includes(thenSend.after)) return
      followUpSent = true
      socket.write(thenSend.bytes)
    })
    socket.on("close", () => { resolve(received()) })
    socket.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "ECONNRESET") reject(error) })
  })
}

function parse(raw: string): { readonly statusLine: string; readonly headers: string; readonly body: string } {
  const split = raw.indexOf("\r\n\r\n")
  const head = split === -1 ? raw : raw.slice(0, split)
  const [statusLine = "", ...headers] = head.split("\r\n")
  return { statusLine, headers: headers.join("\n").toLowerCase(), body: split === -1 ? "" : raw.slice(split + 4) }
}

function errorOf(body: string): { readonly code: string; readonly type: string; readonly status: number; readonly message: string; readonly request_id: string; readonly retryable: boolean } {
  return (JSON.parse(body) as { error: ReturnType<typeof errorOf> }).error
}

test("a path with raw non-ASCII characters gets a JSON 400 that says to percent-encode it", async () => {
  let handled = 0
  const port = await listen((_request, response) => { handled += 1; response.end("handled") })
  const raw = await sendRaw(port, Buffer.from("GET /v2/spaces/default/files?path=/guides/出海指南.md HTTP/1.1\r\nHost: api.example\r\n\r\n", "utf8"))
  const response = parse(raw)
  expect(response.statusLine).toBe("HTTP/1.1 400 Bad Request")
  expect(response.headers).toContain("content-type: application/json")
  expect(response.headers).toContain("connection: close")
  expect(response.headers).toContain(`content-length: ${Buffer.byteLength(response.body)}`)
  const error = errorOf(response.body)
  expect(error).toMatchObject({ code: "invalid_request", type: "invalid_request", status: 400, retryable: false })
  expect(error.message).toContain("percent-encode")
  expect(error.message).toContain("%E5%87%BA%E6%B5%B7")
  expect(error.request_id).toMatch(/^req_[0-9a-f]{16}$/u)
  expect(handled).toBe(0)
})

test("a path with a raw space gets a JSON 400 that says to send it as %20", async () => {
  let handled = 0
  const port = await listen((_request, response) => { handled += 1; response.end("handled") })
  const response = parse(await sendRaw(port, Buffer.from("GET /v2/spaces/default/files?path=/my notes/a.md HTTP/1.1\r\nHost: api.example\r\n\r\n")))
  expect(response.statusLine).toBe("HTTP/1.1 400 Bad Request")
  const error = errorOf(response.body)
  expect(error.code).toBe("invalid_request")
  expect(error.message).toContain("space")
  expect(error.message).toContain("%20")
  expect(handled).toBe(0)
})

test("bytes that are not HTTP get a JSON 400 without the encoding hint", async () => {
  const port = await listen((_request, response) => { response.end("handled") })
  const response = parse(await sendRaw(port, Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03, 0x0d, 0x0a, 0x0d, 0x0a])))
  expect(response.statusLine).toBe("HTTP/1.1 400 Bad Request")
  const error = errorOf(response.body)
  expect(error.code).toBe("invalid_request")
  expect(error.message).not.toContain("percent-encode")
})

test("headers over Node's limit keep Node's 431, byte for byte", async () => {
  const port = await listen((_request, response) => { response.end("handled") })
  // Just over the 16 KiB limit, in one write, so that the server has read all of it before it closes.
  const raw = await sendRaw(port, Buffer.from(`GET /v2/whoami HTTP/1.1\r\nHost: api.example\r\nX-Filler: ${"a".repeat(17 * 1024)}\r\n\r\n`))
  expect(raw).toBe("HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n")
})

test("a request timeout and oversized chunk extensions keep Node's 408 and 413", () => {
  expect(malformedRequestResponse("ERR_HTTP_REQUEST_TIMEOUT")).toBe("HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n")
  expect(malformedRequestResponse("HPE_CHUNK_EXTENSIONS_OVERFLOW")).toBe("HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n")
})

test("nothing is written into a response that is already under way", async () => {
  const port = await listen((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/plain" })
    response.write("first part")
  })
  const raw = await sendRaw(port, Buffer.from("GET /slow HTTP/1.1\r\nHost: api.example\r\n\r\n"), {
    after: "first part",
    bytes: Buffer.from("GET /出海 HTTP/1.1\r\nHost: api.example\r\n\r\n", "utf8"),
  })
  expect(parse(raw).statusLine).toBe("HTTP/1.1 200 OK")
  expect(raw).toContain("first part")
  expect(raw).not.toContain("400 Bad Request")
  expect(raw).not.toContain("invalid_request")
})

test("a malformed request after a finished response on the same connection gets the JSON 400", async () => {
  const port = await listen((_request, response) => { response.end("handled") })
  const raw = await sendRaw(port, Buffer.from("GET /v2/whoami HTTP/1.1\r\nHost: api.example\r\n\r\n"), {
    after: "handled",
    bytes: Buffer.from("GET /出海 HTTP/1.1\r\nHost: api.example\r\n\r\n", "utf8"),
  })
  expect(raw.startsWith("HTTP/1.1 200 OK")).toBe(true)
  const second = parse(raw.slice(raw.indexOf("HTTP/1.1 400 Bad Request")))
  expect(second.statusLine).toBe("HTTP/1.1 400 Bad Request")
  expect(errorOf(second.body).message).toContain("percent-encode")
})
