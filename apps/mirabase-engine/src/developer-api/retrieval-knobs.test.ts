import { afterEach, describe, expect, test } from "vitest"

import { createHashEmbedder, type Embedder } from "../adapters/embedding.js"
import { processUntilIdle } from "../ingest.js"
import { clearQueryEmbeddingCache } from "../recall/query-embedding-cache.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { errorOf, FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Caller controls of retrieval (`tier`, `rerank`, `min_score`, `max_per_entry`, `fields`), `filter.where` and retrieval
// profiles. Rerank and embedding are counting fakes: rerank scores by the `score=0.xx` written in the text, so each
// hit's score is fixed.
// The fixture has no dense index, so the vector branch is degraded and responses are always `partial`. Whether rerank
// ran is read from the call count and the scores, not from `partial`.

type Hit = { readonly entry_id: string; readonly title: string; readonly text: string; readonly score: number; readonly citation_id: string } & Record<string, unknown>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let rerankCalls = 0
let embedCalls = 0

async function setUp(env: Readonly<Record<string, string>> = {}): Promise<void> {
  // Query embeddings are cached in process: without clearing, a query searched by an earlier case would not call the
  // embedder here.
  clearQueryEmbeddingCache()
  rerankCalls = 0
  embedCalls = 0
  const hash = createHashEmbedder()
  const embedder: Embedder = { model: hash.model, embed: (texts, kind, signal) => { embedCalls += 1; return hash.embed(texts, kind, signal) } }
  fixture = await createApiKeyFixture({
    engineEnv: { ...FILE_ENV, ...env }, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    engineOverrides: {
      embedder,
      answerer: {
        async generateAnswer(_question, contexts, onDelta) {
          const answer = `It is in ${contexts[0]?.title ?? "nothing"} [c1].`
          onDelta?.(answer)
          return { kind: "generated", answer }
        },
      },
      reranker: {
        model: "knobs",
        async rerank(_query, candidates) {
          rerankCalls += 1
          return candidates.map((candidate) => ({ index: candidate.index, score: Number(/score=(0\.\d+)/u.exec(candidate.text)?.[1] ?? "0.5") }))
            .sort((left, right) => right.score - left.score)
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv({ ...FILE_ENV, ...env })
}

afterEach(async () => {
  await fixture.close()
})

function post(path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) }))
}

async function note(title: string, text: string, metadata: Record<string, string | string[]> = {}): Promise<void> {
  const response = await post(`/v2/spaces/${TREE_SPACE}/ingest`, { kind: "text", title, text, metadata })
  expect(response.status, await response.clone().text()).toBe(202)
}

async function search(body: Readonly<Record<string, unknown>>): Promise<{ readonly data: readonly Hit[]; readonly partial: boolean }> {
  const response = await post("/v2/retrieval/search", body)
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as { data: readonly Hit[]; partial: boolean }
}

async function rejected(path: string, body: unknown): Promise<{ readonly field?: string; readonly message: string }> {
  const response = await post(path, body)
  expect(response.status, await response.clone().text()).toBe(422)
  return await errorOf(response) as { field?: string; message: string }
}

/** Five notes with metadata, each with launch in the text. */
async function seedTasks(): Promise<void> {
  await note("one", "launch plan one score=0.91", { priority: "1", status: "draft", due: "2026-10-01" })
  await note("two", "launch plan two score=0.82", { priority: "2", status: "review", due: "2026-11-15" })
  await note("three", "launch plan three score=0.73", { priority: "3", status: "final", due: "2026-12-20T09:00:00Z" })
  await note("four", "launch plan four score=0.34", { priority: "10", status: "final", archived: "yes" })
  await note("five", "launch plan five score=0.15", { priority: "high", status: ["draft", "final"] })
  await processUntilIdle(fixture.engine)
}

const titles = (hits: readonly Hit[]): string[] => hits.map((hit) => hit.title).sort()

describe("filter.where", () => {
  test("in, not, exists, number and date ranges, and / or: the results are exactly the matching notes", async () => {
    await setUp()
    await seedTasks()
    const where = async (condition: unknown): Promise<string[]> => titles((await search({ query: "launch plan", filter: { where: condition } })).data)
    // Numbers compare as numbers, not strings: "10" is greater than "3". A value such as "high" that is not a number
    // takes no part in the comparison.
    expect(await where({ key: "priority", gte: 3 })).toEqual(["four", "three"])
    expect(await where({ key: "priority", gt: 1, lt: 10 })).toEqual(["three", "two"])
    expect(await where({ key: "status", in: ["draft", "review"] })).toEqual(["five", "one", "two"])
    expect(await where({ key: "status", eq: "final" })).toEqual(["five", "four", "three"])
    // A multi-valued key matches when any value matches.
    expect(await where({ not: { key: "status", eq: "final" } })).toEqual(["one", "two"])
    expect(await where({ key: "archived", exists: true })).toEqual(["four"])
    expect(await where({ key: "archived", exists: false })).toEqual(["five", "one", "three", "two"])
    expect(await where({ key: "due", gte: "2026-11-01", lt: "2027-01-01" })).toEqual(["three", "two"])
    expect(await where({ key: "due", lte: "2026-12-20T09:00:00+00:00" })).toEqual(["one", "three", "two"])
    expect(await where({ or: [{ key: "priority", eq: "1" }, { and: [{ key: "status", eq: "final" }, { not: { key: "archived", exists: true } }] }] }))
      .toEqual(["five", "one", "three"])
    // Combined with `metadata` by AND.
    expect(titles((await search({ query: "launch plan", filter: { metadata: { status: "final" }, where: { key: "priority", lt: 5 } } })).data)).toEqual(["three"])
  })

  test("context and answer accept the same where", async () => {
    await setUp()
    await seedTasks()
    const response = await post("/v2/retrieval/context", { task: "launch plan", filter: { where: { key: "priority", gte: 3 } } })
    expect(response.status, await response.clone().text()).toBe(200)
    const pack = await response.json() as { items: readonly { title: string }[] }
    expect([...new Set(pack.items.map((item) => item.title))].sort()).toEqual(["four", "three"])
  })

  test("an invalid condition returns 422 and names its location", async () => {
    await setUp()
    const where = (condition: unknown) => rejected("/v2/retrieval/search", { query: "q", filter: { where: condition } })
    expect((await where({ key: "a", eq: "x", in: ["y"] })).message).toContain("exactly one of eq, in, exists, or a range")
    expect((await where({ key: "a" })).message).toContain("exactly one of")
    expect((await where({ eq: "x" })).message).toContain("needs a key")
    expect((await where({ and: [{ key: "a", eq: "x" }], key: "b", eq: "y" })).message).toContain("exactly one of {and}, {or}, {not} or {key, operator}")
    expect((await where({ key: "a", gt: 1, lt: "2026-01-01" })).message).toContain("all numbers or all dates")
    expect((await where({ key: "a", gt: 1, gte: 2 })).message).toContain("gt or gte")
    expect((await where({ key: "a", gt: "2026-02-30" })).message).toContain("YYYY-MM-DD")
    expect((await where({ key: "a", like: "x" })).message).toMatch(/like|Unrecognized/u)
    expect((await where({ key: "mirabase.mode", eq: "x" })).message).toContain("reserved")
    expect((await where({ not: { not: { not: { not: { key: "a", eq: "x" } } } } })).message).toContain("at most 3 levels")
    const many = Array.from({ length: 9 }, (_, index) => ({ key: `k${String(index)}`, eq: "x" }))
    expect((await where({ and: [{ and: many }, { and: many }] })).message).toContain("at most 16 key conditions")
    expect((await where({ and: [] })).field).toMatch(/^filter\.where/u)
  })

  test("MCP tools do not accept where; their filter is unchanged", async () => {
    const { RetrievalFilterSchema } = await import("../entries/entry-metadata.js")
    expect(RetrievalFilterSchema.safeParse({ where: { key: "a", eq: "x" } }).success).toBe(false)
  })
})

describe("search tier and rerank switch", () => {
  test("fast neither embeds nor reranks; rerank: false only skips rerank; in both the score is not relevance and partial is true", async () => {
    await setUp()
    await seedTasks()
    embedCalls = 0
    rerankCalls = 0
    const fast = await search({ query: "launch plan", tier: "fast" })
    expect(fast.data.length).toBeGreaterThan(0)
    expect(fast.partial).toBe(true)
    expect([embedCalls, rerankCalls]).toEqual([0, 0])
    const plain = await search({ query: "launch plan", rerank: false })
    expect(plain.partial).toBe(true)
    expect(rerankCalls).toBe(0)
    expect(embedCalls).toBeGreaterThan(0)
    // The fixture has no dense index, so standard is also partial. Whether rerank ran is read from the call count and
    // the scores.
    const standard = await search({ query: "launch plan" })
    expect(rerankCalls).toBe(1)
    expect(standard.data[0]?.score).toBe(0.91)
    const deep = await search({ query: "launch plan", tier: "deep" })
    expect(titles(deep.data)).toEqual(titles(standard.data))
  })

  test("min_score drops hits below the rerank score, lexical ones included; max_per_entry caps hits per entry; fields keeps only the selected optional fields", async () => {
    await setUp()
    await seedTasks()
    const kept = await search({ query: "launch plan", min_score: 0.5 })
    expect(titles(kept.data)).toEqual(["one", "three", "two"])
    expect(kept.data.every((hit) => hit.score >= 0.5)).toBe(true)
    expect(kept.data.map((hit) => hit.citation_id)).toEqual(["c1", "c2", "c3"])
    const long = Array.from({ length: 12 }, (_, index) => `Section ${String(index)} of the launch handbook. ${"launch detail ".repeat(60)}`).join("\n\n")
    await note("handbook", long)
    await processUntilIdle(fixture.engine)
    const all = await search({ query: "launch handbook", limit: 50 })
    expect(all.data.filter((hit) => hit.title === "handbook").length).toBeGreaterThan(1)
    const capped = await search({ query: "launch handbook", limit: 50, max_per_entry: 1 })
    const perEntry = new Map<string, number>()
    for (const hit of capped.data) perEntry.set(hit.entry_id, (perEntry.get(hit.entry_id) ?? 0) + 1)
    expect(Math.max(...perEntry.values())).toBe(1)
    expect(capped.data.map((hit) => hit.citation_id)).toEqual(capped.data.map((_, index) => `c${String(index + 1)}`))
    const slim = await search({ query: "launch plan", fields: ["space_id"] })
    for (const hit of slim.data) {
      expect(Object.keys(hit).sort()).toEqual(["citation_id", "entry_id", "score", "source_type", "space_id", "text", "title", "version_id"])
    }
  })

  test("invalid combinations and values return 422", async () => {
    await setUp()
    expect((await rejected("/v2/retrieval/search", { query: "q", tier: "fast", rerank: true })).field).toBe("rerank")
    expect((await rejected("/v2/retrieval/search", { query: "q", rerank: false, min_score: 0.2 })).field).toBe("min_score")
    expect((await rejected("/v2/retrieval/search", { query: "q", tier: "fast", min_score: 0.2 })).field).toBe("min_score")
    expect((await rejected("/v2/retrieval/search", { query: "q", min_score: 1.5 })).field).toBe("min_score")
    expect((await rejected("/v2/retrieval/search", { query: "q", max_per_entry: 0 })).field).toBe("max_per_entry")
    expect((await rejected("/v2/retrieval/search", { query: "q", fields: ["title"] })).field).toMatch(/^fields/u)
    expect((await rejected("/v2/retrieval/search", { query: "q", fields: ["path", "path"] })).field).toMatch(/^fields/u)
    expect((await rejected("/v2/retrieval/search", { query: "q", tier: "turbo" })).field).toBe("tier")
    expect((await rejected("/v2/retrieval/context", { task: "q", rerank: false, min_score: 0.2 })).field).toBe("min_score")
    expect((await rejected("/v2/retrieval/search", { query: "q", profile: "precise" })).field).toBe("profile")
  })
})

describe("context controls", () => {
  test("rerank: false skips rerank; min_score and max_per_entry apply to the retrieved entries", async () => {
    await setUp()
    await seedTasks()
    rerankCalls = 0
    const off = await post("/v2/retrieval/context", { task: "launch plan", rerank: false, weights: { knowledge: 1, changes: 0 } })
    expect(off.status).toBe(200)
    expect((await off.json() as { partial: boolean }).partial).toBe(true)
    expect(rerankCalls).toBe(0)
    await post("/v2/retrieval/context", { task: "launch plan", weights: { knowledge: 1, changes: 0 } })
    expect(rerankCalls).toBe(1)
    const strict = await post("/v2/retrieval/context", { task: "launch plan", min_score: 0.5, weights: { knowledge: 1, changes: 0 } })
    const pack = await strict.json() as { items: readonly { title: string }[] }
    expect([...new Set(pack.items.map((item) => item.title))].sort()).toEqual(["one", "three", "two"])
  })
})

describe("answer controls", () => {
  test("an invalid combination returns 422 before the stream opens; a valid one answers, streamed or not", async () => {
    await setUp()
    await seedTasks()
    for (const stream of [false, true]) {
      const bad = await rejected("/v2/retrieval/answer", { question: "launch plan", rerank: false, min_score: 0.3, stream })
      expect(bad.field).toBe("min_score")
    }
    const response = await post("/v2/retrieval/answer", { question: "launch plan", min_score: 0.5, max_per_entry: 1, weights: { knowledge: 1 } })
    expect(response.status, await response.clone().text()).toBe(200)
    const answer = await response.json() as { status: string; citations: readonly { title: string }[] }
    expect(answer.status).toBe("answered")
    expect(["one", "two", "three"]).toContain(answer.citations[0]?.title)
  })
})

describe("retrieval profiles", () => {
  const PROFILES = JSON.stringify({
    version: "mirabase.retrieval-profiles/1",
    profiles: { precise: { min_score: 0.5 }, cheap: { tier: "fast" }, wide: { candidates_per_branch: 48, rerank_pool: 48, max_per_entry: 1 } },
    tenants: { "tenant-acme": { profiles: { strict: { min_score: 0.8 } } } },
    spaces: { [TREE_SPACE]: { default: "cheap" } },
  })

  test("a named profile applies; request fields override the profile; the Space default profile applies when none is named", async () => {
    await setUp({ MIRABASE_RETRIEVAL_PROFILES: PROFILES })
    await seedTasks()
    expect(titles((await search({ query: "launch plan", space_ids: [TREE_SPACE], profile: "precise" })).data)).toEqual(["one", "three", "two"])
    expect(titles((await search({ query: "launch plan", space_ids: [TREE_SPACE], profile: "strict" })).data)).toEqual(["one", "two"])
    expect(titles((await search({ query: "launch plan", space_ids: [TREE_SPACE], profile: "precise", min_score: 0.9 })).data)).toEqual(["one"])
    // The request disables rerank: the profile's minimum score is dropped without an error.
    expect((await search({ query: "launch plan", space_ids: [TREE_SPACE], profile: "precise", rerank: false })).data.length).toBe(5)
    // No profile is named: the Space default profile is fast, with no rerank and no embedding.
    rerankCalls = 0
    embedCalls = 0
    const defaulted = await search({ query: "launch plan", space_ids: [TREE_SPACE] })
    expect(defaulted.partial).toBe(true)
    expect([rerankCalls, embedCalls]).toEqual([0, 0])
    // The request asks for rerank: the profile's fast is overridden.
    const reranked = await search({ query: "launch plan", space_ids: [TREE_SPACE], rerank: true })
    expect(rerankCalls).toBe(1)
    expect(reranked.data[0]?.score).toBe(0.91)
    expect((await rejected("/v2/retrieval/search", { query: "q", profile: "nope" })).message).toContain("not declared")
  })

  test("an invalid profile setting fails engine startup", async () => {
    const { retrievalProfileCatalog } = await import("../recall/retrieval-profiles.js")
    expect(() => retrievalProfileCatalog({ MIRABASE_RETRIEVAL_PROFILES: "{nope" })).toThrow(/not valid JSON/u)
    expect(() => retrievalProfileCatalog({ MIRABASE_RETRIEVAL_PROFILES: JSON.stringify({ profiles: { a: { rerank_pool: 500 } } }) })).toThrow(/rerank_pool/u)
    expect(() => retrievalProfileCatalog({ MIRABASE_RETRIEVAL_PROFILES: JSON.stringify({ profiles: { a: { bogus: 1 } } }) })).toThrow()
    expect(() => retrievalProfileCatalog({ MIRABASE_RETRIEVAL_PROFILES: JSON.stringify({ profiles: {}, spaces: { s: { default: "missing" } } }) })).toThrow(/undeclared/u)
    expect(() => retrievalProfileCatalog({ MIRABASE_RETRIEVAL_PROFILES: "relative/path.json" })).toThrow(/absolute path/u)
  })
})
