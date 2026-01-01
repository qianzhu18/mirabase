import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { AnswerProvider } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { INSIDE_WORD, openReadWorld, OUTSIDE_WORD, send, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Candidate counts, ranks and fusion scores reported by `explain: true` and `GET /v2/retrieval/traces/{id}` cover only
// candidates the caller can read. Candidates are fetched per tenant and Space before authorization, so counting them
// all would let a member with a read root learn whether a file outside it mentions a word.
//
// Three layers are covered: with `path`, the path is intersected with the read root first; when some Spaces have a root
// and some do not, the root is pushed down into `readRootScope`; where it cannot be pushed down (an agent with its own
// private memory), the `explain` recorder counts only chunks that pass the authorization re-check. The response must be
// identical to the one for a word that appears nowhere.

type Json = Record<string, unknown>

async function ok<T = Json>(pending: Response | Promise<Response>): Promise<T> {
  const response = await pending
  const text = await response.clone().text()
  if (response.status >= 300) throw new Error(`expected 2xx, got ${String(response.status)}: ${text}`)
  return await response.json() as T
}

const NOWHERE = "完全不存在的词语"
/** The part of `OUTSIDE_WORD` that appears only outside the read root; its other part appears on both sides. */
const OUTSIDE_ONLY = "猕猴桃"

function lexicalCount(explain: unknown): number {
  const candidates = ((explain as Json)["candidates"] ?? []) as Json[]
  return Number(candidates.find((row) => row["branch"] === "lexical")?.["count"] ?? 0)
}

describe("read root: explain and traces count only readable candidates", () => {
  let world: ReadWorld
  beforeAll(async () => { world = await openReadWorld(); await processUntilIdle(world.fixture.engine) }, 120_000)
  afterAll(async () => { await world.fixture.close() })

  const search = (body: Json, token: string) => ok<Json>(send(world, "POST", "/v2/retrieval/search", body, token))

  test("with path pointing outside the read root, explain is identical to that of a word that appears nowhere", async () => {
    const outside = await search({ query: OUTSIDE_WORD, path: "/outside.md", explain: true }, world.carol.token)
    const control = await search({ query: NOWHERE, path: "/outside.md", explain: true }, world.carol.token)
    expect(outside["data"]).toEqual([])
    expect((outside["explain"] as Json)["candidates"]).toEqual([])
    expect((outside["explain"] as Json)["fused_count"]).toBe(0)
    expect({ ...(outside["explain"] as Json), terms: [] }).toEqual({ ...(control["explain"] as Json), terms: [] })
    // The directory contains the read root: only the part under the root is searched, and content inside the root is
    // still found.
    const root = await search({ query: INSIDE_WORD, path: "/", explain: true }, world.carol.token)
    expect((root["data"] as Json[]).map((hit) => hit["path"])).toEqual(["/team/in.md"])
    // The second part of `OUTSIDE_WORD` also appears inside the root, so this asks for `OUTSIDE_ONLY`, which appears
    // only outside.
    const outsideFromRoot = await search({ query: OUTSIDE_ONLY, path: "/", explain: true }, world.carol.token)
    expect(lexicalCount(outsideFromRoot["explain"])).toBe(0)
  })

  test("without path, when some visible Spaces have a root and some do not, neither explain nor traces count candidates outside the root", async () => {
    const spaces = await ok<{ data: Json[] }>(send(world, "GET", "/v2/spaces", undefined, world.carol.token))
    // Precondition: carol also sees a Space without a read root (her own default Space), so not every Space has a root
    // to push down.
    expect(spaces.data.some((space) => space["read_root"] === undefined)).toBe(true)
    const probe = await search({ query: OUTSIDE_ONLY, explain: true }, world.carol.token)
    expect(probe["data"]).toEqual([])
    expect(lexicalCount(probe["explain"])).toBe(0)
    expect((probe["explain"] as Json)["fused_count"]).toBe(0)
    const plain = await search({ query: OUTSIDE_ONLY }, world.carol.token)
    const trace = await ok<Json>(send(world, "GET", `/v2/retrieval/traces/${String(plain["trace_id"])}`, undefined, world.carol.token))
    const summary = trace["summary"] as Json
    expect(Number((summary["candidates"] as Json | undefined)?.["lexical"] ?? 0)).toBe(0)
    expect(summary["fused_count"]).toBe(0)
    // Candidates inside the root still count: the same caller asking for a word inside gets 1 in the lexical branch.
    const inside = await search({ query: INSIDE_WORD, explain: true }, world.carol.token)
    expect(lexicalCount(inside["explain"])).toBe(1)
  })

  test("a caller whose root cannot be pushed down (an agent key with private memory): the recorder counts only chunks passing the authorization re-check and ranks only among them", async () => {
    const outside = await search({ query: OUTSIDE_ONLY, explain: true }, world.agent.token)
    expect(outside["data"]).toEqual([])
    expect((outside["explain"] as Json)["candidates"]).toEqual([])
    expect((outside["explain"] as Json)["fused_count"]).toBe(0)
    const plain = await search({ query: OUTSIDE_ONLY }, world.agent.token)
    const trace = await ok<Json>(send(world, "GET", `/v2/retrieval/traces/${String(plain["trace_id"])}`, undefined, world.agent.token))
    expect(Number(((trace["summary"] as Json)["candidates"] as Json | undefined)?.["lexical"] ?? 0)).toBe(0)
    expect((trace["summary"] as Json)["fused_count"]).toBe(0)
    // The queried word appears on both sides: the chunk outside the root is not counted and takes no rank.
    const both = await search({ query: "协议", explain: true }, world.agent.token)
    const hits = both["data"] as Json[]
    expect(hits.map((hit) => hit["path"])).toEqual(["/team/in.md"])
    expect(lexicalCount(both["explain"])).toBe(1)
    expect(((hits[0]?.["explain"] as Json)["found_by"] as Json[]).find((row) => row["branch"] === "lexical")?.["rank"]).toBe(1)
    expect(((hits[0]?.["explain"] as Json)["fused"] as Json)["rank"]).toBe(1)
  })

  test("per-stage durations in traces go only to managers; members get stages and statuses", async () => {
    const own = await search({ query: INSIDE_WORD }, world.carol.token)
    const memberView = await ok<Json>(send(world, "GET", `/v2/retrieval/traces/${String(own["trace_id"])}`, undefined, world.carol.token))
    const memberStages = (memberView["summary"] as Json)["stages"] as Json[]
    expect(memberStages.length).toBeGreaterThan(0)
    expect(memberStages.every((stage) => stage["duration_ms"] === undefined && typeof stage["status"] === "string")).toBe(true)
    const managerView = await ok<Json>(send(world, "GET", `/v2/retrieval/traces/${String(own["trace_id"])}`, undefined, world.admin.token))
    expect(((managerView["summary"] as Json)["stages"] as Json[]).some((stage) => typeof stage["duration_ms"] === "number")).toBe(true)
  })
})

const echoAnswerer: AnswerProvider = {
  async generateAnswer(_question, contexts) {
    return { kind: "generated", answer: contexts.map((context) => `${context.text} [${context.label ?? ""}]`).join("\n") }
  },
}

describe("a key narrowed by metadata scope: explain does not count candidates outside the scope", () => {
  const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" }
  const SECRET = "quokkafishmerger"
  let fixture: ApiKeyFixture
  let app: ApiKeyFixture["app"]
  let admin: SeededApiKey
  let bob: string

  const post = (path: string, body: unknown, token: string): Promise<Response> =>
    Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) }))

  beforeAll(async () => {
    fixture = await createApiKeyFixture({
      engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
      parsers: textParsers(), classifier: scriptedClassifier(), answerer: echoAnswerer,
    })
    await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
    admin = await fixture.seedKey({ principalId: "principal-alice" })
    app = fixture.appWithEnv(ENV)
    bob = (await ok<{ token: string }>(await post("/v2/api-keys", {
      actor_id: "principal-alice", name: "bob", metadata_scope: { customer: ["bob"] },
      grant_capabilities: ["knowledge:read", "knowledge:answer"],
    }, admin.token))).token
    for (let index = 0; index < 3; index += 1) {
      await ok(await post(`/v2/spaces/${TREE_SPACE}/ingest`, {
        kind: "text", text: `Board minutes ${String(index)}: the ${SECRET} acquisition closes in March.`, metadata: { customer: "alice" },
      }, admin.token))
    }
    await ok(await post(`/v2/spaces/${TREE_SPACE}/ingest`, { kind: "text", text: "Bob's own onboarding note.", metadata: { customer: "bob" } }, admin.token))
    await processUntilIdle(fixture.engine)
  }, 120_000)

  afterAll(async () => { await fixture.close() })

  test("search and context", async () => {
    const hit = await ok<Json>(await post("/v2/retrieval/search", { query: SECRET, explain: true }, bob))
    expect(hit["data"]).toEqual([])
    expect((hit["explain"] as Json)["candidates"]).toEqual([])
    expect((hit["explain"] as Json)["fused_count"]).toBe(0)
    const pack = await ok<Json>(await post("/v2/retrieval/context", { task: SECRET, explain: true, tier: "fast" }, bob))
    expect(lexicalCount(pack["explain"])).toBe(0)
    expect(JSON.stringify(pack["items"])).not.toContain(SECRET)
  })
})
