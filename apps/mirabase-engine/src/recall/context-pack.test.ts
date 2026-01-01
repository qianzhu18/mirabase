import { expect, test } from "vitest"
import { packContext } from "./context-pack.js"
import { Tiktoken } from "js-tiktoken/lite"
import cl100k from "js-tiktoken/ranks/cl100k_base"
import { parseQueryIntent, type EvidenceLedger } from "./evidence-ledger.js"
import { ContextResponseSchema } from "../contracts/context-contract.js"

const hit = (text: string, entry = "ent_one") => ({
  chunk_id: `chk_${entry}`, entry_id: entry, version_id: "ver_one", seq: 0,
  text, title: "预算测试", source_type: "note", source_id: null, space_id: "col_one",
  tier: "knowledge" as const, content_role: null, user_relation: null, relation_reason: null, score: 1,
  locator: { charStart: 0, charEnd: Buffer.byteLength(text), page: null, startMs: null, endMs: null, modality: "text", dom: null, region: null },
  context: { content: text, meta: {}, currentVersionId: "ver_one", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null },
})

/**
 * `tokens_used` is itself part of the counted text, so it is iterated from 0 to a fixed point. This helper recounts the
 * whole text with an independent encoder each round. Packing uses a meter that recounts only the changed part
 * (`adapters/context-token-meter.ts`); the two must be equal, not merely within budget.
 */
function wholeCount(response: ReturnType<typeof packContext>, count: (value: unknown) => number): number {
  let tokens = 0
  for (let iteration = 0; iteration < 8; iteration++) {
    const next = count({ ...response, tokens_used: tokens })
    if (next <= tokens) return tokens
    tokens = next
  }
  return tokens
}

test("the count over the serialized REST and MCP schemas still covers the actual response", () => {
  const encoder = new Tiktoken(cl100k)
  for (const text of ["Hello world. ", "预算材料。", "😀 emoji. "]) {
    const result = packContext({ task: "资料", budget_tokens: 500, include: ["passages", "memory", "agent_profile"] }, [hit(text)])
    const wire = JSON.stringify(ContextResponseSchema.parse(result))
    expect(encoder.encode(wire, [], []).length).toBeLessThanOrEqual(result.tokens_used)
  }
})

test("scope_used includes the Spaces and folders of the related cards returned", () => {
  const seed = hit("预算说明。")
  const related = hit("附件说明。", "ent_related")
  const result = packContext({ task: "预算" }, [seed], false, undefined, { related: [{
    hit: { ...related, space_id: "col_related", context: { ...related.context, folderIds: ["fld_related"] } },
    why: "links_to", forEntryId: seed.entry_id, forVersionId: seed.version_id,
  }] })
  expect(result.related).toHaveLength(1)
  expect(result.scope_used).toEqual({ space_ids: ["col_one", "col_related"], folder_ids: ["fld_related"] })
})

test("relations and memories that do not fit return their reserve to passages, including passages already trimmed", () => {
  const seed = hit("Full sentences preserve the source and the task budget. ".repeat(200))
  const memory = hit("An indivisible memory " + "word ".repeat(1000) + ".", "mem_large")
  const input = { task: "预算", budget_tokens: 2000, scope: { entry_ids: [seed.entry_id] }, include: ["passages", "memory"] as ("passages" | "memory")[] }
  const hits = [seed, { ...memory, context: { ...memory.context, memoryKind: "preference" as const, memoryScope: "project" } }]
  const reserved = packContext(input, hits, false, undefined, { reserveRelated: true })
  const result = packContext(input, hits, false, undefined, { related: [{
    hit: hit("An indivisible summary " + "long ".repeat(1000) + ".", "ent_large"), why: "links_to",
    forEntryId: seed.entry_id, forVersionId: seed.version_id,
  }] })
  expect(result.related).toEqual([])
  expect(result.memory).toEqual([])
  expect(result.items[0]!.text.length).toBeGreaterThan(reserved.items[0]!.text.length)
  expect(result.tokens_used).toBeGreaterThan(1700)
  expect(result.tokens_used).toBeLessThanOrEqual(2000)
})

test("1000 random budgets over Chinese, English, emoji and special-token text: the response and each entry stay within budget", () => {
  const encoder = new Tiktoken(cl100k)
  const count = (value: unknown): number => encoder.encode(JSON.stringify(value), [], []).length
  let state = 1102
  const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const fragments = ["Hello world. ", "资料有可靠的出处。", "🧑🏽‍💻处理数据完成了！", "<|endoftext|> is literal text. ", "Value 12.34 is correct. ", "مرحبا بالعالم. "]
  for (let trial = 0; trial < 1000; trial++) {
    const budget = 500 + Math.floor(random() * 15501)
    const corpus = Array.from({ length: 1 + Math.floor(random() * 5) }, (_, index) => {
      const text = Array.from({ length: 1 + Math.floor(random() * 25) }, () => fragments[Math.floor(random() * fragments.length)]).join("")
      return hit(text, `ent_${index}`)
    })
    const memories = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, index) => {
      const source = hit(`Remember ${index}. ` + fragments[Math.floor(random() * fragments.length)]!.repeat(1 + Math.floor(random() * 30)), `mem_${index}`)
      return { ...source, context: { ...source.context, memoryKind: "preference" as const, memoryScope: "agent:grant_test",
        noteOf: { entry_id: "parent" }, sources: [{ entry_id: "evidence", version_id: "version" }] } }
    })
    const related = corpus.map((source, index) => ({ hit: hit(`Related ${index}. ` + "附件的简明说明。".repeat(20), `related_${index}`),
      forEntryId: source.entry_id, forVersionId: source.version_id, why: "links_to" as const }))
    const result = packContext({ task: "资料", budget_tokens: budget, include: ["passages", "memory"] }, [...corpus, ...memories], false, undefined, { related })
    expect(count(result), `trial ${trial}`).toBeLessThanOrEqual(result.tokens_used)
    expect(result.tokens_used, `exact trial ${trial}`).toBe(wholeCount(result, count))
    expect(count(ContextResponseSchema.parse(result)), `wire trial ${trial}`).toBeLessThanOrEqual(result.tokens_used)
    expect(result.tokens_used, `trial ${trial}`).toBeLessThanOrEqual(budget)
    expect(count(result.related ?? []), `related trial ${trial}`).toBeLessThanOrEqual(Math.floor(budget * 0.15))
    expect(count(result.memory ?? []), `memory trial ${trial}`).toBeLessThanOrEqual(Math.floor(budget * 0.2))
    for (const card of result.related ?? []) {
      expect(result.items.some(item => item.citation_id === card.for_citation_id)).toBe(true)
      expect(result.items.some(item => item.entry_id === card.entry_id)).toBe(false)
    }
    for (const entry of new Set(result.items.map((item) => item.entry_id))) {
      expect(count(result.items.filter((item) => item.entry_id === entry))).toBeLessThanOrEqual(Math.floor(budget * 0.4))
    }
    for (const item of result.items) expect(item.locators.length).toBeGreaterThan(0)
  }
}, 600_000)

test("text locators are code point offsets, and the PDF fixture points to the real page 2", () => {
  const text = "封面。\n\n预算在第二页。"
  const source = hit(text)
  const result = packContext({ task: "预算", budget_tokens: 4000 }, [{ ...source,
    text: "预算在第二页。", locator: { ...source.locator, charStart: Buffer.byteLength("封面。\n\n"), modality: "pdf" },
    context: { ...source.context, meta: { modality: "pdf", page_ranges: [
      { page: 1, start: 0, end: 3 }, { page: 2, start: 5, end: text.length },
    ] } },
  }])
  expect(result.items[0]?.locator).toMatchObject({ type: "pdf_page", page: 2 })
  expect(result.items[0]?.locators).toContainEqual({ type: "text_offset", start: 5, end: 12 })
})

test("Chinese and emoji locators late in a long text match the source verbatim across checkpoints", () => {
  const prefix = "前面的🧑🏽‍💻材料。".repeat(240) + "\n\n"
  const passage = "真正需要的预算是 123 元。"
  const source = hit(prefix + passage)
  const result = packContext({ task: "预算" }, [{ ...source, text: passage,
    locator: { ...source.locator, charStart: Buffer.byteLength(prefix) },
  }])
  expect(result.items[0]?.text).toBe(passage)
  expect(result.items[0]?.locators).toContainEqual({ type: "text_offset", start: [...prefix].length, end: [...prefix + passage].length })
})

test("adjacent chunks merge, identical sources and near duplicates keep one copy, and numeric conflicts are not deduplicated", () => {
  const content = "预算第一句。预算第二句。"
  const first = hit(content)
  const second = { ...first, chunk_id: "chk_next", seq: 1, text: "预算第二句。",
    locator: { ...first.locator, charStart: Buffer.byteLength("预算第一句。") } }
  const duplicate = hit(content, "ent_duplicate")
  const result = packContext({ task: "预算" }, [first, second, duplicate])
  expect(result.items).toHaveLength(1)
  expect(result.items[0]?.text).toBe(content)
  const sourceA = hit("预算资料：采用方案甲。", "ent_a")
  const sourceB = hit("预算资料：采用方案乙。", "ent_b")
  const sameSource = packContext({ task: "预算" }, [sourceA, { ...sourceB,
    context: { ...sourceB.context, canonicalUrl: "https://example.test/report" } },
    { ...sourceA, context: { ...sourceA.context, canonicalUrl: "https://example.test/report" } }])
  expect(sameSource.items.length).toBeLessThanOrEqual(2)
  const different = packContext({ task: "预算" }, [hit("预算是 100 元。", "ent_100"), hit("预算是 200 元。", "ent_200")])
  expect(different.items).toHaveLength(2)
})

test("a trimmed recording returns only the millisecond ranges of the sentences kept", () => {
  const text = "第一句很短。" + "第二句预算资料非常长，".repeat(200) + "结束。"
  const firstBytes = Buffer.byteLength("第一句很短。")
  const source = hit(text)
  const result = packContext({ task: "录音", budget_tokens: 500 }, [{ ...source,
    context: { ...source.context, meta: { modality: "audio", audio_segments: { segments: [
      { start: 0, end: firstBytes, start_ms: 1250, end_ms: 2800 },
      { start: firstBytes, end: Buffer.byteLength(text), start_ms: 9000, end_ms: 15000 },
    ] } } },
  }])
  expect(result.items[0]?.text).toBe("第一句很短。")
  expect(result.items[0]?.locator).toEqual({ type: "audio_range", start_ms: 1250, end_ms: 2800 })
  expect(result.items[0]?.locators).not.toContainEqual(expect.objectContaining({ start_ms: 9000 }))
})

test("deduplication keeps sign, comparison operator and numeric differences in long passages", () => {
  for (const [left, right] of [["预算是 -100 元。", "预算是 100 元。"], ["阈值 <= 100。", "阈值 >= 100。"],
    ["这是同一项目的详细背景资料。".repeat(20) + "增长率 -1%。", "这是同一项目的详细背景资料。".repeat(20) + "增长率 1%。"]]) {
    const result = packContext({ task: "预算" }, [hit(left!, "ent_negative"), hit(right!, "ent_positive")])
    expect(result.items).toHaveLength(2)
  }
})

test("old-version, superseded and ledger-expired flags are exposed, and agent attribution is given only for known grants", () => {
  const old = hit("这是旧版预算。", "ent_old")
  const replaced = hit("这是已被取代的项目。", "ent_replaced")
  const withdrawn = hit("这是一条已撤回的说法。", "ent_withdrawn")
  const ledger: EvidenceLedger = { version: "test", policies: [], intent: parseQueryIntent("预算"), qualifying: [],
    excluded: [{ entryId: withdrawn.entry_id, chunkId: withdrawn.chunk_id, plane: "knowledge", reason: "stale_or_superseded" }], duplicateGroups: [] }
  const result = packContext({ task: "预算" }, [
    { ...old, context: { ...old.context, currentVersionId: "ver_new", grantId: "grant_known" } },
    { ...replaced, context: { ...replaced.context, supersededBy: "ent_new" } }, withdrawn,
  ], false, ledger)
  expect(result.items.find((item) => item.entry_id === old.entry_id)?.flags).toEqual([{ type: "stale" }, { type: "agent_written", grant_id: "grant_known" }])
  expect(result.items.find((item) => item.entry_id === replaced.entry_id)?.flags).toContainEqual({ type: "superseded" })
  expect(result.items.find((item) => item.entry_id === withdrawn.entry_id)?.flags).toContainEqual({ type: "stale" })
  expect(result.items.find((item) => item.entry_id === withdrawn.entry_id)?.flags).not.toContainEqual(expect.objectContaining({ type: "agent_written" }))
})

test("the two sides of a ledger conflict point to each other by citation, and a side cut by the budget leaks no identifier", () => {
  const a = hit("预算是 100 元。", "ent_a"), b = hit("预算是 200 元。", "ent_b")
  const ledger: EvidenceLedger = { version: "test", policies: [], intent: parseQueryIntent("预算"), qualifying: [],
    excluded: [{ entryId: b.entry_id, chunkId: b.chunk_id, plane: "memory", reason: "contradicted" }],
    duplicateGroups: [], conflictPairs: [[a.chunk_id, b.chunk_id]] }
  const result = packContext({ task: "预算" }, [a, b], false, ledger)
  expect(result.items[0]?.flags).toContainEqual({ type: "conflict", citation_id: result.items[1]?.citation_id })
  expect(result.items[1]?.flags).toContainEqual({ type: "conflict", citation_id: result.items[0]?.citation_id })
  const hidden = packContext({ task: "预算" }, [a], false, ledger)
  expect(hidden.items[0]?.flags).toEqual([])
  const huge = { ...b, title: "长标题".repeat(100) }
  const limited = packContext({ task: "预算", budget_tokens: 500 }, [a, huge], false, ledger)
  expect(limited.items).toHaveLength(1)
  expect(limited.items[0]?.flags).toEqual([])
})

test("packs by sentence; one entry takes at most 40% of the budget by default and the whole budget when it is the only selection", () => {
  const text = "这是完整的中文句子，里面包含预算和定位。".repeat(100)
  const bounded = packContext({ task: "预算", budget_tokens: 500 }, [hit(text)])
  expect(bounded.items.length).toBe(1)
  expect(bounded.items[0]?.text.endsWith("。" )).toBe(true)
  expect(bounded.tokens_used).toBeLessThanOrEqual(500)
  const single = packContext({ task: "预算", budget_tokens: 500, scope: { entry_ids: ["ent_one"] } }, [hit(text)])
  expect(single.items[0]!.text.length).toBeGreaterThan(bounded.items[0]!.text.length)
  expect(single.tokens_used).toBeLessThanOrEqual(500)
})

test("with a table_cell locator the parser's header and matched rows are returned as is, not the whole table and not without the header", () => {
  const text = "名称,预算\nA,100\nB,200\nC,300"
  const source = hit(text)
  const table = { type: "table_cell" as const, sheet: "", row: 3, column: 2, column_name: "预算", a1: "B3", header_row: 1 }
  const result = packContext({ task: "B 的预算" }, [{ ...source, text: "名称,预算\nB,200",
    evidence: { id: source.chunk_id, entry_id: source.entry_id, version_id: source.version_id, space_id: source.space_id,
      unit_kind: "block" as const, content_text: "名称,预算\nB,200", content_hash: "unused", locators: [table],
      captured_at: "2026-01-01T00:00:00Z", event_time: null, speaker_or_author: null,
      parent_id: null, prev_id: null, next_id: null, context_prefix: null },
  }])
  expect(result.items[0]?.text).toBe("名称,预算\nB,200")
  expect(result.items[0]?.locator).toEqual(table)
  expect(result.items[0]?.locators.some((locator) => locator.type === "text_offset")).toBe(false)
})


test("1000 mixes of memories, profiles and text still meet the pack and per-entry budgets", () => {
  const encoder = new Tiktoken(cl100k)
  let state = 78
  const random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  for (let i = 0; i < 1000; i++) {
    const budget = 500 + Math.floor(random() * 15501)
    const sources = Array.from({ length: 2 + Math.floor(random() * 5) }, (_, j) => {
      const source = hit(`第 ${j} 条资料。` + "保留来源与预算。".repeat(1 + Math.floor(random() * 30)), `ent_${j}`)
      return { ...source, source_type: j % 3 === 0 ? "agent_profile" : "note", context: {
        ...source.context, memoryKind: j % 3 === 1 ? "decision" as const : null, memoryScope: "agent:grant-a", sources: [] } }
    })
    const result = packContext({ task: "检查", budget_tokens: budget, include: ["passages", "memory", "agent_profile"] }, sources)
    expect(encoder.encode(JSON.stringify(ContextResponseSchema.parse(result)), [], []).length).toBeLessThanOrEqual(result.tokens_used)
    expect(result.tokens_used).toBeLessThanOrEqual(budget)
    expect(result.tokens_used, `exact ${i}`).toBe(wholeCount(result, (value) => encoder.encode(JSON.stringify(value), [], []).length))
    const all = [...result.items, ...(result.memory ?? []), ...(result.agent_profile ?? [])]
    for (const id of new Set(all.map(item => item.entry_id))) {
      expect(encoder.encode(JSON.stringify(all.filter(item => item.entry_id === id)), [], []).length).toBeLessThanOrEqual(Math.floor(budget * .4))
    }
  }
}, 600_000)


test("per-source packing: with many candidates and random budgets, usage equals a full recount of the items and no entry exceeds its share", () => {
  const encoder = new Tiktoken(cl100k)
  const count = (value: unknown): number => encoder.encode(JSON.stringify(value), [], []).length
  let state = 20261112
  const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const fragments = ["Release notes for the API. ", "预算要在周五之前定下来。", "🧑🏽‍💻 shipped v2.3.1! ", "Total: 12,345.67 USD (net). ", "don't re-run; it's done. ", "مرحبا بالعالم. "]
  const view = (item: { entry_id: string; title: string; text: string; citation_id: string; flags: readonly unknown[] }) =>
    ({ entry_id: item.entry_id, title: item.title, text: item.text, citation_id: item.citation_id, ...(item.flags.length === 0 ? {} : { flags: item.flags }) })
  for (let trial = 0; trial < 120; trial++) {
    const budget = 300 + Math.floor(random() * 6000)
    const entryShare = random() < 0.5 ? 0.4 : 1
    const hits = Array.from({ length: 1 + Math.floor(random() * 60) }, (_, index) => {
      const text = Array.from({ length: 1 + Math.floor(random() * 12) }, () => fragments[Math.floor(random() * fragments.length)]).join("")
      return { ...hit(text, `ent_${index}`), score: 1 - index / 1000 }
    })
    const result = packContext({ task: "资料", budget_tokens: budget, include: ["passages"] }, hits, false, undefined, {
      slice: { entryShare, memoryShare: 1, itemView: view, shareView: ({ title: _title, ...rest }) => view({ ...rest, title: "" }) },
    })
    expect(result.tokens_used, `trial ${trial}`).toBe(count(result.items.map(view)))
    expect(result.tokens_used, `budget trial ${trial}`).toBeLessThanOrEqual(budget)
    // Candidates with identical text are deduplicated, so the total can be less than the candidate count.
    expect(result.items.length + result.omitted.count, `accounted trial ${trial}`).toBeLessThanOrEqual(hits.length)
    expect(result.items.length, `non-empty trial ${trial}`).toBeGreaterThan(0)
    for (const item of result.items) {
      expect(count([view({ ...item, title: "" })]), `share trial ${trial}`).toBeLessThanOrEqual(Math.floor(budget * entryShare))
    }
  }
})

// Which part is kept when a passage does not fit (`passage-focus.ts`): per-source packing with a question keeps the
// sentences most relevant to it; `/v1` and calls without a question keep the beginning.
const FOCUS_VIEW = (item: { entry_id: string; title: string; text: string; citation_id: string }) =>
  ({ entry_id: item.entry_id, title: item.title, text: item.text, citation_id: item.citation_id })
const FILLER_LINES = Array.from({ length: 40 }, (_, index) => `第 ${String(index + 1)} 条是别的事情的备忘，和要问的东西没有关系。`)
const ANSWER_LINE = "线上跑的 core 版本是 5c9c20b4，2026-11-16 14:42 上线。"
const LONG_NOTE = [...FILLER_LINES.slice(0, 30), ANSWER_LINE, ...FILLER_LINES.slice(30)].join("\n")

test("per-source packing: a long passage that does not fit keeps the sentences most relevant to the question, and the locator moves with them", () => {
  const source = hit(LONG_NOTE)
  const pack = (focus: boolean) => packContext({ task: "线上现在是哪个 core 版本", budget_tokens: 400, include: ["passages"] }, [source], false, undefined, {
    slice: { entryShare: 1, memoryShare: 1, itemView: FOCUS_VIEW, ...(focus ? { focus: { query: "线上现在是哪个 core 版本" } } : {}) },
  })
  const head = pack(false).items[0]
  expect(head?.text.startsWith("第 1 条")).toBe(true)
  expect(head?.text).not.toContain("5c9c20b4")

  const focused = pack(true)
  const item = focused.items[0]
  expect(item?.text).toContain(ANSWER_LINE)
  // Starts one sentence before the matching one for context, and keeps as much after it as the budget allows.
  expect(item?.text.startsWith("第 30 条")).toBe(true)
  expect(focused.tokens_used).toBeLessThanOrEqual(400)
  // The locator is the real position of this text in the source (code point offset), not counted from the start of the
  // window.
  const locator = item?.locators.find((value) => value.type === "text_offset")
  const points = [...LONG_NOTE]
  expect(locator?.type === "text_offset" ? points.slice(locator.start, locator.end).join("") : undefined).toBe(item?.text)
})

test("per-source packing: keeps the beginning when the most relevant sentence is already in it or no sentence clearly matches", () => {
  const early = hit([ANSWER_LINE, ...FILLER_LINES].join("\n"))
  const options = { slice: { entryShare: 1, memoryShare: 1, itemView: FOCUS_VIEW, focus: { query: "线上现在是哪个 core 版本" } } }
  const kept = packContext({ task: "x", budget_tokens: 400, include: ["passages"] }, [early], false, undefined, options).items[0]
  expect(kept?.text.startsWith(ANSWER_LINE)).toBe(true)
  const unrelated = packContext({ task: "x", budget_tokens: 400, include: ["passages"] }, [hit(FILLER_LINES.join("\n"))], false, undefined, options).items[0]
  expect(unrelated?.text.startsWith("第 1 条")).toBe(true)
})

test("per-source packing: a hit matched back by its first sentence (keepHead) keeps the beginning", () => {
  const result = packContext({ task: "x", budget_tokens: 400, include: ["passages"] }, [hit(LONG_NOTE)], false, undefined, {
    slice: { entryShare: 1, memoryShare: 1, itemView: FOCUS_VIEW, focus: { query: "线上现在是哪个 core 版本", keepHead: () => true } },
  })
  expect(result.items[0]?.text.startsWith("第 1 条")).toBe(true)
})

test("`/v1` packing ignores the question and keeps the beginning of the same long text", () => {
  const result = packContext({ task: "线上现在是哪个 core 版本", budget_tokens: 600, include: ["passages"], scope: { entry_ids: ["ent_one"] } }, [hit(LONG_NOTE)])
  expect(result.items[0]?.text.startsWith("第 1 条")).toBe(true)
  expect(result.items[0]?.text).not.toContain("5c9c20b4")
})

test("per-source packing with a question: usage, shares and locators hold for random long texts and budgets", () => {
  const encoder = new Tiktoken(cl100k)
  const count = (value: unknown): number => encoder.encode(JSON.stringify(value), [], []).length
  let state = 20261116
  const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const fragments = ["Release notes for the API. ", "预算要在周五之前定下来。", "🧑🏽‍💻 shipped v2.3.1! ", "线上的 core 版本换成了新的。", "don't re-run; it's done.\n\n", "核对部署配置里的版本号。"]
  for (let trial = 0; trial < 150; trial++) {
    const budget = 300 + Math.floor(random() * 1500)
    const hits = Array.from({ length: 1 + Math.floor(random() * 8) }, (_, index) => {
      const text = Array.from({ length: 5 + Math.floor(random() * 80) }, () => fragments[Math.floor(random() * fragments.length)]).join("")
      return { ...hit(text, `ent_${index}`), score: 1 - index / 1000 }
    })
    const result = packContext({ task: "资料", budget_tokens: budget, include: ["passages"] }, hits, false, undefined, {
      slice: { entryShare: 0.4, memoryShare: 1, itemView: FOCUS_VIEW, focus: { query: "线上 core 版本号是多少" } },
    })
    expect(result.tokens_used, `trial ${trial}`).toBe(count(result.items.map(FOCUS_VIEW)))
    expect(result.tokens_used, `budget trial ${trial}`).toBeLessThanOrEqual(budget)
    for (const item of result.items) {
      expect(count([FOCUS_VIEW(item)]), `share trial ${trial}`).toBeLessThanOrEqual(Math.floor(budget * 0.4))
      const source = hits.find((candidate) => candidate.entry_id === item.entry_id)
      const locator = item.locators.find((value) => value.type === "text_offset")
      expect(locator?.type === "text_offset" ? [...(source?.text ?? "")].slice(locator.start, locator.end).join("") : undefined, `locator trial ${trial}`).toBe(item.text)
    }
  }
})

// A long document in which several adjacent chunks hit (2026-12-03 acceptance test, long Chinese stories): the chunks
// merge into one passage that starts at the earliest chunk and is ranked by the best one.
const STORY_PARAGRAPHS = Array.from({ length: 12 }, (_, index) => `第${String(index + 1)}节说的是村里别的人家的闲话，同要问的事情没有什么相干，写在这里只是凑个篇幅。`.repeat(3))
const STORY_ANSWER = "二姨说人家前房的孩子已经十二三了。"
const STORY = [...STORY_PARAGRAPHS.slice(0, 8), STORY_ANSWER, ...STORY_PARAGRAPHS.slice(8)].join("\n")
/** One chunk of the story: paragraphs `from` to `to` (inclusive, the answer line counts as one), as byte offsets. */
function storyChunk(id: string, from: number, to: number, score: number) {
  const lines = STORY.split("\n")
  const start = lines.slice(0, from).join("\n").length + (from === 0 ? 0 : 1)
  const end = lines.slice(0, to + 1).join("\n").length
  const base = hit(STORY, "ent_story")
  return {
    ...base, chunk_id: `chk_${id}`, text: STORY.slice(start, end), score,
    locator: { ...base.locator, charStart: Buffer.byteLength(STORY.slice(0, start)), charEnd: Buffer.byteLength(STORY.slice(0, end)) },
  }
}

test("per-source packing: a merged passage that does not fit keeps the part that starts at its best chunk, not at its earliest chunk", () => {
  // Three adjacent chunks; the best-scored one is in the middle and holds the answer.
  const hits = [storyChunk("a", 0, 6, 0.26), storyChunk("c", 7, 8, 0.62), storyChunk("b", 9, 12, 0.23)]
  const packed = packContext({ task: "前房孩子多大", budget_tokens: 1500, include: ["passages"] }, hits, false, undefined, {
    slice: { entryShare: 0.4, memoryShare: 1, itemView: FOCUS_VIEW, focus: { query: "前房孩子多大", keepHead: () => true } },
  })
  // Still one item for the merged passage. It starts with the best chunk's first sentence (what a carried memory is
  // matched back by), holds the answer, and goes on into the next chunk as far as the entry's share allows.
  expect(packed.items).toHaveLength(1)
  const item = packed.items[0]
  expect(item?.text.startsWith("第8节")).toBe(true)
  expect(item?.text).toContain("第10节")
  expect(item?.text).toContain(STORY_ANSWER)
  expect(item?.text).not.toContain("第1节")
  const locator = item?.locator
  expect(locator?.type === "text_offset" ? [...STORY].slice(locator.start, locator.end).join("") : undefined).toBe(item?.text)
  const encoder = new Tiktoken(cl100k)
  expect(encoder.encode(JSON.stringify(packed.items.map((each) => FOCUS_VIEW(each))), [], []).length).toBeLessThanOrEqual(Math.floor(1500 * 0.4))
  // Nothing changes for `/v1` (no slice): the beginning is kept as before.
  const legacy = packContext({ task: "前房孩子多大", budget_tokens: 1500, include: ["passages"] }, hits)
  expect(legacy.items).toHaveLength(1)
  expect(legacy.items[0]?.text.startsWith("第1节")).toBe(true)
  expect(legacy.items[0]?.text).not.toContain("十二三")
})

test("per-source packing: a merged passage that fits whole is still given whole, from its first chunk", () => {
  const hits = [storyChunk("a", 6, 7, 0.26), storyChunk("c", 8, 9, 0.62)]
  const packed = packContext({ task: "前房孩子多大", budget_tokens: 4000, include: ["passages"] }, hits, false, undefined, {
    slice: { entryShare: 1, memoryShare: 1, itemView: FOCUS_VIEW, focus: { query: "前房孩子多大" } },
  })
  expect(packed.items).toHaveLength(1)
  expect(packed.items[0]?.text.startsWith("第7节")).toBe(true)
  expect(packed.items[0]?.text).toContain(STORY_ANSWER)
})
