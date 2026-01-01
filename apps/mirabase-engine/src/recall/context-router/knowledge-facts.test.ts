import { describe, expect, test } from "vitest"

import type { ChunkHit } from "../chunk-hit.js"
import { compactItemBlock } from "./compact-render.js"
import { contextKnowledgeEnabled, factCoversPassage, knowledgeHits } from "./knowledge-facts.js"

const API = { MIRABASE_DEVELOPER_API: "on", MIRABASE_KNOWLEDGE_MAP: "on" }

describe("switch", () => {
  test("on only with the developer API and the knowledge map; unset is on; a bad value throws", () => {
    expect(contextKnowledgeEnabled({ ...API, MIRABASE_CONTEXT_KNOWLEDGE: "on" })).toBe(true)
    expect(contextKnowledgeEnabled({ ...API })).toBe(true)
    expect(contextKnowledgeEnabled({ MIRABASE_DEVELOPER_API: "on" })).toBe(false)
    expect(contextKnowledgeEnabled({ ...API, MIRABASE_CONTEXT_KNOWLEDGE: "off" })).toBe(false)
    expect(contextKnowledgeEnabled({ MIRABASE_DEVELOPER_API: "on", MIRABASE_CONTEXT_KNOWLEDGE: "on" })).toBe(false)
    expect(() => contextKnowledgeEnabled({ ...API, MIRABASE_CONTEXT_KNOWLEDGE: "yes" })).toThrow(/MIRABASE_CONTEXT_KNOWLEDGE/u)
  })
})

describe("factCoversPassage", () => {
  const base = { label: "/design/cache.md\ncache.md", projected: false }
  test("covered: every task term of the passage body is in the quote or the label", () => {
    expect(factCoversPassage({ ...base, task: "What is the cart cache TTL?", passage: "# Cache\nThe cart cache TTL is 300 seconds. Eviction is LRU.", quoted: "The cart cache TTL is 300 seconds." })).toBe(true)
  })
  test("not covered: the passage states a task term the fact does not", () => {
    expect(factCoversPassage({ ...base, task: "cart cache TTL and eviction", passage: "The cart cache TTL is 300 seconds. Eviction is LRU.", quoted: "The cart cache TTL is 300 seconds." })).toBe(false)
  })
  test("a fact sharing no term with the task counts only when the task found the fact itself", () => {
    const input = { ...base, task: "缓存过期时间", passage: "The cart cache TTL is 300 seconds.", quoted: "The cart cache TTL is 300 seconds." }
    expect(factCoversPassage(input)).toBe(false)
    expect(factCoversPassage({ ...input, projected: true })).toBe(true)
  })
  test("the statement's wording does not count: only the quote stands in for the passage", () => {
    // Real-model case: the chosen fact quotes the flag sentence, its statement says "fallback provider".
    expect(factCoversPassage({
      ...base, task: "What is the fallback provider?",
      passage: "The fallback provider is Adyen.\nSwitch traffic with the payments-failover flag and watch the error rate for five minutes.",
      quoted: "Switch traffic with the payments-failover flag and watch the error rate for five minutes.",
    })).toBe(false)
  })
  test("two sentences tie for the task: a quote holding only one of them does not cover the passage", () => {
    const passage = "升级联系人是周敏。\n备用集群是 atlas-dr-2。\n备用集群也无法恢复时，通过平台值班电话联系她。"
    expect(factCoversPassage({ ...base, task: "备用集群是哪个？", passage, quoted: "备用集群也无法恢复时，通过平台值班电话联系她。" })).toBe(false)
    expect(factCoversPassage({ ...base, task: "备用集群是哪个？", passage, quoted: "备用集群是 atlas-dr-2。" })).toBe(false)
    expect(factCoversPassage({ ...base, task: "备用集群是哪个？", passage: "升级联系人是周敏。\n备用集群是 atlas-dr-2。", quoted: "备用集群是 atlas-dr-2。" })).toBe(true)
  })
  test("a sentence outside the quote that states a task term the quote lacks keeps the passage, even when the path names the term", () => {
    // The docs quickstart: /notes/launch.md, two lines, a fact distilled from the second.
    const quickstart = { task: "When is the launch, and who owns the checklist?", label: "/notes/launch.md\nlaunch.md", projected: false,
      passage: "The launch is on March 14.\nTina owns the checklist.\n", quoted: "Tina owns the checklist." }
    expect(factCoversPassage(quickstart)).toBe(false)
    expect(factCoversPassage({ ...quickstart, projected: true })).toBe(false)
    // A line that only restates the file's name says nothing the label does not.
    expect(factCoversPassage({ ...quickstart, passage: "Launch\nTina owns the checklist.\n" })).toBe(true)
  })

  test("terms in headings and in the path are context, not content", () => {
    expect(factCoversPassage({ ...base, task: "orion launch date", label: "/orion/plan.md\nplan.md", passage: "# Orion launch\nThe launch date is 2026-12-01.", quoted: "The launch date is 2026-12-01." })).toBe(true)
  })
})

function hit(content: string, overrides: Partial<ChunkHit> = {}): ChunkHit {
  return {
    chunk_id: "chk_1", entry_id: "ent_1", version_id: "ver_1", seq: 0, text: content, title: "cache.md", source_type: "file",
    source_id: null, space_id: "spc_1", tier: "knowledge", content_role: null, user_relation: null, relation_reason: null, score: 0.9,
    context: { content, currentVersionId: "ver_1" } as NonNullable<ChunkHit["context"]>,
    locator: { page: null, startMs: null, endMs: null, charStart: 0, charEnd: Buffer.byteLength(content), modality: null, dom: null } as NonNullable<ChunkHit["locator"]>,
    ...overrides,
  }
}

describe("knowledgeHits", () => {
  const content = "## Cache\nThe cart cache TTL is 300 seconds. Eviction is LRU.\n"
  const memory = { id: "distill:ent_1:ttl", kind: "decision", text: "Cart cache TTL is 300 s" }
  const facts = new Map([[memory.id, { quotes: ["The cart cache TTL is 300 seconds"], files: 2, independent: 1 }]])
  const run = (task: string, hits: readonly ChunkHit[], eligible = true) => knowledgeHits({
    task, hits, factMemories: new Map([["chk_1", memory]]), facts, eligible: () => eligible, label: () => "",
  })

  test("narrows the hit to the quote's byte range and marks it", () => {
    const result = run("cart cache TTL", [hit(content)])
    const narrowed = result.hits[0]
    expect(narrowed?.text).toBe("The cart cache TTL is 300 seconds")
    const start = Buffer.byteLength("## Cache\n")
    expect(narrowed?.locator).toMatchObject({ charStart: start, charEnd: start + Buffer.byteLength("The cart cache TTL is 300 seconds") })
    expect(result.marks.get("chk_1")).toEqual({ factId: memory.id, files: 2, independent: 1 })
  })

  test("leaves the hit when the quote is not in the chunk's range, the fact is unknown, or the hit is not eligible", () => {
    const outside = hit(content, { locator: { page: null, startMs: null, endMs: null, charStart: 0, charEnd: 8, modality: null, dom: null } as NonNullable<ChunkHit["locator"]> })
    for (const result of [run("cart cache TTL", [outside]), run("cart cache TTL", [hit(content)], false)]) {
      expect(result.marks.size).toBe(0)
      expect(result.hits[0]?.text).toBe(content)
    }
    const unknown = knowledgeHits({ task: "cart cache TTL", hits: [hit(content)], factMemories: new Map([["chk_1", memory]]), facts: new Map(), eligible: () => true, label: () => "" })
    expect(unknown.marks.size).toBe(0)
    expect(unknown.hits[0]?.text).toBe(content)
  })
})

describe("knowledgeHits with a fact that rests on several quotes", () => {
  // acceptance test: “马天豹的儿子叫什么名字？”. The fact's first quote names the father, its second the son
  // (as 孽子, so no task term points at that sentence).
  const story = "大成忙又请问。姓沈的异人答道：“你那对头，便是号称中条三雄中的头一个，虎爪山王马天豹。此人久已不出走动。他那孽子马雄，几次想要重理旧业。”大成听了大惊。后来的事另是一段。"
  const memory = { id: "distill:ent_1:ma", kind: "profile", text: "虎爪山王马天豹的孽子马雄想重理旧业。" }
  const run = (quotes: readonly string[], overrides: Partial<ChunkHit> = {}) => knowledgeHits({
    task: "马天豹的儿子叫什么名字？", hits: [hit(story, overrides)], factMemories: new Map([["chk_1", memory]]),
    facts: new Map([[memory.id, { quotes, files: 1, independent: 1 }]]), eligible: () => true, label: () => "",
  })

  test("the item spans from the first quote to the last, so it shows everything the statement rests on", () => {
    const result = run(["虎爪山王马天豹", "他那孽子马雄，几次想要重理旧业"])
    expect(result.marks.size).toBe(1)
    expect(result.hits[0]?.text).toBe("虎爪山王马天豹。此人久已不出走动。他那孽子马雄，几次想要重理旧业")
    const start = Buffer.byteLength(story.slice(0, story.indexOf("虎爪山王马天豹")))
    expect(result.hits[0]?.locator).toMatchObject({ charStart: start, charEnd: start + Buffer.byteLength(result.hits[0]?.text ?? "") })
    // The order of the quotes does not matter.
    expect(run(["他那孽子马雄，几次想要重理旧业", "虎爪山王马天豹"]).hits[0]?.text).toBe(result.hits[0]?.text)
  })

  test("a quote outside the chunk is not shown: the item is the quotes that lie in the chunk", () => {
    const cut = Buffer.byteLength(story.slice(0, story.indexOf("他那孽子")))
    const result = run(["虎爪山王马天豹", "他那孽子马雄，几次想要重理旧业"], {
      locator: { page: null, startMs: null, endMs: null, charStart: 0, charEnd: cut, modality: null, dom: null } as NonNullable<ChunkHit["locator"]>,
    })
    expect(result.marks.size).toBe(1)
    expect(result.hits[0]?.text).toBe("虎爪山王马天豹")
  })

  test("a single quote is narrowed as before", () => {
    const result = run(["虎爪山王马天豹"])
    expect(result.hits[0]?.text).toBe("虎爪山王马天豹")
  })
})

describe("compact rendering", () => {
  const item = { entry_id: "ent_1", title: "cache.md", text: "The cart cache TTL is 300 seconds.", citation_id: "c1", source: "knowledge", path: "/design/cache.md", detail: "full" }
  test("a knowledge item writes its statement as Fact, with source counts when stated in several files", () => {
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "Cart cache TTL is 300 s", sources: { files: 3, independent: 2 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.\nFact: Cart cache TTL is 300 s · in 3 files, 2 independent")
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "Cart cache TTL is 300 s", sources: { files: 1, independent: 1 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.\nFact: Cart cache TTL is 300 s")
  })
  test("a statement that only repeats its quote is not written again unless it adds counts", () => {
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "The cart cache TTL is 300 seconds", sources: { files: 1, independent: 1 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.")
    expect(compactItemBlock({ ...item, selected_by: "knowledge", memory: { text: "the cart cache TTL is 300 seconds", sources: { files: 2, independent: 1 } } }))
      .toBe("[c1] /design/cache.md\nThe cart cache TTL is 300 seconds.\nFact: as quoted · in 2 files, 1 independent")
  })
  test("other items keep the Memory line", () => {
    expect(compactItemBlock({ ...item, selected_by: "task", memory: { text: "Cart cache TTL is 300 s" } })).toContain("\nMemory: Cart cache TTL is 300 s")
  })
})
