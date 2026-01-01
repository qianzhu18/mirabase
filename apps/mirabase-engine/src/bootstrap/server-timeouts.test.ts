import { createServer } from "node:http"
import { once } from "node:events"
import { expect, test } from "vitest"

import { HEADERS_TIMEOUT_MS, KEEP_ALIVE_TIMEOUT_MS, LB_IDLE_TIMEOUT_SECONDS, httpServerOptions } from "./server-timeouts.js"

test("idle keep-alive outlives the load balancer idle timeout", () => {
  // The ALB in front of the engine keeps idle connections for 3600 s; Node's default
  // 5 s keep-alive makes it reuse sockets Node already closed (intermittent 502).
  expect(LB_IDLE_TIMEOUT_SECONDS).toBe(3_600)
  expect(KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(LB_IDLE_TIMEOUT_SECONDS * 1_000)
  expect(HEADERS_TIMEOUT_MS).toBeGreaterThan(KEEP_ALIVE_TIMEOUT_MS)
})

test("Node accepts the options and a real server listens with them", async () => {
  // headersTimeout above the default requestTimeout (300 s) makes Node throw at
  // construction (ERR_OUT_OF_RANGE) — i.e. the process would die on startup.
  const server = createServer(httpServerOptions(), (_req, res) => res.end("ok"))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    expect(server.keepAliveTimeout).toBe(KEEP_ALIVE_TIMEOUT_MS)
    expect(server.headersTimeout).toBe(HEADERS_TIMEOUT_MS)
    expect(server.requestTimeout).toBeGreaterThanOrEqual(server.headersTimeout)
    const { port } = server.address() as { port: number }
    const response = await fetch(`http://127.0.0.1:${port}/`)
    expect(await response.text()).toBe("ok")
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
