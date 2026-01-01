import { createServer, type Server, type Socket } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"

import type { Agent } from "undici"
import { afterEach, describe, expect, test, vi } from "vitest"

import { createQdrantTransport } from "../search-projection/qdrant/transport.js"
import { ProviderUnavailableError } from "../processing-contracts.js"
import { createOpenAIEmbedder } from "./embedding.js"
import {
  closeUpstreamConnections,
  createUpstreamDispatcher,
  DEFAULT_UPSTREAM_KEEPALIVE_MS,
  DEFAULT_UPSTREAM_MAX_CONNECTIONS,
  resolveUpstreamConnectionConfig,
  upstreamRequestOptions,
  type UpstreamRequestOptions,
} from "./upstream-connections.js"

/**
 * Keep-alive to upstream services, proven against a real socket server that counts connections.
 *
 * The server is written on `node:net` rather than `node:http` so that it controls every response header: Node's own
 * HTTP server announces `Keep-Alive: timeout=5`, and the client obeys such a hint. The providers in production send
 * none, which is the case that used to cost a new connection after about four idle seconds.
 */
type Seen = { readonly method: string; readonly path: string; readonly connection: number }

type Upstream = {
  readonly url: string
  /** Connections accepted so far. */
  readonly connections: () => number
  /** Connections open right now. */
  readonly open: () => number
  /** The most connections that were open at the same time. */
  readonly peak: () => number
  readonly requests: Seen[]
  close(): Promise<void>
}

type Behaviour = {
  /** Extra response header lines, without the trailing CRLF. */
  readonly headers?: readonly string[]
  /** Delay before the response is written. */
  readonly delayMs?: number
  /** Called for each request; returning "destroy" drops the connection without answering. */
  readonly onRequest?: (seen: Seen, nthOnConnection: number) => "answer" | "destroy"
  readonly body?: (seen: Seen) => string
}

async function startUpstream(behaviour: Behaviour = {}): Promise<Upstream> {
  const sockets = new Set<Socket>()
  const requests: Seen[] = []
  let accepted = 0
  let peak = 0
  const server: Server = createServer((socket) => {
    accepted += 1
    const connection = accepted
    sockets.add(socket)
    peak = Math.max(peak, sockets.size)
    let buffered = Buffer.alloc(0)
    let served = 0
    socket.on("close", () => sockets.delete(socket))
    socket.on("error", () => undefined)
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        const end = buffered.indexOf("\r\n\r\n")
        if (end < 0) return
        const head = buffered.subarray(0, end).toString("latin1")
        const length = Number(/^content-length:\s*(\d+)/imu.exec(head)?.[1] ?? "0")
        if (buffered.length < end + 4 + length) return
        buffered = buffered.subarray(end + 4 + length)
        const [method = "", path = ""] = head.split("\r\n", 1)[0]?.split(" ") ?? []
        const seen: Seen = { method, path, connection }
        requests.push(seen)
        served += 1
        if ((behaviour.onRequest?.(seen, served) ?? "answer") === "destroy") {
          socket.destroy()
          return
        }
        const body = behaviour.body?.(seen) ?? "{}"
        const lines = [
          "HTTP/1.1 200 OK",
          "content-type: application/json",
          `content-length: ${Buffer.byteLength(body)}`,
          ...(behaviour.headers ?? []),
        ]
        const write = (): void => {
          if (!socket.destroyed) socket.write(`${lines.join("\r\n")}\r\n\r\n${body}`)
        }
        if (behaviour.delayMs === undefined) write()
        else setTimeout(write, behaviour.delayMs)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the test server has no port")
  return {
    url: `http://127.0.0.1:${address.port}`,
    connections: () => accepted,
    open: () => sockets.size,
    peak: () => peak,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * `fetch` reads `dispatcher` from its second argument, but this project's `RequestInit` type does not declare it; the
 * adapters pass it the same way, by spreading `upstreamRequestOptions()`.
 */
function via(dispatcher: Agent): UpstreamRequestOptions {
  return { dispatcher }
}

const upstreams: Upstream[] = []
async function upstream(behaviour?: Behaviour): Promise<Upstream> {
  const started = await startUpstream(behaviour)
  upstreams.push(started)
  return started
}

/** Longer than the four seconds after which the runtime's default connection pool drops an idle connection. */
const PAST_DEFAULT_IDLE_MS = 6_000
/** Long enough for a connection to be handed back to the pool after its response was read. */
const SETTLE_MS = 100

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeUpstreamConnections()
  await Promise.all(upstreams.splice(0).map((started) => started.close()))
})

describe("upstream keep-alive", () => {
  test("the vector-index transport and the embedding adapter reuse one connection each across a six-second idle gap", async () => {
    const index = await upstream({ body: () => JSON.stringify({ result: { collections: [] }, status: "ok" }) })
    const embedding = await upstream({ body: () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }) })
    const transport = createQdrantTransport({ baseUrl: index.url, apiKey: undefined })
    const embedder = createOpenAIEmbedder(`${embedding.url}/v1`, "stub", "", { dimensions: 4 })
    const once = async (): Promise<void> => {
      const [listed, vectors] = await Promise.all([
        transport.send({ method: "GET", path: "/collections" }),
        embedder.embed(["hello"], "query"),
      ])
      expect(listed.status).toBe(200)
      expect(vectors).toHaveLength(1)
    }

    await once()
    await sleep(PAST_DEFAULT_IDLE_MS)
    await once()

    expect(index.requests).toHaveLength(2)
    expect(embedding.requests).toHaveLength(2)
    // Without the shared dispatcher each of these is 2: the idle connection is gone after about four seconds.
    expect(index.connections()).toBe(1)
    expect(embedding.connections()).toBe(1)
  }, 30_000)

  test("without the shared dispatcher the same gap costs a second connection (the behaviour being fixed)", async () => {
    const plain = await upstream()
    await (await fetch(`${plain.url}/a`)).text()
    await sleep(PAST_DEFAULT_IDLE_MS)
    await (await fetch(`${plain.url}/b`)).text()
    expect(plain.connections()).toBe(2)
  }, 30_000)

  test("an idle connection is closed after the configured time, and a server's longer hint does not extend it", async () => {
    const silent = await upstream()
    const generous = await upstream({ headers: ["connection: keep-alive", "keep-alive: timeout=120"] })
    const dispatcher = createUpstreamDispatcher({ keepAliveMs: 1_000, maxConnectionsPerOrigin: 4 })
    try {
      for (const target of [silent, generous]) await (await fetch(`${target.url}/a`, { method: "GET", ...via(dispatcher) })).text()
      expect([silent.open(), generous.open()]).toEqual([1, 1])
      await sleep(3_000)
      // This side closed both: nothing is left for a load balancer to time out.
      expect([silent.open(), generous.open()]).toEqual([0, 0])
      for (const target of [silent, generous]) await (await fetch(`${target.url}/b`, { method: "GET", ...via(dispatcher) })).text()
      expect([silent.connections(), generous.connections()]).toEqual([2, 2])
    } finally {
      await dispatcher.close()
    }
  }, 30_000)

  test("a server that announces a shorter idle time is obeyed", async () => {
    const brief = await upstream({ headers: ["connection: keep-alive", "keep-alive: timeout=2"] })
    const dispatcher = createUpstreamDispatcher({ keepAliveMs: 30_000, maxConnectionsPerOrigin: 4 })
    try {
      await (await fetch(`${brief.url}/a`, { method: "GET", ...via(dispatcher) })).text()
      await sleep(3_500)
      expect(brief.open()).toBe(0)
    } finally {
      await dispatcher.close()
    }
  }, 30_000)

  test("connections to one origin are bounded; the requests over the bound wait and all complete", async () => {
    const slow = await upstream({ delayMs: 150 })
    const dispatcher = createUpstreamDispatcher({ keepAliveMs: 5_000, maxConnectionsPerOrigin: 2 })
    try {
      const bodies = await Promise.all(Array.from({ length: 8 }, async (_, i) => (await fetch(`${slow.url}/${i}`, { method: "GET", ...via(dispatcher) })).text()))
      expect(bodies).toEqual(Array.from({ length: 8 }, () => "{}"))
      expect(slow.requests).toHaveLength(8)
      expect(slow.peak()).toBe(2)
      expect(slow.connections()).toBe(2)
    } finally {
      await dispatcher.close()
    }
  })

  test("requests are never pipelined: a connection carries one request at a time", async () => {
    const slow = await upstream({ delayMs: 100 })
    const dispatcher = createUpstreamDispatcher({ keepAliveMs: 5_000, maxConnectionsPerOrigin: 3 })
    try {
      await Promise.all(Array.from({ length: 3 }, async (_, i) => (await fetch(`${slow.url}/${i}`, { method: "GET", ...via(dispatcher) })).text()))
      // Three at once with room for three connections: one each, none queued behind another on the same socket.
      expect(new Set(slow.requests.map((seen) => seen.connection)).size).toBe(3)
    } finally {
      await dispatcher.close()
    }
  })
})

describe("a connection the peer dropped", () => {
  test("the vector-index transport resends once on a new connection (its operations are idempotent)", async () => {
    // The second request on a connection meets a socket the server has given up on: no response, connection reset.
    const flaky = await upstream({
      onRequest: (_seen, nth) => (nth === 2 ? "destroy" : "answer"),
      body: () => JSON.stringify({ result: true, status: "ok" }),
    })
    const transport = createQdrantTransport({ baseUrl: flaky.url, apiKey: undefined })
    expect((await transport.send({ method: "GET", path: "/collections" })).status).toBe(200)
    await sleep(SETTLE_MS)
    const retried = await transport.send({ method: "PUT", path: "/collections/c/points", body: { points: [] } })
    expect(retried.status).toBe(200)
    // First request, the dropped one, and its one resend on a second connection.
    expect(flaky.requests.map((seen) => [seen.method, seen.connection])).toEqual([["GET", 1], ["PUT", 1], ["PUT", 2]])
  })

  test("an embedding request is not resent: the provider may have received it, and each attempt is a ledger row", async () => {
    const flaky = await upstream({
      onRequest: (_seen, nth) => (nth === 2 ? "destroy" : "answer"),
      body: () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }),
    })
    const embedder = createOpenAIEmbedder(`${flaky.url}/v1`, "stub", "", { dimensions: 4 })
    await embedder.embed(["one"], "query")
    await sleep(SETTLE_MS)
    await expect(embedder.embed(["two"], "query")).rejects.toBeInstanceOf(ProviderUnavailableError)
    expect(flaky.requests).toHaveLength(2)
    // The next call works: the dead connection left the pool.
    await expect(embedder.embed(["three"], "query")).resolves.toHaveLength(1)
    expect(flaky.requests).toHaveLength(3)
  })
})

describe("shutdown and configuration", () => {
  test("closing drops idle connections, lets a request in flight finish, and a later call starts a new pool", async () => {
    const slow = await upstream({ delayMs: 300 })
    const idle = await upstream()
    await (await fetch(`${idle.url}/a`, { method: "GET", ...upstreamRequestOptions() })).text()
    expect(idle.open()).toBe(1)
    const inFlight = fetch(`${slow.url}/a`, { method: "GET", ...upstreamRequestOptions() }).then((response) => response.text())
    await sleep(50)
    await closeUpstreamConnections()
    await expect(inFlight).resolves.toBe("{}")
    await sleep(50)
    expect([idle.open(), slow.open()]).toEqual([0, 0])

    await (await fetch(`${idle.url}/b`, { method: "GET", ...upstreamRequestOptions() })).text()
    expect(idle.connections()).toBe(2)
  })

  test("defaults, limits and the off switch", () => {
    expect(resolveUpstreamConnectionConfig({})).toEqual({
      keepAliveMs: DEFAULT_UPSTREAM_KEEPALIVE_MS,
      maxConnectionsPerOrigin: DEFAULT_UPSTREAM_MAX_CONNECTIONS,
    })
    // Half the 60 s after which a load balancer closes an idle connection.
    expect(DEFAULT_UPSTREAM_KEEPALIVE_MS).toBe(30_000)
    expect(resolveUpstreamConnectionConfig({ MIRABASE_UPSTREAM_KEEPALIVE_MS: "45000", MIRABASE_UPSTREAM_MAX_CONNECTIONS: "8" }))
      .toEqual({ keepAliveMs: 45_000, maxConnectionsPerOrigin: 8 })
    for (const bad of ["-1", "1.5", "600001", "soon"]) {
      expect(() => resolveUpstreamConnectionConfig({ MIRABASE_UPSTREAM_KEEPALIVE_MS: bad })).toThrow(/MIRABASE_UPSTREAM_KEEPALIVE_MS/u)
    }
    for (const bad of ["0", "1025", "many"]) {
      expect(() => resolveUpstreamConnectionConfig({ MIRABASE_UPSTREAM_MAX_CONNECTIONS: bad })).toThrow(/MIRABASE_UPSTREAM_MAX_CONNECTIONS/u)
    }
  })

  test("MIRABASE_UPSTREAM_KEEPALIVE_MS=0 passes no dispatcher, so fetch behaves as before", async () => {
    vi.stubEnv("MIRABASE_UPSTREAM_KEEPALIVE_MS", "0")
    await closeUpstreamConnections()
    expect(upstreamRequestOptions()).toEqual({})
  })

  test("one dispatcher serves every caller in the process", () => {
    expect(upstreamRequestOptions().dispatcher).toBeDefined()
    expect(upstreamRequestOptions().dispatcher).toBe(upstreamRequestOptions().dispatcher)
  })
})
