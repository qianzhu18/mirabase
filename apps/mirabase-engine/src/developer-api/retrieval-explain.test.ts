import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, fileUrl, type FileClient, type Json } from "./file-test-support.js"
import { ok } from "./write-root-test-support.js"

// `explain: true` states how each hit was produced (branch, fusion and rerank ranks, lexical matches, why it passed the
// floor, which rules changed its rank) without changing the results. The reranker and the model are stubs.
// Three records describe three periods of the same subject (metadata `subject_key`). A question about now ranks the
// newest first, and the explanation must show that the date caused it.

const SEARCH = "/v2/retrieval/search"
const CONTEXT = "/v2/retrieval/context"
const ANSWER = "/v2/retrieval/answer"
const ENV = { ...FILE_ENV, MIRABASE_MEMORY_EVIDENCE: "on", MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" }

const NEWEST = "2026-11-16 升级完成，线上现在的 core 版本是 5c9c20b4。\n"
const MIDDLE = "2026-11-12 升级完成，线上现在的 core 版本是 ee417259。\n"
const OLDEST = "2026-11-10 升级完成，线上现在的 core 版本是 81fa2eac。\n"
const NOISE = "团队周会改到周四下午，会议室在三楼。\n"

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient

beforeEach(async () => {
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    answerer: {
      async generateAnswer(_question, contexts) {
        return { kind: "generated", answer: `线上是 5c9c20b4。[${contexts[0]?.label ?? "c9"}] 之前是 ee417259。[${contexts[1]?.label ?? "c9"}]` }
      },
    },
    engineOverrides: {
      reranker: {
        model: "retrieval-explain",
        async rerank(_query, candidates) {
          // The old record scores slightly higher: without the date adjustment it ranks first.
          const score = (text: string): number => !text.includes("core 版本") ? 0.01
            : text.includes("81fa2eac") ? 0.8 : text.includes("ee417259") ? 0.78 : 0.76
          return candidates.map((candidate) => ({ index: candidate.index, score: score(candidate.text) })).toSorted((left, right) => right.score - left.score)
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  files = fileClient(app, () => admin.token)
  const subject = `&metadata=${encodeURIComponent(JSON.stringify({ subject_key: "core-version" }))}`
  for (const [path, body] of [["/notes/v1110.md", OLDEST], ["/notes/v1116.md", NEWEST], ["/notes/v1112.md", MIDDLE]] as const) {
    const response = await app.request(fileUrl(path, subject), { method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body })
    expect(response.status, await response.clone().text()).toBe(201)
  }
  await files.write("/notes/noise.md", NOISE)
  await processUntilIdle(fixture.engine)
}, 120_000)

afterEach(async () => { await fixture.close() })

function post<T>(route: string, body: Json): Promise<T> {
  return Promise.resolve(app.request(route, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })).then((response) => ok<T>(response))
}

type Explain = {
  readonly found_by: readonly { readonly branch: string; readonly rank: number }[]
  readonly fused?: { readonly rank: number; readonly score: number }
  readonly rerank?: { readonly rank: number; readonly score: number }
  readonly matched_terms?: readonly string[]
  readonly lexical?: string
  readonly admitted_by?: string
  readonly boosts?: readonly string[]
  readonly reordered_by_date?: string
}
type Summary = { readonly terms: readonly string[]; readonly candidates: readonly { readonly branch: string; readonly count: number }[]; readonly fused_count: number; readonly rerank: { readonly applied: boolean; readonly pool: number } }
type Hit = { readonly path?: string; readonly text: string; readonly citation_id: string; readonly explain?: Explain }
type Search = { readonly data: readonly Hit[]; readonly trace_id: string; readonly explain?: Summary }
type Context = { readonly items: readonly Hit[]; readonly pack_id: string; readonly tokens_used: number; readonly explain?: Summary }

/**
 * With the explanation and per-request values removed, the rest must be identical. Token counts are removed too: two
 * identical requests can differ by a few tokens because each pack id is new and varies in length. Entries, order and
 * text are compared.
 */
const VOLATILE = new Set(["explain", "trace_id", "pack_id", "tokens_used", "unused_tokens", "used"])
function withoutExplain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, field: unknown) => (VOLATILE.has(key) ? undefined : field)))
}

describe("search", () => {
  test("results are unchanged with explain, and each hit states how it was produced", async () => {
    const plain = await post<Search>(SEARCH, { query: "线上 core 版本" })
    const explained = await post<Search>(SEARCH, { query: "线上 core 版本", explain: true })
    expect(withoutExplain(explained)).toEqual(withoutExplain(plain))
    expect(JSON.stringify(plain)).not.toContain("\"explain\"")

    const top = explained.data[0]?.explain
    expect(top?.found_by.map((found) => found.branch)).toContain("lexical")
    expect(top?.matched_terms).toEqual(expect.arrayContaining(["core"]))
    expect(top?.fused?.rank).toBeGreaterThan(0)
    expect(top?.rerank).toMatchObject({ rank: 1, score: 0.8 })
    expect(top?.admitted_by).toBe("score")
    expect(explained.explain).toMatchObject({ rerank: { applied: true } })
    expect(explained.explain?.terms).toEqual(expect.arrayContaining(["core"]))
    expect(explained.explain?.candidates.find((candidate) => candidate.branch === "lexical")?.count).toBeGreaterThan(0)
  })
})

describe("context", () => {
  test("question about now: an entry moved to the front states which date was compared, and the packing is unchanged", async () => {
    const task = "线上现在是哪个 core 版本"
    const plain = await post<Context>(CONTEXT, { task })
    const explained = await post<Context>(CONTEXT, { task, explain: true })
    expect(withoutExplain(explained)).toEqual(withoutExplain(plain))
    const newest = explained.items.find((item) => item.path === "/notes/v1116.md")
    expect(newest?.explain?.boosts).toContain("newest_first")
    expect(newest?.explain?.reordered_by_date).toBe("2026-11-16")
    expect(newest?.explain?.rerank?.score).toBe(0.76)
    expect(explained.items.every((item) => item.explain !== undefined)).toBe(true)
  })
})

describe("answer", () => {
  type Answer = {
    readonly citations: readonly (Hit & { readonly source: string })[]
    readonly evidence?: readonly { readonly citation_id: string; readonly explain?: Explain }[]
    readonly explain?: Summary & { readonly sentences: readonly { readonly text: string; readonly citation_ids: readonly string[] }[] }
  }
  test("each sentence maps to the entries it cites, and citations and evidence state how they were produced", async () => {
    const plain = await post<Answer>(ANSWER, { question: "线上现在是哪个 core 版本", include: ["evidence"] })
    const body = await post<Answer>(ANSWER, { question: "线上现在是哪个 core 版本", include: ["evidence"], explain: true })
    expect(withoutExplain(body)).toEqual(withoutExplain(plain))
    expect(body.explain?.sentences).toEqual([
      { text: "线上是 5c9c20b4。[c1]", citation_ids: ["c1"] },
      { text: "之前是 ee417259。[c2]", citation_ids: ["c2"] },
    ])
    expect(body.citations[0]?.path).toBe("/notes/v1116.md")
    expect(body.citations[0]?.explain?.reordered_by_date).toBe("2026-11-16")
    expect(body.evidence?.every((item) => item.explain !== undefined)).toBe(true)
  })
})
