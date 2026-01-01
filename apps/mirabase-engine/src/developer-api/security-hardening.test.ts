import { createServer, request as httpRequest } from "node:http"
import type { AddressInfo } from "node:net"

import { getRequestListener } from "@hono/node-server"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { assertJsonShape } from "../cloud-api/http.js"
import { guardRawPath, unsafeRequestPath } from "../security/raw-path-guard.js"

import { keyHeaders } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { openWebhookWorld, type WebhookWorld } from "./webhook-test-support.js"

// Security probes: large request bodies that could crash the API process, malformed input returning 500, `..` and
// backslashes in paths, and security response headers.

let world: WebhookWorld

beforeAll(async () => { world = await openWebhookWorld({ engineEnv: FILE_ENV }) }, 120_000)
afterAll(async () => { await world.fixture.close() })

async function raw(method: string, path: string, body: string, contentType = "application/json"): Promise<Response> {
  return await world.app.request(path, { method, headers: keyHeaders(world.admin.token, { "content-type": contentType }), body })
}

/** Measures how far the heap peak during one request exceeds the starting heap, sampled every 2 ms. */
async function heapPeak<T>(run: () => Promise<T>): Promise<{ readonly result: T; readonly growthMb: number; readonly ms: number }> {
  const base = process.memoryUsage().heapUsed
  let peak = base
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().heapUsed) }, 2)
  const started = Date.now()
  try {
    const result = await run()
    peak = Math.max(peak, process.memoryUsage().heapUsed)
    return { result, growthMb: (peak - base) / 1e6, ms: Date.now() - started }
  } finally {
    clearInterval(timer)
  }
}

describe("P1: oversized and adversarial JSON bodies are refused fast with bounded memory", () => {
  test("batch-status with 3M wrong-typed ids (6 MB): refused, quickly, without materialising the array", async () => {
    const body = JSON.stringify({ version_ids: Array(3_000_000).fill(1) })
    const { result, ms, growthMb } = await heapPeak(() => raw("POST", "/v2/versions/batch-status", body))
    expect([413, 422]).toContain(result.status)
    expect(ms).toBeLessThan(1_500)
    expect(growthMb).toBeLessThan(120)
  })

  test("a 16 MB body of wrong-typed array items on a content route (ingest): refused before parsing", async () => {
    const items = Array(8_000_000).fill("1").join(",")
    const body = `{"kind":"text","text":"x","metadata":{"tags":[${items}]}}`
    expect(body.length).toBeGreaterThan(16_000_000)
    const { result, ms, growthMb } = await heapPeak(() => raw("POST", `/v2/spaces/${TREE_SPACE}/ingest`, body))
    expect(result.status, await result.clone().text()).toBe(422)
    expect(((await result.json()) as { error: { code: string } }).error.code).toBe("validation_error")
    expect(ms).toBeLessThan(2_000)
    expect(growthMb).toBeLessThan(200)
  })

  test("a 16 MB body on a route that takes no content: 413 without reading it all", async () => {
    const body = JSON.stringify({ version_ids: ["ver_1"], pad: "x".repeat(16_000_000) })
    const { result, ms } = await heapPeak(() => raw("POST", "/v2/versions/batch-status", body))
    expect(result.status).toBe(413)
    expect(ms).toBeLessThan(1_500)
  })

  test("500k-deep nesting: 422, not 500", async () => {
    const deep = (n: number) => "[".repeat(n) + "]".repeat(n)
    // 1 MB: routes without content reject by size first (413); 65 levels are rejected by depth (422). Neither is a 500.
    const search = await raw("POST", "/v2/retrieval/search", `{"query":"x","filter":${deep(500_000)}}`)
    expect(search.status, await search.clone().text()).toBe(413)
    const shallow = await raw("POST", "/v2/retrieval/search", `{"query":"x","filter":${deep(65)}}`)
    expect(shallow.status, await shallow.clone().text()).toBe(422)
    const ingest = await raw("POST", `/v2/spaces/${TREE_SPACE}/ingest`, `{"kind":"text","text":"x","metadata":${'{"a":'.repeat(100_000)}1${"}".repeat(100_000)}}`)
    expect(ingest.status, await ingest.clone().text()).toBe(422)
  })
})

// Content routes (32 MiB) accept tens of millions of tiny values. On a 1 GB heap a 31 MB grid of `{}` or over two
// million metadata keys would overflow it. These cases must also pass under `--max-old-space-size=1024`
// (`NODE_OPTIONS`).
describe("round 2 P1: many tiny values on content routes", () => {
  const grid = (inner: string, outer: number): string => {
    const row = `[${Array(9_999).fill(inner).join(",")}]`
    return `[${Array(outer).fill(row).join(",")}]`
  }

  test("31 MB of {} (1080 × 9999) on ingest: 422 before parsing, bounded memory", async () => {
    const body = `{"kind":"text","text":"x","zz":${grid("{}", 1_080)}}`
    expect(body.length).toBeGreaterThan(30_000_000)
    const { result, ms, growthMb } = await heapPeak(() => raw("POST", `/v2/spaces/${TREE_SPACE}/ingest`, body))
    expect(result.status, await result.clone().text()).toBe(422)
    expect(ms).toBeLessThan(3_000)
    expect(growthMb).toBeLessThan(300)
  })

  test("2.4M metadata keys on ingest, and 1001 keys in one object: 422", async () => {
    const keys = (n: number) => `{${Array.from({ length: n }, (_, i) => `"k${String(i)}":[]`).join(",")}}`
    const { result, ms } = await heapPeak(() => raw("POST", `/v2/spaces/${TREE_SPACE}/ingest`, `{"kind":"text","text":"x","metadata":${keys(2_400_000)}}`))
    expect(result.status, await result.clone().text()).toBe(422)
    expect(ms).toBeLessThan(3_000)
    const small = await raw("POST", `/v2/spaces/${TREE_SPACE}/ingest`, `{"kind":"text","text":"x","metadata":${keys(1_001)}}`)
    expect(small.status).toBe(422)
    expect(((await small.json()) as { error: { message: string } }).error.message).toMatch(/more than 1000 keys/u)
  })

  test("MCP and files batch: the same caps", async () => {
    const mcp = await world.app.request("/mcp", {
      method: "POST", headers: keyHeaders(world.admin.token, { "content-type": "application/json", accept: "application/json, text/event-stream" }),
      body: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mira.search","arguments":{"query":"x","space_ids":${grid("{}", 20)}}}}`,
    })
    expect(mcp.status).toBe(422)
    const batch = await raw("POST", `/v2/spaces/${TREE_SPACE}/files/batch`, `{"items":${grid("{}", 20)}}`)
    expect(batch.status).toBe(422)
  })
})

describe("round 2 P3: tree operations, branch merge and answer take content-sized bodies", () => {
  test.each([
    `/v2/spaces/${TREE_SPACE}/tree/operations`, `/v2/spaces/${TREE_SPACE}/branches/brn_missing/merge`, "/v2/retrieval/answer",
  ])("%s: a 300 KB body is read (no 413)", async (path) => {
    const response = await raw("POST", path, JSON.stringify({ padding: "x".repeat(300_000) }))
    expect(response.status, await response.clone().text()).not.toBe(413)
  })
})

describe("the shape scan itself", () => {
  test("limits, escapes and pairs", () => {
    expect(() => { assertJsonShape(`[${Array(10_000).fill(0).join(",")}]`) }).not.toThrow()
    expect(() => { assertJsonShape(`[${Array(10_001).fill(0).join(",")}]`) }).toThrow(/more than 10000 items/u)
    expect(() => { assertJsonShape(`{"a":"${",".repeat(50_000)}"}`) }).not.toThrow()
    expect(() => { assertJsonShape("[".repeat(64) + "]".repeat(64)) }).not.toThrow()
    expect(() => { assertJsonShape("[".repeat(65) + "]".repeat(65)) }).toThrow(/deeper than 64/u)
    expect(() => { assertJsonShape('{"a":"\\\\u0000"}') }).not.toThrow()
    expect(() => { assertJsonShape('{"a":"\\u0000"}') }).toThrow(/NUL/u)
    expect(() => { assertJsonShape('{"a":"\\ud83d\\ude00 \\"[[["}') }).not.toThrow()
    expect(() => { assertJsonShape('{"a":"\\ude00"}') }).toThrow(/unpaired/u)
    expect(() => { assertJsonShape('{"a":"\\ud83d x"}') }).toThrow(/unpaired/u)
    // A part list of ten thousand parts, the largest valid structure, passes; the total number of values and the keys
    // of one object are capped.
    expect(() => { assertJsonShape(`{"parts":[${Array.from({ length: 10_000 }, (_, i) => `{"part_number":${String(i + 1)},"etag":"e"}`).join(",")}]}`) }).not.toThrow()
    expect(() => { assertJsonShape(`[${Array(30).fill(`[${Array(9_000).fill(0).join(",")}]`).join(",")}]`) }).toThrow(/more than 100000 values/u)
    expect(() => { assertJsonShape(`{${Array.from({ length: 1_000 }, (_, i) => `"k${String(i)}":1`).join(",")}}`) }).not.toThrow()
    expect(() => { assertJsonShape(`{${Array.from({ length: 1_001 }, (_, i) => `"k${String(i)}":1`).join(",")}}`) }).toThrow(/more than 1000 keys/u)
    const started = Date.now()
    expect(() => { assertJsonShape(`{"a":[${Array(8_000_000).fill(1).join(",")}]}`) }).toThrow()
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

describe("P3: malformed text is a 422, not a 500", () => {
  test.each([
    ["NUL in text", `/v2/spaces/${TREE_SPACE}/ingest`, '{"kind":"text","text":"a\\u0000b"}'],
    ["NUL in a metadata key", `/v2/spaces/${TREE_SPACE}/ingest`, '{"kind":"text","text":"ab","metadata":{"a\\u0000b":"x"}}'],
    ["lone surrogate in text", `/v2/spaces/${TREE_SPACE}/ingest`, '{"kind":"text","text":"a\\ud800b"}'],
    ["lone surrogate in a query", "/v2/retrieval/search", '{"query":"\\ud800"}'],
  ])("%s", async (_label, path, body) => {
    const response = await raw("POST", path, body)
    expect(response.status, await response.clone().text()).toBe(422)
  })
})

describe("P3: dot-dot, backslashes and encoded traversal in the URL path are refused before routing", () => {
  const UNSAFE = [
    "/v2/..\\ready", "/v2/%2e%2e/ready", "/v2/%2E%2E%5Cready", "/v2/spaces/..%2F..%2Fready", "/v2/a/../../ready", "/v2\\..\\ready",
    "/v2/%252e%252e/ready", "/v2/./ready", "/v2/x%00y",
  ]

  test.each(UNSAFE)("%s is unsafe as sent", (path) => {
    expect(unsafeRequestPath(path)).toBe(true)
  })

  test.each(["/v2/whoami", "/v2/spaces/col_1/files?path=/a/../b.md", "/v2/entries/ent_1?x=%2e%2e", "/ready", "/"])("%s is fine", (path) => {
    expect(unsafeRequestPath(path)).toBe(false)
  })

  test("through a real server, the raw request line never reaches /ready", async () => {
    const reached: string[] = []
    const fetch = guardRawPath((request: Request) => {
      reached.push(new URL(request.url).pathname)
      return new Response("{\"ready\":true}", { headers: { "content-type": "application/json" } })
    })
    const server = createServer(getRequestListener(fetch))
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve) })
    const port = (server.address() as AddressInfo).port
    const get = (path: string) => new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (response) => { response.resume(); resolve(response.statusCode ?? 0) })
      request.on("error", reject)
      request.end()
    })
    try {
      for (const path of UNSAFE) expect(await get(path), path).toBe(400)
      expect(reached).toEqual([])
      expect(await get("/v2/whoami")).toBe(200)
      expect(reached).toEqual(["/v2/whoami"])
    } finally {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    }
  })
})

describe("round 2 P2: a Space external_id that the path guard would refuse is refused when it is set", () => {
  test.each(["users/42", "users\\42", "50%2e", "a%00b", "tab\there", "..", "."])("%j: 422 on create; a plain id works", async (externalId) => {
    const created = await world.app.request("/v2/spaces", {
      method: "POST", headers: keyHeaders(world.admin.token, { "content-type": "application/json" }), body: JSON.stringify({ name: "ext", external_id: externalId }),
    })
    expect(created.status, await created.clone().text()).toBe(422)
    expect(unsafeRequestPath(`/v2/spaces/ext:${encodeURIComponent(externalId)}/tree`) || /[/\\%\u0000-\u001f]|^\.\.?$/u.test(externalId)).toBe(true)
  })

  // Creating by path (`PUT /v2/spaces/ext:<id>`) goes through the same check.
  test.each(["..", ".", "50%", "a\u001bb", "tab\there"])("PUT /v2/spaces/ext:%j creates nothing: 422", async (externalId) => {
    const response = await world.app.request(`/v2/spaces/ext:${encodeURIComponent(externalId)}`, {
      method: "PUT", headers: keyHeaders(world.admin.token, { "content-type": "application/json" }), body: "{}",
    })
    expect(response.status, await response.clone().text()).toBe(422)
  })

  test("an ordinary external_id is created and works in a path", async () => {
    const created = await world.app.request("/v2/spaces", {
      method: "POST", headers: keyHeaders(world.admin.token, { "content-type": "application/json" }), body: JSON.stringify({ name: "ext ok", external_id: "user-42.a_b:c@d" }),
    })
    expect(created.status, await created.clone().text()).toBe(201)
    const path = `/v2/spaces/ext:${encodeURIComponent("user-42.a_b:c@d")}/tree`
    expect(unsafeRequestPath(path)).toBe(false)
    expect((await world.app.request(path, { headers: keyHeaders(world.admin.token) })).status).toBe(200)
  })
})

describe("P3: security headers", () => {
  test("HSTS on every response, nosniff on JSON, a sandbox CSP on file content", async () => {
    const whoami = await world.app.request("/v2/whoami", { headers: keyHeaders(world.admin.token) })
    expect(whoami.headers.get("strict-transport-security")).toMatch(/max-age=\d{7,}/u)
    expect(whoami.headers.get("x-content-type-options")).toBe("nosniff")
    await world.files.write("/sec/page.html", "<html><script>alert(1)</script></html>", { "content-type": "text/html" })
    const file = await world.files.get("/sec/page.html")
    expect(file.status).toBe(200)
    expect(file.headers.get("content-security-policy")).toContain("sandbox")
    expect(file.headers.get("x-content-type-options")).toBe("nosniff")
  })
})
