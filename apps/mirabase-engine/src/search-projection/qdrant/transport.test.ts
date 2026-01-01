import { afterEach, expect, test, vi } from "vitest"

import {
  QdrantRequestError,
  QdrantResponseShapeError,
  QdrantUnavailableError,
  createQdrantTransport,
  qdrantCall,
  qdrantResult,
} from "./transport.js"

type FetchCall = { readonly url: string; readonly init: RequestInit }

function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return handler({ url, init })
  })
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("authentication uses the api-key header, and no header is sent without a key", async () => {
  const withKey = stubFetch(() => new Response(JSON.stringify({ result: true }), { status: 200 }))
  await createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: "secret" })
    .send({ method: "GET", path: "/collections" })
  const headers = withKey[0]?.init.headers as Record<string, string>
  expect(headers["api-key"]).toBe("secret")
  expect(headers["authorization"]).toBeUndefined()

  vi.unstubAllGlobals()
  const withoutKey = stubFetch(() => new Response(JSON.stringify({ result: true }), { status: 200 }))
  await createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
    .send({ method: "GET", path: "/collections" })
  expect((withoutKey[0]?.init.headers as Record<string, string>)["api-key"]).toBeUndefined()
})

test("every outbound request carries a timeout signal", async () => {
  const calls = stubFetch(() => new Response(JSON.stringify({ result: true }), { status: 200 }))
  await createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
    .send({ method: "GET", path: "/collections" })
  expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal)
})

test("a trailing slash on baseUrl is removed so paths have no double slash", async () => {
  const calls = stubFetch(() => new Response(JSON.stringify({ result: true }), { status: 200 }))
  await createQdrantTransport({ baseUrl: "http://127.0.0.1:6333///", apiKey: undefined })
    .send({ method: "GET", path: "/collections" })
  expect(calls[0]?.url).toBe("http://127.0.0.1:6333/collections")
})

test("a non-2xx response throws with the upstream message", async () => {
  stubFetch(() => new Response(
    JSON.stringify({ status: { error: "Not found: Collection `x` doesn't exist!" } }),
    { status: 404 },
  ))
  const transport = createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
  await expect(qdrantCall(transport, { method: "GET", path: "/collections/x" }))
    .rejects.toThrow(/doesn't exist/)
  await expect(qdrantCall(transport, { method: "GET", path: "/collections/x" }))
    .rejects.toBeInstanceOf(QdrantRequestError)
})

test("explicitly accepted status codes are not failures", async () => {
  stubFetch(() => new Response(JSON.stringify({ status: { error: "already exists" } }), { status: 409 }))
  const transport = createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
  const response = await qdrantCall(transport, { method: "PUT", path: "/collections/x" }, [409])
  expect(response.status).toBe(409)
})

test("a keep-alive connection closed by the peer is retried once, and a timeout is not retried", async () => {
  let attempts = 0
  stubFetch(() => {
    attempts += 1
    if (attempts === 1) {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
      })
    }
    return new Response(JSON.stringify({ result: true }), { status: 200 })
  })
  const transport = createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
  await expect(transport.send({ method: "GET", path: "/collections" })).resolves.toMatchObject({ status: 200 })
  expect(attempts).toBe(2)

  vi.unstubAllGlobals()
  let timeouts = 0
  stubFetch(() => {
    timeouts += 1
    throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })
  })
  await expect(createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
    .send({ method: "GET", path: "/collections" })).rejects.toBeInstanceOf(QdrantUnavailableError)
  expect(timeouts).toBe(1)
})

test("a connection failure is a separate error with no status code", async () => {
  stubFetch(() => {
    throw new TypeError("fetch failed")
  })
  const transport = createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
  await expect(transport.send({ method: "GET", path: "/collections" }))
    .rejects.toBeInstanceOf(QdrantUnavailableError)
})

test("credentials embedded in the URL are not included in the error message", async () => {
  stubFetch(() => {
    throw new TypeError("fetch failed")
  })
  const transport = createQdrantTransport({
    baseUrl: "https://admin:s3cret@vector.example.com:6333",
    apiKey: undefined,
  })
  const failure = await transport.send({ method: "GET", path: "/collections" }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(QdrantUnavailableError)
  const message = (failure as Error).message
  expect(message).not.toContain("s3cret")
  expect(message).not.toContain("admin")
  expect(message).toContain("vector.example.com")
})

test("a non-JSON response is kept as raw text", async () => {
  stubFetch(() => new Response("<html>502 Bad Gateway</html>", { status: 502 }))
  const transport = createQdrantTransport({ baseUrl: "http://127.0.0.1:6333", apiKey: undefined })
  await expect(qdrantCall(transport, { method: "GET", path: "/collections" }))
    .rejects.toThrow(/502 Bad Gateway/)
})

test("a success response without result throws instead of yielding undefined", () => {
  const request = { method: "GET" as const, path: "/collections" }
  expect(() => qdrantResult(request, { status: 200, body: { status: "ok" } }))
    .toThrow(QdrantResponseShapeError)
  expect(qdrantResult(request, { status: 200, body: { result: { points: [] } } })).toEqual({ points: [] })
})
