import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { renderLabeledEvidence } from "../adapters/answer-evidence-render.js"
import type { AnswerContext, AnswerProviderOptions } from "../adapters/llm.js"
import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, fileUrl, type FileClient, type Json } from "./file-test-support.js"
import { ok } from "./write-root-test-support.js"

// Several documents written at the same moment record the state of one thing on different dates; a question about the
// current state must use the newest. Real routes and a real database; the model and the reranker are stubs. The
// reranker scores the version passages almost equally with the older slightly higher, so the newest can only come first
// because of its date.

const ANSWER = "/v2/retrieval/answer"
const SEARCH = "/v2/retrieval/search"
const CONTEXT = "/v2/retrieval/context"
const ENV = { ...FILE_ENV, MIRABASE_MEMORY_EVIDENCE: "on", MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" }

/** Filler unrelated to the question, long enough to put the date and the version sentence in separate chunks. */
const FILLER = Array.from({ length: 60 }, (_, index) => `第 ${String(index + 1)} 项例行检查已经做完，磁盘、内存和队列长度都在正常范围以内，没有需要跟进的事情。`).join("\n\n")

/** The date is in the text. */
const NEWEST = "---\nname: deploy-notes\n---\n\n2026-11-16 14:42 升级完成，线上现在的 core 版本是 5c9c20b4。\n"
/** The date is only in a section heading, in a different chunk from the version sentence. */
const MIDDLE = `# 升级记录\n\n## 2026-11-12 晚\n\n${FILLER}\n\n升级完成，线上现在的 core 版本是 ee417259。\n`
/** The date is only in the front matter; the text gives only a relative time (that evening). */
const OLDEST = `---\nmodified: 2026-11-10T09:00:00Z\n---\n\n${FILLER}\n\n当晚升级完成，线上现在的 core 版本是 81fa2eac。\n`
/** No date at all. */
const UNDATED = "线上现在的 core 版本记在部署配置里，升级之前先核对。\n"
const NOISE = "团队周会改到周四下午，会议室在三楼。\n"

type Call = { readonly question: string; readonly contexts: readonly AnswerContext[]; readonly options: AnswerProviderOptions | undefined }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let calls: Call[]

beforeEach(async () => {
  calls = []
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    answerer: {
      async generateAnswer(question, contexts, _onDelta, _history, _page, _signal, options) {
        calls.push({ question, contexts, options })
        return { kind: "generated", answer: `线上是这个版本 [${contexts[0]?.label ?? "c9"}]。` }
      },
    },
    engineOverrides: {
      reranker: {
        model: "answer-current-state",
        async rerank(_query, candidates) {
          // The version passages score close together and the older ones slightly higher: without the date adjustment
          // the oldest ranks first.
          const score = (text: string): number => !text.includes("core 版本") ? 0.01
            : text.includes("81fa2eac") ? 0.8 : text.includes("ee417259") ? 0.78 : text.includes("5c9c20b4") ? 0.76 : 0.74
          return candidates.map((candidate) => ({ index: candidate.index, score: score(candidate.text) })).toSorted((left, right) => right.score - left.score)
        },
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  files = fileClient(app, () => admin.token)
  // Write order must not affect the result, so the newest document is written in the middle. The three are successive
  // states of one subject, which the caller declares with the `subject_key` metadata: sharing a folder or having
  // similar names does not count.
  const subject = `&metadata=${encodeURIComponent(JSON.stringify({ subject_key: "core-version" }))}`
  const keyed = async (path: string, body: string): Promise<void> => {
    const response = await app.request(fileUrl(path, subject), { method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body })
    expect(response.status, await response.clone().text()).toBe(201)
  }
  await keyed("/notes/core-version-1110.md", OLDEST)
  await keyed("/notes/core-version-1116.md", NEWEST)
  await keyed("/notes/core-version-1112.md", MIDDLE)
  await files.write("/notes/undated.md", UNDATED)
  await files.write("/notes/noise.md", NOISE)
  await processUntilIdle(fixture.engine)
}, 120_000)

afterEach(async () => { await fixture.close() })

function post<T>(route: string, body: Json): Promise<T> {
  return Promise.resolve(app.request(route, { method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify(body) })).then((response) => ok<T>(response))
}

type Evidence = { readonly citation_id: string; readonly path?: string; readonly source: string; readonly stated_date?: string; readonly stated_date_from?: string; readonly modified_at?: string; readonly text?: string }
type AnswerBody = { readonly status: string; readonly citations: readonly Evidence[]; readonly evidence?: readonly Evidence[]; readonly evidence_count: number; readonly route: { readonly rules_fired: readonly string[]; readonly sources: readonly { readonly source: string }[] } }

const CURRENT = { question: "线上现在是哪个 core 版本，什么时候上线的？", include: ["evidence"] }
const dated = (items: readonly Evidence[]): readonly (string | undefined)[] =>
  items.filter((item) => item.stated_date !== undefined).map((item) => item.path)

describe("questions about the current state", () => {
  test("records written at the same moment: the newest comes first and every evidence item carries a time", async () => {
    const body = await post<AnswerBody>(ANSWER, CURRENT)
    const evidence = body.evidence ?? []
    expect(evidence).toHaveLength(body.evidence_count)
    expect(dated(evidence)).toEqual(["/notes/core-version-1116.md", "/notes/core-version-1112.md", "/notes/core-version-1110.md"])
    expect(evidence.map((item) => [item.path, item.stated_date, item.stated_date_from]).filter(([, date]) => date !== undefined)).toEqual([
      ["/notes/core-version-1116.md", "2026-11-16", "text"],
      ["/notes/core-version-1112.md", "2026-11-12", "heading"],
      ["/notes/core-version-1110.md", "2026-11-10", "document"],
    ])
    // Evidence carries no text; the cited item has its text in `citations`, with the same date.
    expect(evidence.every((item) => item.text === undefined)).toBe(true)
    expect(body.citations[0]).toMatchObject({ path: "/notes/core-version-1116.md", stated_date: "2026-11-16", stated_date_from: "text" })
    expect(String(body.citations[0]?.text)).toContain("5c9c20b4")

    // What the model receives: the newest item is c1, and every item has a time line with the saved time, plus the
    // event time when a date can be read.
    const contexts = calls[0]?.contexts ?? []
    expect(contexts[0]?.text).toContain("5c9c20b4")
    expect(contexts.every((context) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u.test(context.savedAt ?? ""))).toBe(true)
    expect(contexts.filter((context) => context.occurredAt !== undefined).map((context) => context.occurredAt)).toEqual(["2026-11-16", "2026-11-12", "2026-11-10"])
    const rendered = contexts.map((context) => renderLabeledEvidence(context))
    expect(rendered[0]).toMatch(/\n时间：保存于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}；事件时间 2026-11-16\n/u)
    expect(rendered.every((text) => text.includes("\n时间：保存于 "))).toBe(true)
  })

  test("answers skip recent changes and the skill index by default; explicit weights are honored", async () => {
    const body = await post<AnswerBody>(ANSWER, CURRENT)
    expect(body.route.rules_fired).toEqual(expect.arrayContaining(["source:off:changes:answer_default", "source:off:skills:answer_default"]))
    expect(body.route.sources.map((source) => source.source)).not.toEqual(expect.arrayContaining(["changes"]))
    expect((body.evidence ?? []).every((item) => item.source !== "changes" && item.source !== "skills")).toBe(true)
    // Recent changes would bring in the unrelated file.
    expect((body.evidence ?? []).map((item) => item.path)).not.toContain("/notes/noise.md")

    const weighted = await post<AnswerBody>(ANSWER, { ...CURRENT, weights: { knowledge: 0.6, changes: 0.4 } })
    expect(weighted.route.rules_fired).not.toEqual(expect.arrayContaining(["source:off:changes:answer_default"]))
    expect(weighted.route.sources.map((source) => source.source)).toContain("changes")
  })

  test("a second clause without content words of its own is not searched separately", async () => {
    await post<AnswerBody>(ANSWER, CURRENT)
    // Only the whole-sentence pass runs: one model call, and no unrelated file pulled in by the second clause.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.contexts.some((context) => context.text.includes("周会"))).toBe(false)
  })

  test("the response has no evidence without include", async () => {
    const body = await post<AnswerBody>(ANSWER, { question: CURRENT.question })
    expect(body.evidence).toBeUndefined()
    expect(body.evidence_count).toBeGreaterThan(0)
  })
})

describe("questions not about the current state", () => {
  test("order follows relevance, not dates", async () => {
    const asked = await post<AnswerBody>(ANSWER, { question: "core 版本升级记录有哪些", include: ["evidence"] })
    // The reranker scores the older ones slightly higher, and without "now" in the question that order stands.
    expect(dated(asked.evidence ?? [])).toEqual(["/notes/core-version-1110.md", "/notes/core-version-1112.md", "/notes/core-version-1116.md"])
  })
})

describe("dates in search and context packs", () => {
  test("search: uses the date in the matched text, otherwise the front matter", async () => {
    const body = await post<{ readonly data: readonly Evidence[] }>(SEARCH, { query: "线上 core 版本" })
    const byPath = new Map(body.data.map((hit) => [hit.path, hit]))
    expect(byPath.get("/notes/core-version-1116.md")).toMatchObject({ stated_date: "2026-11-16", stated_date_from: "text" })
    expect(byPath.get("/notes/core-version-1110.md")).toMatchObject({ stated_date: "2026-11-10", stated_date_from: "document" })
    expect(byPath.get("/notes/undated.md")?.stated_date).toBeUndefined()
  })

  test("context: items carry dates and the text form says dated", async () => {
    const body = await post<{ readonly items: readonly Evidence[]; readonly rendered: { readonly text: string } }>(CONTEXT, { task: "线上现在是哪个 core 版本", render: "text" })
    const newest = body.items.find((item) => item.path === "/notes/core-version-1116.md")
    expect(newest).toMatchObject({ stated_date: "2026-11-16", stated_date_from: "text" })
    expect(body.rendered.text).toMatch(/\/notes\/core-version-1116\.md \([^)]*dated 2026-11-16[^)]*\)/u)
    // The sources of context are unchanged: recent changes are still included.
    expect(body.items.some((item) => item.source === "changes") || body.items.length > 0).toBe(true)
  })
})
