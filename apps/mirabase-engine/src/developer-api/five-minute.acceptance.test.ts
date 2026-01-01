import { bindDbToScope } from "@mirabase/database"
import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { bootstrapDeveloperTenant } from "../ops/developer-bootstrap.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"

/**
 * Five-minute acceptance: getting a key, writing and searching need no Space id; the next request after a write finds
 * it; the `context` response explains its sources.
 *
 * Uses only what a caller really has: one key from `developer-bootstrap` and the requests listed in `/llms.txt`. The
 * key is really verified; routes, database and authoritative rehydration are real, and the model is a free fake. No
 * wall clock is measured: the five minutes stand for the number of integration steps, and the steps are what this test
 * fixes.
 */

const TENANT = "tenant-five-minutes"
const NEEDLE = "灰度窗口定在周四上午十点"
const FILE = "/notes/launch.md"

type Hit = { readonly path?: string; readonly text: string; readonly freshness?: string; readonly citation_id: string }
type Pack = {
  readonly pack_id: string
  readonly items: readonly (Hit & { readonly source: string })[]
  readonly route: {
    readonly purpose: string
    readonly tier: string
    readonly rules_fired: readonly string[]
    readonly sources: readonly { readonly source: string; readonly budget: number; readonly used: number; readonly picked: number; readonly why: string }[]
  }
  readonly tokens_used: number
  readonly budget_tokens: number
}

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let token: string
let spaceId: string
/** Every request the caller sends. Acceptance says no Space id is needed, so that is checked literally. */
let requests: string[]

function send(path: string, init: RequestInit = {}): Promise<Response> {
  requests.push(`${init.method ?? "GET"} ${path} ${typeof init.body === "string" ? init.body : ""}`)
  return Promise.resolve(app.request(path, { ...init, headers: keyHeaders(token, init.headers as Record<string, string> | undefined) }))
}

function post(path: string, body: unknown): Promise<Response> {
  return send(path, { method: "POST", body: JSON.stringify(body) })
}

function expectNoSpaceIdSent(): void {
  expect(requests.filter((request) => request.includes(spaceId))).toEqual([])
}

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: FILE_ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
  })
  requests = []
  app = fixture.appWithEnv(FILE_ENV)
  // Step one: get a key. The operator runs `developer-bootstrap` once, and the developer holds only this one string.
  const receipt = await bootstrapDeveloperTenant(
    bindDbToScope(fixture.engine.db, { kind: "tenant", tenant: TENANT }),
    { tenantId: TENANT, spaceName: "Default", keyName: "root" },
  )
  token = receipt.key.token
  spaceId = receipt.space_id
})

afterEach(async () => {
  await fixture.close()
})

function explained(pack: Pack): void {
  const knowledge = pack.route.sources.find((report) => report.source === "knowledge")
  expect(knowledge).toMatchObject({ picked: 1 })
  expect(knowledge?.used).toBeGreaterThan(0)
  expect(knowledge?.why).toEqual(expect.any(String))
  expect(pack.route.rules_fired.length).toBeGreaterThan(0)
  expect(pack.route.rules_fired.join(" ")).not.toContain(NEEDLE)
  expect(pack.tokens_used).toBeLessThanOrEqual(pack.budget_tokens)
  expect(pack.items.find((item) => item.path === FILE)).toMatchObject({ source: "knowledge" })
}

describe("five minutes", () => {
  test("REST: write, find it on the next request, context explains its sources, report what was used", async () => {
    // `/llms.txt` needs no credentials and lists exactly these three requests.
    const guide = await (await Promise.resolve(app.request("/llms.txt"))).text()
    for (const line of ["PUT  /v2/spaces/default/files?path=", "POST /v2/retrieval/search", "POST /v2/retrieval/context"]) {
      expect(guide).toContain(line)
    }

    const write = await send(`/v2/spaces/default/files?path=${encodeURIComponent(FILE)}`, {
      method: "PUT", headers: { "content-type": "text/markdown" }, body: `# 上线\n\n${NEEDLE}。\n`,
    })
    expect(write.status).toBe(201)
    expect(await write.json()).toMatchObject({ entry: { file: { path: FILE }, knowledge: { state: "searchable" } } })

    // The next request after the write finds it, before any processing job has run.
    const searched = await post("/v2/retrieval/search", { query: NEEDLE })
    expect(searched.status).toBe(200)
    const hits = (await searched.json() as { data: readonly Hit[] }).data
    expect(hits[0]).toMatchObject({ path: FILE, freshness: "pending_index" })
    expect(hits[0]?.text).toContain(NEEDLE)

    const fresh = await post("/v2/retrieval/context", { task: NEEDLE })
    expect(fresh.status).toBe(200)
    explained(await fresh.json() as Pack)

    await processUntilIdle(fixture.engine)
    const indexed = await post("/v2/retrieval/context", { task: NEEDLE })
    const pack = await indexed.json() as Pack
    explained(pack)
    expect(pack.items.find((item) => item.path === FILE)?.freshness).toBeUndefined()

    const used = pack.items.find((item) => item.path === FILE)?.citation_id ?? ""
    expect((await post(`/v2/retrieval/context/${pack.pack_id}/feedback`, { used_citation_ids: [used] })).status).toBe(204)
    expect(requests.length).toBeLessThanOrEqual(5)
    expectNoSpaceIdSent()
  })

  test("MCP: the same key and the same four steps, without space_id", async () => {
    const call = async (name: string, args: unknown): Promise<Record<string, unknown>> => {
      const response = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      expect(response.status).toBe(200)
      const { result } = await response.json() as { result: { isError: boolean; content: readonly { text: string }[] } }
      expect(result.isError, JSON.stringify(result.content)).toBe(false)
      return JSON.parse(result.content[0]?.text ?? "null") as Record<string, unknown>
    }
    const callText = async (name: string, args: unknown): Promise<string> => {
      const response = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      expect(response.status).toBe(200)
      const { result } = await response.json() as { result: { isError: boolean; content: readonly { text: string }[] } }
      expect(result.isError, JSON.stringify(result.content)).toBe(false)
      return result.content[0]?.text ?? ""
    }
    expect(await (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "acceptance", version: "1" } } })).json())
      .toMatchObject({ result: { serverInfo: { name: "mirabase-developer" }, protocolVersion: "2025-06-18" } })

    expect(await call("mira.files.write", { path: FILE, content: `# 上线\n\n${NEEDLE}。\n` })).toMatchObject({ entry: { knowledge: { state: "searchable" } } })
    const hits = (await call("mira.search", { query: NEEDLE }))["data"] as readonly Hit[]
    expect(hits[0]).toMatchObject({ path: FILE, freshness: "pending_index" })

    await processUntilIdle(fixture.engine)
    // By default the tool's text is the pack laid out for the model, ending with its pack_id.
    const text = (await callText("mira.context", { task: NEEDLE }))
    expect(text).toContain(`[c1] ${FILE}`)
    expect(text).toContain(NEEDLE)
    expect(text).toMatch(/\npack_id: trc_[0-9a-f]+(?:\n|$)/u)
    // `render: "json"` returns the JSON response as the text, for a caller that reads the fields.
    const pack = await call("mira.context", { task: NEEDLE, render: "json" }) as unknown as Pack
    explained(pack)
    const used = pack.items.find((item) => item.path === FILE)?.citation_id ?? ""
    expect(await call("mira.context.feedback", { pack_id: pack.pack_id, used_citation_ids: [used] })).toEqual({ accepted: true })
    expectNoSpaceIdSent()
  })
})
