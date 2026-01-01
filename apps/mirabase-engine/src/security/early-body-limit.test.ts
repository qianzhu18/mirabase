import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { afterEach, expect, test } from "vitest"

import { refuseOversizedBodiesEarly } from "./early-body-limit.js"

// Usability audit,: a 17 MiB PUT waited 122 s for its 413 while the client uploaded every byte.

let server: Server | undefined
afterEach(async () => { await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined)) })

async function listen(onRequest: () => void): Promise<number> {
  server = createServer((_request, response) => { onRequest(); response.end("handled") })
  refuseOversizedBodiesEarly(server, 16 * 1024 * 1024)
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

function put(port: number, path: string, length: number): Promise<{ readonly status: number; readonly body: string; readonly continued: boolean }> {
  return new Promise((resolve, reject) => {
    let continued = false
    const outgoing = request({ host: "127.0.0.1", port, path, method: "PUT", headers: { "content-length": String(length), expect: "100-continue" } }, (response) => {
      let body = ""
      response.on("data", (chunk: Buffer) => { body += chunk.toString() })
      response.on("end", () => { resolve({ status: response.statusCode ?? 0, body, continued }) })
    })
    outgoing.on("continue", () => { continued = true; outgoing.end(Buffer.alloc(length)) })
    outgoing.on("error", reject)
  })
}

test("a client that asks first gets the 413 instead of 100 Continue and sends nothing", async () => {
  let handled = 0
  const port = await listen(() => { handled += 1 })
  const refused = await put(port, "/v2/spaces/default/files?path=/big.bin", 17 * 1024 * 1024)
  expect(refused.status).toBe(413)
  expect(refused.continued).toBe(false)
  expect(JSON.parse(refused.body)).toMatchObject({ error: { code: "payload_too_large", status: 413 } })
  expect(handled).toBe(0)
})

test("a body within the limit is continued and reaches the application", async () => {
  let handled = 0
  const port = await listen(() => { handled += 1 })
  const accepted = await put(port, "/v2/spaces/default/files?path=/small.bin", 1024)
  expect(accepted).toMatchObject({ status: 200, body: "handled", continued: true })
  expect(handled).toBe(1)
})
