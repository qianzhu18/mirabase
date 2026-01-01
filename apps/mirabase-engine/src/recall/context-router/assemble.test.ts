import { describe, expect, test } from "vitest"

import { countContextTokens } from "../../adapters/context-tokenizer.js"
import { DeveloperContextResponseSchema } from "../../cloud-api/resources/developer-retrieval-contract.js"
import type { MemoryContextSection } from "../../contracts/memory-context-contract.js"
import type { EntryPath } from "../../paths/resolve.js"
import type { FreshTextHit } from "../fresh-text.js"
import type { ChunkHit } from "../chunk-hit.js"
import { assembleContextPack, concentratedEntry, CONCENTRATED_HITS, type AssembleInput } from "./assemble.js"
import { renderCompactContext } from "./compact-render.js"
import { CONTEXT_PURPOSES, CONTEXT_SOURCES, CONTEXT_TIERS, planContext, type ContextPlanInput } from "./plan.js"
import { randomOf, seeded } from "../../testing/seeded-random.js"

const PACK_ID = "trc_0123456789abcdef"

function hit(id: string, text: string, extra: Partial<ChunkHit> = {}): ChunkHit {
  return {
    chunk_id: `chk-${id}`, entry_id: `ent-${id}`, version_id: `ver-${id}`, seq: 0, text, title: `标题 ${id}`,
    source_type: "note", source_id: null, space_id: "col-a", tier: "knowledge", content_role: null, user_relation: null,
    relation_reason: null, score: 0.9,
    context: {
      content: text, meta: {}, currentVersionId: `ver-${id}`, supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null,
    },
    ...extra,
  }
}

function plan(input: Partial<ContextPlanInput> = {}) {
  return planContext({ task: "预算", capabilities: { agentCaller: true }, allowedSpaces: ["col-a"], purpose: "task", ...input })
}

function assemble(overrides: Partial<AssembleInput>) {
  const hits = overrides.hits ?? []
  return assembleContextPack({
    plan: plan(), task: "预算", packId: PACK_ID, hits,
    taskChunkIds: new Set(hits.map((value) => value.chunk_id)),
    pinnedChunkIds: new Set(), namedEntryIds: new Set(), changes: new Map(), skills: new Map(), profileChunkIds: new Set(),
    fresh: [], paths: new Map(), memoryView: undefined, rerankMinScore: 0.1, rerankApplied: true, floorRemoved: 0, partial: false,
    ledger: undefined,
    ...overrides,
  })
}

function bodyOf(response: ReturnType<typeof assemble>): string {
  return JSON.stringify(DeveloperContextResponseSchema.parse({ pack_id: PACK_ID, ...response }))
}

/**
 * `tokens_used` is itself part of the counted text, so it is iterated from 0 to a fixed point; during measurement
 * `unused_tokens` holds the whole budget. This helper recounts the whole text each round. Packing uses a meter that
 * recounts only the changed part; the two must be equal, not merely within budget.
 */
function wholeCount(response: ReturnType<typeof assemble>): number {
  const asMeasured = { ...response, route: { ...response.route, unused_tokens: response.budget_tokens } }
  let tokens = 0
  for (let iteration = 0; iteration < 8; iteration++) {
    const next = countContextTokens(JSON.stringify({ pack_id: PACK_ID, ...asMeasured, tokens_used: tokens }))
    if (next <= tokens) return tokens
    tokens = next
  }
  return tokens
}

const SECTION: MemoryContextSection = {
  source: "project", kind: "preference", text: "回答优先使用中文", confidence: 1,
  source_ref: { entry_id: "ent-mem", version_id: "ver-mem", space_id: "col-a", recorded_at: "2026-11-01T00:00:00.000Z", valid_from: "2026-11-01T00:00:00.000Z" },
}

describe("source partition", () => {
  test("a chunk goes to one source only: skills > profile > memory > named > knowledge > changes", () => {
    const hits = [
      hit("skill", "技能的正文，不能出门。"),
      hit("profile", "兵部：写代码。", { source_type: "agent_profile", context: { content: "兵部：写代码。", meta: {}, currentVersionId: "ver-profile", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null, memoryScope: "agent:bot" } }),
      hit("memory", "偏好是现金。", { context: { content: "偏好是现金。", meta: {}, currentVersionId: "ver-memory", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null, memoryKind: "preference", memoryScope: "project" } }),
      hit("named", "点名的文件。"),
      hit("task", "检索到的文件。"),
      hit("change", "最近改过的文件。"),
    ]
    const result = assemble({
      hits,
      taskChunkIds: new Set(["chk-memory", "chk-named", "chk-task"]),
      pinnedChunkIds: new Set(["chk-named", "chk-change"]),
      namedEntryIds: new Set(["ent-named"]),
      changes: new Map([["ent-change", { op: "update", at: "2026-11-06T00:00:00.000000Z" }]]),
      skills: new Map([["chk-skill", { name: "report", description: "写报告" }]]),
      profileChunkIds: new Set(["chk-profile"]),
    })
    expect(result.items.map((item) => [item.citation_id, item.source, item.entry_id])).toEqual([
      ["c1", "memory", "ent-memory"], ["c2", "agent_profile", "ent-profile"], ["c3", "skills", "ent-skill"],
      ["c4", "files", "ent-named"], ["c5", "knowledge", "ent-task"], ["c6", "changes", "ent-change"],
    ])
    expect(result.items[2]).toMatchObject({ title: "report", text: "写报告" })
    expect(JSON.stringify(result)).not.toContain("技能的正文")
    expect(result.items[3]?.change).toBeUndefined()
    expect(result.items[5]?.change).toEqual({ op: "update", at: "2026-11-06T00:00:00.000000Z" })
  })

  test("changes with equal scores are packed in input order, newest first, regardless of entry id, and a tight budget keeps the newest", () => {
    // Ids are deliberately in the reverse of recency order: sorting by id would keep the oldest.
    const ids = ["z-newest", "w-newer", "m-middle", "f-older", "a-oldest"]
    const hits = ids.map((id) => hit(id, `文件 ${id} 改过了。`, { score: 1 }))
    const changes = new Map(ids.map((id) => [`ent-${id}`, { op: "update", at: "2026-11-06T00:00:00.000000Z" }]))
    const input = { hits, taskChunkIds: new Set<string>(), pinnedChunkIds: new Set(hits.map((value) => value.chunk_id)), changes }
    // All weight goes to `changes`, to observe the order and amount of this one source.
    const changesOnly = (budgetTokens: number) => plan({ weights: { changes: 1, memory: 0, agent_profile: 0, skills: 0, files: 0, knowledge: 0 }, budgetTokens })
    const all = assemble({ ...input, plan: changesOnly(4_000) })
    expect(all.items.map((item) => [item.source, item.entry_id])).toEqual(ids.map((id) => ["changes", `ent-${id}`]))

    const first = all.items[0]
    if (first === undefined) throw new Error("newest change is missing")
    // A budget of about three items: one item stays under the 0.4 per-entry cap and five do not fit.
    const tight = changesOnly(320 + Math.ceil(countContextTokens(JSON.stringify([first])) * 3.2))
    const kept = assemble({ ...input, plan: tight }).items.map((item) => item.entry_id)
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(ids.length)
    expect(kept).toEqual(ids.slice(0, kept.length).map((id) => `ent-${id}`))
  })

  test("files under the system prefix stay out of knowledge: skill text is served only through the index", () => {
    const paths = new Map<string, EntryPath>([["ent-a", { path: "/.mirabase/skills/x/ref.md", underSystemRoot: true }]])
    expect(assemble({ hits: [hit("a", "预算资源")], paths }).items).toEqual([])
  })

  test("a task record inside a member's write root stays out of every source, like the ones under the system prefix", () => {
    const paths = new Map<string, EntryPath>([["ent-a", { path: "/team/.mirabase/tasks/2026-12/task_0123456789abcdef01234567.md", underSystemRoot: false, taskRecord: true }]])
    expect(assemble({ hits: [hit("a", "预算资源")], paths }).items).toEqual([])
    expect(assemble({ hits: [hit("a", "预算资源")], paths: new Map([["ent-a", { path: "/team/tasks/x.md", underSystemRoot: false }]]) }).items).toHaveLength(1)
  })

  test("an entry with a latest version in the fresh buffer displaces its previous version from the index", () => {
    const fresh: FreshTextHit = {
      entryId: "ent-a", versionId: "ver-new", spaceId: "col-a", sourceType: "file", title: "a.md", text: "第二版", score: 1,
      ftsMatch: true, ftsStrong: true, freshness: "pending_index",
    }
    const result = assemble({ hits: [hit("a", "第一版")], fresh: [fresh] })
    expect(result.items.map((item) => [item.version_id, item.freshness])).toEqual([["ver-new", "pending_index"]])
  })

  test("a fresh hit without lexical coverage does not pass the floor", () => {
    const fresh: FreshTextHit = {
      entryId: "ent-a", versionId: "ver-new", spaceId: "col-a", sourceType: "file", title: "a.md", text: "第二版", score: 1,
      ftsMatch: false, ftsStrong: false, freshness: "pending_index",
    }
    expect(assemble({ hits: [], fresh: [fresh] }).items).toEqual([])
  })

  test("the floor for fast is ftsMatch, and hits below it are counted in omitted with the reason", () => {
    const fast = plan({ tier: "fast" })
    const result = assemble({ plan: fast, hits: [hit("a", "预算甲", { ftsMatch: true }), hit("b", "别的事")], rerankApplied: false })
    expect(result.items.map((item) => item.entry_id)).toEqual(["ent-a"])
    expect(result.route.sources.find((report) => report.source === "knowledge")).toMatchObject({ picked: 1, omitted: 1, why: "filled" })
    expect(assemble({ plan: fast, hits: [hit("b", "别的事")], rerankApplied: false }).route.sources.find((report) => report.source === "knowledge"))
      .toMatchObject({ picked: 0, omitted: 1, why: "below_relevance_floor" })
  })

  test("without rerank scores the floor is not applied by score; hits are kept as in `/v1` and partial explains it", () => {
    const result = assemble({ hits: [hit("a", "预算甲", { score: 0.001 })], rerankApplied: false, partial: true })
    expect(result.items).toHaveLength(1)
    expect(result.partial).toBe(true)
  })
})

describe("memory view", () => {
  const view = { sections: [SECTION], etag: "mv1.abc", unchanged: false }

  test("a delivered view counts against the memory budget and carries an ETag", () => {
    const result = assemble({ memoryView: view })
    expect(result.memory_view).toEqual({ sections: [SECTION] })
    expect(result.memory_view_etag).toBe("mv1.abc")
    const report = result.route.sources.find((item) => item.source === "memory")
    expect(report?.used).toBeGreaterThan(0)
    expect(report?.why).toBe("filled")
  })

  test("a matching ETag suppresses the view and its budget is redistributed", () => {
    const result = assemble({ memoryView: { ...view, unchanged: true } })
    expect(result.memory_view).toBeUndefined()
    expect(result.memory_view_etag).toBe("mv1.abc")
    expect(result.route.sources.find((item) => item.source === "memory")).toMatchObject({ used: 0, why: "memory_view_unchanged" })
  })

  test("memories already in the view are not repeated in items, including when the caller already holds the view", () => {
    const memory = hit("mem", "回答优先使用中文", { context: { content: "回答优先使用中文", meta: {}, currentVersionId: "ver-mem", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null, memoryKind: "preference", memoryScope: "project" } })
    expect(assemble({ hits: [memory], memoryView: view }).items).toEqual([])
    expect(assemble({ hits: [memory], memoryView: { ...view, unchanged: true } }).items).toEqual([])
  })

  test("an empty view also has an ETag, so the caller can cache the absence of memories", () => {
    expect(assemble({ memoryView: { sections: [], etag: "mv1.empty", unchanged: false } }).memory_view_etag).toBe("mv1.empty")
  })
})

/** Account memories that apply to a task (`TaskMemoryInput`), strongest first. */
const TASK_SECTIONS: readonly MemoryContextSection[] = Array.from({ length: 6 }, (_, index) => ({
  source: "account", kind: index === 0 ? "fact" : "commitment", text: `${index === 0 ? "Severely allergic to peanuts" : `Promised item ${String(index)} by Friday`}；预算之外的事。`,
  confidence: 1,
  source_ref: { memory_id: `mem-${String(index)}`, entry_id: `ent-task-${String(index)}`, recorded_at: "2026-11-01T00:00:00.000Z", valid_from: "2026-11-01T00:00:00.000Z" },
}))

describe("memory for the task", () => {
  const view = { sections: [SECTION], etag: "mv1.abc", unchanged: false }
  const memoryReport = (result: ReturnType<typeof assemble>) => result.route.sources.find((item) => item.source === "memory")

  test("a block of its own after the view, counted in the memory source, with a rule", () => {
    const viewOnly = assemble({ memoryView: view })
    const result = assemble({ memoryView: view, taskMemory: { sections: TASK_SECTIONS.slice(0, 2), lexicalOnly: false } })
    expect(result.memory_view).toEqual({ sections: [SECTION] })
    expect(result.memory_for_task).toEqual({ sections: TASK_SECTIONS.slice(0, 2) })
    expect(result.memory_view_etag).toBe(viewOnly.memory_view_etag)
    expect(result.route.rules_fired).toContain("memory:for_task:2")
    expect(memoryReport(result)?.used).toBe((memoryReport(viewOnly)?.used ?? 0) + countContextTokens(JSON.stringify(TASK_SECTIONS.slice(0, 2))))
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(result.budget_tokens)
  })

  test("a memory in the view is not given again, whether the view is sent or the caller holds it", () => {
    const again = { ...SECTION }
    for (const memoryView of [view, { ...view, unchanged: true }]) {
      const result = assemble({ memoryView, taskMemory: { sections: [again], lexicalOnly: false } })
      expect(result.memory_for_task).toBeUndefined()
      expect(result.route.rules_fired.filter((rule) => rule.startsWith("memory:for_task"))).toEqual([])
    }
  })

  test("the entry of a task memory is not packed again as an item", () => {
    const entry = TASK_SECTIONS[0]?.source_ref.entry_id ?? ""
    const memory = hit("task-0", "Severely allergic to peanuts", {
      entry_id: entry,
      context: { content: "Severely allergic to peanuts", meta: {}, currentVersionId: "ver-task-0", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null, memoryKind: "decision", memoryScope: "project" },
    })
    const result = assemble({ hits: [memory], taskMemory: { sections: TASK_SECTIONS.slice(0, 1), lexicalOnly: false } })
    expect(result.items.filter((item) => item.entry_id === entry)).toEqual([])
    expect(result.memory_for_task?.sections).toHaveLength(1)
  })

  test("what the memory budget cannot hold is left out, strongest kept, and counted in a rule", () => {
    const tight = plan({ budgetTokens: 500, weights: { memory: 0.05, knowledge: 1 } })
    const result = assemble({ plan: tight, taskMemory: { sections: TASK_SECTIONS, lexicalOnly: false } })
    const delivered = result.memory_for_task?.sections ?? []
    expect(delivered.length).toBeLessThan(TASK_SECTIONS.length)
    expect(delivered).toEqual(TASK_SECTIONS.slice(0, delivered.length))
    expect(result.route.rules_fired).toContain(`memory:for_task:budget:${String(TASK_SECTIONS.length - delivered.length)}`)
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(500)
  })

  test("a task memory left out for budget stays an item candidate; only delivered ones keep their entry out of the items", () => {
    const tight = plan({ budgetTokens: 500, weights: { memory: 0.05, knowledge: 1 } })
    const last = TASK_SECTIONS.length - 1
    const entry = TASK_SECTIONS[last]?.source_ref.entry_id ?? ""
    const memory = hit(`task-${String(last)}`, "Promised", {
      entry_id: entry,
      context: { content: "Promised", meta: {}, currentVersionId: `ver-task-${String(last)}`, supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null, memoryKind: "decision", memoryScope: "project" },
    })
    const result = assemble({ plan: tight, hits: [memory], taskMemory: { sections: TASK_SECTIONS, lexicalOnly: false } })
    const delivered = result.memory_for_task?.sections ?? []
    expect(delivered.map((section) => section.source_ref.entry_id)).not.toContain(entry)
    // Packed as an item, or counted as omitted for budget: not dropped without a trace.
    const asItem = result.items.some((item) => item.entry_id === entry)
    expect(asItem || (memoryReport(result)?.omitted ?? 0) > 0).toBe(true)
    for (const section of delivered) expect(result.items.some((item) => item.entry_id === section.source_ref.entry_id)).toBe(false)
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(500)
  })

  test("chosen without the dense channel: said in the rules, with or without a block", () => {
    expect(assemble({ taskMemory: { sections: [], lexicalOnly: true } }).route.rules_fired).toContain("memory:for_task:lexical_only")
    const result = assemble({ taskMemory: { sections: TASK_SECTIONS.slice(0, 1), lexicalOnly: true } })
    expect(result.route.rules_fired).toEqual(expect.arrayContaining(["memory:for_task:1", "memory:for_task:lexical_only"]))
  })

  test("not offered when the memory source is off", () => {
    const off = plan({ weights: { memory: 0, knowledge: 1 } })
    const result = assemble({ plan: off, taskMemory: { sections: TASK_SECTIONS, lexicalOnly: false } })
    expect(result.memory_for_task).toBeUndefined()
    expect(result.route.rules_fired.filter((rule) => rule.startsWith("memory:for_task:") && rule !== "memory:for_task:lexical_only")).toEqual([])
  })

  test("compact text: its own heading and [tN] labels after the view, metered like the rest", () => {
    const compact = plan({ budgetTokens: 2000, metering: "compact" })
    const result = assemble({ plan: compact, memoryView: view, taskMemory: { sections: TASK_SECTIONS.slice(0, 2), lexicalOnly: false } })
    const text = renderCompactContext(result)
    expect(text.indexOf("Memory for this task:")).toBeGreaterThan(text.indexOf("[m1]"))
    expect(text).toMatch(/\[t1\][^\n]*Severely allergic to peanuts/u)
    expect(text).toMatch(/\[t2\][^\n]*Promised item 1/u)
    expect(result.tokens_used).toBe(countContextTokens(text))
  })
})

test("a skill index item that does not fit is skipped whole, never trimmed, and takes no redistributed budget", () => {
  const skills = Array.from({ length: 30 }, (_, index) => hit(`s${String(index)}`, "x"))
  const result = assemble({
    hits: skills, taskChunkIds: new Set(),
    skills: new Map(skills.map((value) => [value.chunk_id, { name: value.entry_id, description: "写报告的技能说明。".repeat(8) }])),
    plan: plan({ budgetTokens: 6_000 }),
  })
  const report = result.route.sources.find((item) => item.source === "skills")
  expect(report?.omitted).toBeGreaterThan(0)
  expect(report?.used).toBeLessThanOrEqual(report?.budget ?? 0)
  expect(report?.budget).toBe(plan({ budgetTokens: 6_000 }).budgets.skills)
  expect(report?.why).toBe("budget_exhausted")
})

describe("whole tables (aggregate questions)", () => {
  /** Same format as `wholeSheetSnippet` in `tables/locator.ts`. A row is about 31 tokens. */
  function sheet(rows: number): string {
    return [`${String(rows)} rows, complete table:`, "row,date,channel,region,sku,units",
      ...Array.from({ length: rows }, (_, index) => `${String(index + 2)},2026-10-${String((index % 28) + 1).padStart(2, "0")},Merlion 渠道,新加坡,LH-01-雾白,${String(20 + (index % 70))}`)].join("\n")
  }

  const NARROWED = "| 行 | date | region | units |\n| --- | --- | --- | --- |\n| 3 | 2026-10-01 | 新加坡 | 62 |"
  const tableHit = (chunk: string, text: string): ChunkHit => ({ ...hit("tbl", text), chunk_id: `chk-${chunk}` })
  const narrowedHits = [tableHit("tbl-1", NARROWED), tableHit("tbl-2", NARROWED.replace("62", "37"))]
  const option = (rows: number) => ({ hit: tableHit("tbl-1", sheet(rows)), covers: new Set(["chk-tbl-1", "chk-tbl-2"]) })
  const other = hit("doc", "10 月的渠道周报：新加坡销量见订单表。")

  test("a table that exceeds the base share but fits after redistribution is given whole, and its other chunks are not packed", () => {
    const planned = plan()
    // The 60-row table is larger than 85% of the knowledge base share, and every other source is empty.
    expect(countContextTokens(sheet(60))).toBeGreaterThan(planned.budgets.knowledge * 0.85)
    const result = assemble({ plan: planned, hits: [...narrowedHits, other], wholeSheets: [option(60)] })
    const tables = result.items.filter((item) => item.entry_id === "ent-tbl")
    expect(tables).toHaveLength(1)
    expect(tables[0]!.text.startsWith("60 rows, complete table:")).toBe(true)
    expect(result.items.some((item) => item.entry_id === "ent-doc")).toBe(true)
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(planned.budgetTokens)
  })

  test("when the whole pack cannot hold the table, the narrowed rows are used and the table does not disappear", () => {
    const result = assemble({ hits: [...narrowedHits, other], wholeSheets: [option(120)] })
    const tables = result.items.filter((item) => item.entry_id === "ent-tbl")
    expect(tables.length).toBeGreaterThan(0)
    expect(tables.every((item) => !item.text.includes("complete table:"))).toBe(true)
  })

  test("when the chunk carrying the whole table is no longer among the hits, nothing is replaced and the table's other chunks stay", () => {
    const result = assemble({ hits: [narrowedHits[1]!, other], wholeSheets: [option(60)] })
    const tables = result.items.filter((item) => item.entry_id === "ent-tbl")
    expect(tables).toHaveLength(1)
    expect(tables[0]!.text).toContain("37")
  })

  test("property: for random tables and budgets, the response and every source stay within budget, and a whole table appears once", () => {
    const random = seeded(20_261_115)
    for (let round = 0; round < 40; round++) {
      const budgetTokens = 500 + Math.floor(random() * 9_500)
      const planned = plan({ budgetTokens, purpose: randomOf(random, CONTEXT_PURPOSES), capabilities: { agentCaller: random() < 0.5 } })
      const docs = Array.from({ length: Math.floor(random() * 8) }, (_, index) => hit(`d${String(index)}`, "预算要在周五之前定下来。".repeat(1 + Math.floor(random() * 30)), { score: random() }))
      const tables = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, table) => {
        const chunks = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, index) =>
          ({ ...hit(`t${String(table)}`, NARROWED), chunk_id: `chk-t${String(table)}-${String(index)}`, score: random() }))
        return { chunks, option: { hit: { ...chunks[0]!, text: sheet(5 + Math.floor(random() * 150)) }, covers: new Set(chunks.map((value) => value.chunk_id)) } }
      })
      const hits = [...tables.flatMap((table) => table.chunks), ...docs].sort(() => random() - 0.5)
      const result = assemble({ plan: planned, hits, wholeSheets: tables.map((table) => table.option) })
      expect(countContextTokens(bodyOf(result)), `round ${String(round)}`).toBeLessThanOrEqual(budgetTokens)
      expect(result.tokens_used, `exact round ${String(round)}`).toBe(wholeCount(result))
      for (const report of result.route.sources) expect(report.used, `${report.source} round ${String(round)}`).toBeLessThanOrEqual(report.budget)
      for (const table of tables) {
        const mine = result.items.filter((item) => item.entry_id === table.option.hit.entry_id)
        if (mine.some((item) => item.text.includes("complete table:"))) expect(mine, `round ${String(round)}`).toHaveLength(1)
      }
      expect(result.items.map((item) => item.citation_id)).toEqual(result.items.map((_, index) => `c${String(index + 1)}`))
    }
  })
})

describe("server-computed table aggregates", () => {
  /**
   * Same format as the text from `tables/aggregate.ts`: five summary lines followed by the matched rows. A row is about
   * 31 tokens.
   */
  const BRIEF = [
    "Computed by the server from the complete table (exact arithmetic over every data row, not a model estimate).",
    'Operation: sum of column "units"', 'Filter: region = "新加坡"; date in 2026-10', "Rows: 20 of 60 rows matched the filter", "Result: 1320",
  ].join("\n")
  function full(rows: number): string {
    return [BRIEF, `Matching rows (${String(rows)} of 60 rows):`, "row,date,channel,region,sku,units",
      ...Array.from({ length: rows }, (_, index) => `${String(index + 2)},2026-10-${String((index % 28) + 1).padStart(2, "0")},Merlion 渠道,新加坡,LH-01-雾白,${String(20 + (index % 70))}`)].join("\n")
  }
  const NARROWED = "Rows shown: 1 of 60 rows (a subset of this table; totals cannot be taken from these rows).\n| 行 | date | region | units |\n| --- | --- | --- | --- |\n| 3 | 2026-10-01 | 新加坡 | 62 |"
  const tableHit = (chunk: string, text: string): ChunkHit => ({ ...hit("tbl", text), chunk_id: `chk-${chunk}` })
  const narrowedHits = [tableHit("tbl-1", NARROWED), tableHit("tbl-2", NARROWED.replace("62", "37"))]
  const option = (rows = 20) => ({ hit: narrowedHits[0]!, full: full(rows), brief: BRIEF })
  const other = hit("doc", "10 月的渠道周报：新加坡销量见订单表。")
  const computedIn = (result: ReturnType<typeof assemble>) => result.items.filter((item) => item.text.startsWith("Computed by the server"))

  test("when it fits, the aggregate carries the matched rows, leads its source and cites the table's entry and version, and the table's own items are still given", () => {
    const result = assemble({ hits: [other, ...narrowedHits], computedTables: [option()] })
    const knowledge = result.items.filter((item) => item.source === "knowledge")
    expect(knowledge[0]).toMatchObject({ entry_id: "ent-tbl", version_id: "ver-tbl", title: "标题 tbl", space_id: "col-a", text: full(20) })
    expect(computedIn(result)).toHaveLength(1)
    expect(result.items.filter((item) => item.entry_id === "ent-tbl")).toHaveLength(3)
    expect(result.items.some((item) => item.entry_id === "ent-doc")).toBe(true)
    expect(result.route.rules_fired).toContain("table_aggregate:computed")
    expect(result.route.rules_fired).not.toContain("table_aggregate:not_computed:budget")
    expect(result.items.map((item) => item.citation_id)).toEqual(result.items.map((_, index) => `c${String(index + 1)}`))
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(result.budget_tokens)
    expect(result.tokens_used).toBe(wholeCount(result))
  })

  test("when the matched rows would exceed half of the source budget, only the summary is given and the result is still present", () => {
    const planned = plan({ budgetTokens: 1500 })
    const result = assemble({ plan: planned, hits: [other, ...narrowedHits], computedTables: [option()] })
    expect(computedIn(result).map((item) => item.text)).toEqual([BRIEF])
    expect(result.route.rules_fired).toContain("table_aggregate:computed")
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(1500)
  })

  test("at the smallest budget the summary still fits and comes before other material", () => {
    const planned = plan({ budgetTokens: 500 })
    const docs = Array.from({ length: 6 }, (_, index) => hit(`d${String(index)}`, "预算要在周五之前定下来。".repeat(20)))
    const result = assemble({ plan: planned, hits: [...docs, ...narrowedHits], computedTables: [option()] })
    expect(computedIn(result).map((item) => item.text)).toEqual([BRIEF])
    expect(result.items.filter((item) => item.source === "knowledge")[0]?.text).toBe(BRIEF)
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(500)
    for (const report of result.route.sources) expect(report.used).toBeLessThanOrEqual(report.budget)
  })

  test("with a whole table, the aggregate comes first, the whole table follows, and the table's other chunks are not packed", () => {
    const sheet = ["60 rows, complete table:", "row,date,channel,region,sku,units",
      ...Array.from({ length: 60 }, (_, index) => `${String(index + 2)},2026-10-${String((index % 28) + 1).padStart(2, "0")},Merlion 渠道,新加坡,LH-01-雾白,${String(20 + (index % 70))}`)].join("\n")
    const planned = plan({ budgetTokens: 8000 })
    const result = assemble({
      plan: planned, hits: [...narrowedHits, other], computedTables: [option()],
      wholeSheets: [{ hit: tableHit("tbl-1", sheet), covers: new Set(["chk-tbl-1", "chk-tbl-2"]) }],
    })
    const tables = result.items.filter((item) => item.entry_id === "ent-tbl")
    expect(tables.map((item) => item.text.split("\n")[0])).toEqual([BRIEF.split("\n")[0], "60 rows, complete table:"])
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(8000)
  })

  test("the aggregate's size counts toward the whole-table test: above 85% combined, the table uses the narrowed rows", () => {
    const sheet = (rows: number): string => [`${String(rows)} rows, complete table:`, "row,date,channel,region,sku,units",
      ...Array.from({ length: rows }, (_, index) => `${String(index + 2)},2026-10-${String((index % 28) + 1).padStart(2, "0")},Merlion 渠道,新加坡,LH-01-雾白,${String(20 + (index % 70))}`)].join("\n")
    const whole = { hit: tableHit("tbl-1", sheet(90)), covers: new Set(["chk-tbl-1", "chk-tbl-2"]) }
    // Without the aggregate this 90-row table fits whole.
    const alone = assemble({ hits: [...narrowedHits, other], wholeSheets: [whole] })
    expect(alone.items.some((item) => item.text.startsWith("90 rows, complete table:"))).toBe(true)
    const result = assemble({ hits: [...narrowedHits, other], wholeSheets: [whole], computedTables: [option(40)] })
    expect(computedIn(result)).toHaveLength(1)
    expect(result.items.some((item) => item.text.includes("complete table:"))).toBe(false)
    expect(result.items.filter((item) => item.entry_id === "ent-tbl").length).toBeGreaterThan(1)
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(result.budget_tokens)
  })

  test("when the table's hit chunk is no longer among the hits, no aggregate is given and no trace remains", () => {
    const result = assemble({ hits: [other], computedTables: [option()] })
    expect(computedIn(result)).toEqual([])
    expect(result.items.some((item) => item.entry_id === "ent-tbl")).toBe(false)
    expect(result.route.rules_fired.filter((rule) => rule.startsWith("table_aggregate"))).toEqual([])
  })

  test("when the table's hit chunk is below the relevance floor and in no source, the result is not given on its own", () => {
    const result = assemble({ plan: plan({ tier: "fast" }), hits: [...narrowedHits, { ...other, ftsMatch: true }], computedTables: [option()] })
    expect(result.items.some((item) => item.entry_id === "ent-tbl")).toBe(false)
    expect(computedIn(result)).toEqual([])
    expect(result.route.rules_fired.filter((rule) => rule.startsWith("table_aggregate"))).toEqual([])
  })

  test("when the table is a named file, the aggregate follows it into files", () => {
    const result = assemble({
      plan: plan({ task: "orders.csv 里新加坡一共卖了多少台" }), hits: [...narrowedHits, other], computedTables: [option()],
      namedEntryIds: new Set(["ent-tbl"]), pinnedChunkIds: new Set(["chk-tbl-1", "chk-tbl-2"]), paths: new Map([["ent-tbl", { path: "/agg/orders.csv", underSystemRoot: false } as EntryPath]]),
    })
    const computed = computedIn(result)
    expect(computed).toHaveLength(1)
    expect(computed[0]).toMatchObject({ source: "files", path: "/agg/orders.csv", entry_id: "ent-tbl" })
    expect(result.items.filter((item) => item.source === "files")[0]).toBe(computed[0])
  })

  test("the reasons an aggregate was not computed go into rules_fired unchanged", () => {
    const result = assemble({ hits: [other, ...narrowedHits], computedTableRules: ["table_aggregate:not_computed:ambiguous_measure"] })
    expect(result.route.rules_fired).toContain("table_aggregate:not_computed:ambiguous_measure")
    expect(result.route.rules_fired).not.toContain("table_aggregate:computed")
  })

  test("output is identical when computedTables is not given", () => {
    const hits = [other, ...narrowedHits]
    expect(assemble({ hits, computedTables: [] })).toEqual(assemble({ hits }))
  })

  test("property: for random tables and budgets nothing exceeds its budget, and an aggregate either leads its source or is omitted by budget with the reason", () => {
    const random = seeded(20_261_116)
    for (let round = 0; round < 60; round++) {
      const budgetTokens = 500 + Math.floor(random() * 9_500)
      const planned = plan({ budgetTokens, purpose: randomOf(random, CONTEXT_PURPOSES), capabilities: { agentCaller: random() < 0.5 } })
      const docs = Array.from({ length: Math.floor(random() * 8) }, (_, index) => hit(`d${String(index)}`, "预算要在周五之前定下来。".repeat(1 + Math.floor(random() * 30)), { score: random() }))
      const tables = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, table) => {
        const chunks = Array.from({ length: 1 + Math.floor(random() * 3) }, (_, index) =>
          ({ ...hit(`t${String(table)}`, NARROWED), chunk_id: `chk-t${String(table)}-${String(index)}`, score: random() }))
        const rows = 1 + Math.floor(random() * 120)
        return { chunks, computed: { hit: chunks[0]!, full: `${full(rows)}\ntable ${String(table)}`, brief: `${BRIEF}\ntable ${String(table)}` } }
      })
      const hits = [...tables.flatMap((table) => table.chunks), ...docs].sort(() => random() - 0.5)
      const result = assemble({ plan: planned, hits, computedTables: tables.map((table) => table.computed) })
      expect(countContextTokens(bodyOf(result)), `round ${String(round)}`).toBeLessThanOrEqual(budgetTokens)
      expect(result.tokens_used, `exact round ${String(round)}`).toBe(wholeCount(result))
      for (const report of result.route.sources) expect(report.used, `${report.source} round ${String(round)}`).toBeLessThanOrEqual(report.budget)
      const computed = computedIn(result)
      // Aggregates given lead the knowledge source, at most one per table, in one of the two formats.
      expect(result.items.filter((item) => item.source === "knowledge").slice(0, computed.length), `round ${String(round)}`).toEqual(computed)
      expect(new Set(computed.map((item) => item.entry_id)).size).toBe(computed.length)
      for (const item of computed) {
        const table = tables.find((candidate) => candidate.computed.hit.entry_id === item.entry_id)
        expect([table?.computed.full, table?.computed.brief], `round ${String(round)}`).toContain(item.text)
      }
      expect(result.route.rules_fired.includes("table_aggregate:computed"), `round ${String(round)}`).toBe(computed.length > 0)
      expect(result.route.rules_fired.includes("table_aggregate:not_computed:budget"), `round ${String(round)}`).toBe(computed.length < tables.length)
      expect(result.items.map((item) => item.citation_id)).toEqual(result.items.map((_, index) => `c${String(index + 1)}`))
    }
  })
})

describe("property: within budget", () => {
  const SENTENCE = ["预算要在周五之前定下来。", "The roadmap slips by a quarter.", "第三季度的收入低于预期，", "`const total = sum(values)`。", "表格第二行是备用金；", "😀 note. "]

  function paragraph(random: () => number): string {
    const length = Math.floor(random() * random() * 40) + 1
    return Array.from({ length }, () => randomOf(random, SENTENCE)).join("")
  }

  function randomHits(random: () => number, label: string, count: number): ChunkHit[] {
    return Array.from({ length: count }, (_, index) => {
      const id = `${label}${String(index)}`
      const text = paragraph(random)
      const spaceId = `col-${String(Math.floor(random() * 80))}-${"x".repeat(Math.floor(random() * 40))}`
      return hit(id, text, { score: random(), space_id: spaceId, ftsMatch: random() < 0.5, title: `标题`.repeat(Math.floor(random() * 30)) })
    })
  }

  test("random corpus, budgets and weights: the response and every source stay within budget, counts add up and citations are consecutive", () => {
    const random = seeded(8_081_106)
    // Its own sequence, so the rounds above draw what they drew before task memories existed.
    const taskRandom = seeded(1_206)
    for (let round = 0; round < 60; round++) {
      const budgetTokens = random() < 0.25 ? 500 : 500 + Math.floor(random() * 15_500)
      const planned = plan({
        purpose: randomOf(random, CONTEXT_PURPOSES), tier: randomOf(random, CONTEXT_TIERS), budgetTokens,
        capabilities: { agentCaller: random() < 0.5 },
        ...(random() < 0.4 ? { weights: Object.fromEntries(CONTEXT_SOURCES.filter(() => random() < 0.5).map((source) => [source, random() < 0.2 ? 0 : random()])) } : {}),
      })
      const task = randomHits(random, "t", Math.floor(random() * 14))
      const named = randomHits(random, "n", Math.floor(random() * 4))
      const changed = randomHits(random, "c", Math.floor(random() * 4))
      const skills = randomHits(random, "s", Math.floor(random() * 6))
      const hits = [...task, ...named, ...changed, ...skills]
      const paths = new Map<string, EntryPath>(named.map((value) => [value.entry_id, {
        path: `/${"目录/".repeat(Math.floor(random() * 60))}file.md`, underSystemRoot: false,
      }]))
      // `fuseMemoryContext` has already trimmed the view to the memory base budget, so it cannot exceed the budget
      // here.
      const sections = random() < 0.5 || countContextTokens(JSON.stringify([SECTION])) > planned.budgets.memory ? [] : [SECTION]
      const input: Partial<AssembleInput> = {
        plan: planned, hits, paths,
        taskChunkIds: new Set(task.map((value) => value.chunk_id)),
        pinnedChunkIds: new Set([...named, ...changed].map((value) => value.chunk_id)),
        namedEntryIds: new Set(named.map((value) => value.entry_id)),
        changes: new Map(changed.map((value) => [value.entry_id, { op: "update", at: "2026-11-06T00:00:00.000000Z" }])),
        skills: new Map(skills.map((value) => [value.chunk_id, { name: value.entry_id, description: paragraph(random).slice(0, 240) }])),
        rerankApplied: random() < 0.7,
        floorRemoved: Math.floor(random() * 5),
        memoryView: random() < 0.2 ? undefined : { sections, etag: "mv1.abc", unchanged: random() < 0.3 },
        partial: random() < 0.2,
        ...(taskRandom() < 0.4 ? {} : { taskMemory: { sections: TASK_SECTIONS.slice(0, Math.floor(taskRandom() * 7)), lexicalOnly: taskRandom() < 0.3 } }),
      }
      const result = assemble(input)
      const body = bodyOf(result)
      expect(countContextTokens(body), `round ${String(round)}`).toBeLessThanOrEqual(budgetTokens)
      expect(result.tokens_used + result.route.unused_tokens).toBe(budgetTokens)
      expect(result.route.sources.reduce((sum, report) => sum + report.used, 0)).toBeLessThanOrEqual(budgetTokens)
      expect(result.tokens_used, `exact round ${String(round)}`).toBe(wholeCount(result))
      for (const report of result.route.sources) {
        expect(report.used, `${report.source} round ${String(round)}`).toBeLessThanOrEqual(report.budget)
        expect(report.picked).toBe(result.items.filter((item) => item.source === report.source).length)
        const mine = result.items.filter((item) => item.source === report.source)
        const view = report.source === "memory" && result.memory_view !== undefined ? countContextTokens(JSON.stringify(result.memory_view.sections)) : 0
        const forTask = report.source === "memory" && result.memory_for_task !== undefined ? countContextTokens(JSON.stringify(result.memory_for_task.sections)) : 0
        expect(report.used, `exact ${report.source} round ${String(round)}`).toBe((mine.length === 0 ? 0 : countContextTokens(JSON.stringify(mine))) + view + forTask)
      }
      expect(result.items.map((item) => item.citation_id)).toEqual(result.items.map((_, index) => `c${String(index + 1)}`))
      expect(result.omitted.count).toBe(result.route.sources.reduce((sum, report) => sum + report.omitted, 0))
      expect(result.scope_used.space_ids).toEqual([...new Set(result.items.flatMap((item) => item.space_id ?? []))].toSorted())
      expect(result.items.every((item) => planned.sources.has(item.source))).toBe(true)
    }
  })

  test("with many Spaces the final check drops items and the response stays within budget", () => {
    const hits = Array.from({ length: 64 }, (_, index) => hit(String(index), "预算要在周五之前定下来。", { space_id: `col-${String(index)}-${"y".repeat(200)}` }))
    const result = assemble({ hits, plan: plan({ budgetTokens: 900 }) })
    expect(countContextTokens(bodyOf(result))).toBeLessThanOrEqual(900)
    expect(result.items.length).toBeLessThan(64)
  })
})

describe("metering by the compact text (render: compact)", () => {
  const turns = (seed: string): string => Array.from({ length: 12 }, (_, index) => `[2023-05-08 (Mon) 13:56] Priya: ${seed} 第 ${String(index)} 句，预算要在周五之前定下来。`).join("\n\n")
  const TURNS = turns("")

  test("the same budget holds at least as many items as JSON metering, the text stays within budget, and tokens_used is the token count of that text", () => {
    const hits = Array.from({ length: 30 }, (_, index) => hit(String(index), turns(`条目 ${String(index)}`), { score: 1 - index / 100 }))
    const json = assemble({ hits, plan: plan({ budgetTokens: 2000 }) })
    const compact = assemble({ hits, plan: plan({ budgetTokens: 2000, metering: "compact" }) })
    expect(compact.items.length).toBeGreaterThan(json.items.length)
    const text = renderCompactContext(compact)
    expect(compact.tokens_used).toBe(countContextTokens(text))
    expect(compact.tokens_used).toBeLessThanOrEqual(2000)
    expect(compact.tokens_used + compact.route.unused_tokens).toBe(2000)
    expect(compact.route.rules_fired).toContain("budget:metered_on_compact_text")
    // The items packed under JSON metering are all in the compact pack too, in the same order.
    expect(compact.items.slice(0, json.items.length).map((item) => item.entry_id)).toEqual(json.items.map((item) => item.entry_id))
  })

  test("output is identical without metering", () => {
    const hits = Array.from({ length: 8 }, (_, index) => hit(String(index), turns(`条目 ${String(index)}`)))
    expect(assemble({ hits, plan: plan({ budgetTokens: 2000, metering: "json" }) })).toEqual(assemble({ hits, plan: plan({ budgetTokens: 2000 }) }))
  })

  test("property: for random corpus, budgets and sources, the compact text stays within budget and each source within its share", () => {
    const random = seeded(1_117)
    const taskRandom = seeded(1_206)
    for (let round = 0; round < 40; round++) {
      const budgetTokens = random() < 0.25 ? 500 : 500 + Math.floor(random() * 7_500)
      const planned = plan({ budgetTokens, metering: "compact", purpose: randomOf(random, CONTEXT_PURPOSES), capabilities: { agentCaller: random() < 0.5 } })
      const count = Math.floor(random() * 20)
      const hits = Array.from({ length: count }, (_, index) => hit(`r${String(index)}`, turns(`r${String(index)}`).slice(0, 40 + Math.floor(random() * TURNS.length)), {
        score: random(), title: "标题".repeat(Math.floor(random() * 20)),
      }))
      const result = assemble({
        hits, plan: planned, memoryView: random() < 0.5 ? undefined : { sections: [SECTION], etag: "mv1.abc", unchanged: false },
        ...(taskRandom() < 0.4 ? {} : { taskMemory: { sections: TASK_SECTIONS.slice(0, Math.floor(taskRandom() * 7)), lexicalOnly: false } }),
      })
      expect(countContextTokens(renderCompactContext(result)), `round ${String(round)}`).toBeLessThanOrEqual(budgetTokens)
      expect(result.tokens_used).toBe(countContextTokens(renderCompactContext(result)))
      for (const report of result.route.sources) expect(report.used, `${report.source} round ${String(round)}`).toBeLessThanOrEqual(report.budget)
      expect(result.items.map((item) => item.citation_id)).toEqual(result.items.map((_, index) => `c${String(index + 1)}`))
    }
  })
})

// A small budget metered as JSON (the MCP `mira.context` tool's minimum is 500) leaves the knowledge source about 180
// tokens, so the 40 % single-entry share is about 70: less than one item's envelope. The source used to come back
// empty (`budget_too_small`) although its best candidate fitted the source's cap.
describe("small budgets (MIRABASE_CONTEXT_ENTRY_SHARE_LIFT)", () => {
  // Shaped like stored conversations: real id lengths, a title, a time on every message line.
  const conversation = (id: string, text: string, score: number): ChunkHit => ({
    ...hit(id, text, { score }), entry_id: `ent_${id.padEnd(16, "0")}`, version_id: `ver_${id.padEnd(16, "0")}`, space_id: "col_0123456789abcdef",
    title: `Conversation session-${id}`,
  })
  const candidates = [
    conversation("a", "[message time unknown] user: I'm Alex. I'm vegetarian and I have a peanut allergy.\n\n[message time unknown] assistant: Got it, no meat and no peanuts.", 0.95),
    conversation("b", "[message time unknown] user: My sister Maya's birthday is on 3 December; she loves Italian food.", 0.6),
  ]

  test("a source whose cap holds one item is not empty: the best candidate, trimmed to whole sentences, within the cap", () => {
    const result = assemble({ plan: plan({ budgetTokens: 500 }), hits: candidates, entryShareLift: true })
    const knowledge = result.route.sources.find((source) => source.source === "knowledge")
    expect(result.items.length).toBeGreaterThan(0)
    expect(result.items[0]?.entry_id).toBe("ent_a000000000000000")
    expect(knowledge?.why).not.toBe("budget_too_small")
    expect(knowledge?.used).toBeLessThanOrEqual(knowledge?.budget ?? 0)
    expect(result.route.rules_fired).toContain("budget:entry_share_lifted:knowledge")
    expect(wholeCount(result)).toBe(result.tokens_used)
    expect(result.tokens_used).toBeLessThanOrEqual(500)
    DeveloperContextResponseSchema.parse({ pack_id: PACK_ID, ...result })
  })

  test("switch off (the default): the source stays empty as before the fix, and no rule fires", () => {
    for (const lift of [undefined, false]) {
      const result = assemble({ plan: plan({ budgetTokens: 500 }), hits: candidates, ...(lift === undefined ? {} : { entryShareLift: lift }) })
      const knowledge = result.route.sources.find((source) => source.source === "knowledge")
      expect(result.items).toEqual([])
      expect(knowledge?.why).toBe("budget_too_small")
      expect(result.route.rules_fired.some((rule) => rule.startsWith("budget:entry_share_lifted"))).toBe(false)
    }
  })

  test("switch off or on: the same pack whenever an item fits under the share", () => {
    for (let budget = 1000; budget <= 4000; budget += 500) {
      const off = assemble({ plan: plan({ budgetTokens: budget }), hits: candidates })
      const on = assemble({ plan: plan({ budgetTokens: budget }), hits: candidates, entryShareLift: true })
      expect(on.items, `budget ${budget}`).toEqual(off.items)
      expect(on.route, `budget ${budget}`).toEqual(off.route)
    }
  })

  test("nothing changes when an item fits under the share", () => {
    const result = assemble({ plan: plan({ budgetTokens: 4000 }), hits: candidates, entryShareLift: true })
    expect(result.items.map((item) => item.entry_id)).toEqual(["ent_a000000000000000", "ent_b000000000000000"])
    expect(result.route.rules_fired.some((rule) => rule.startsWith("budget:entry_share_lifted"))).toBe(false)
  })

  test("property: at every budget from 500 up, a pack with candidates has at least one item and stays within budget", () => {
    for (let budget = 500; budget <= 1200; budget += 50) {
      const result = assemble({ plan: plan({ budgetTokens: budget }), hits: candidates, entryShareLift: true })
      expect(result.items.length, `budget ${budget}`).toBeGreaterThan(0)
      expect(result.tokens_used, `budget ${budget}`).toBeLessThanOrEqual(budget)
      for (const source of result.route.sources) expect(source.used, `${source.source} at ${budget}`).toBeLessThanOrEqual(source.budget)
    }
  })
})

describe("per-entry share when the task's hits concentrate in one entry", () => {
  // A long Chinese text: each chunk is about a thousand tokens, so 40 % of the knowledge source holds one chunk.
  const chunk = (seq: number, marker: string, score: number): ChunkHit => {
    const text = `${"他走进院子，看见那棵老槐树还在，树下的石凳上落满了叶子。".repeat(30)}${marker}`
    return { ...hit(`doc-${String(seq)}`, text, { score, seq }), entry_id: "ent-doc", version_id: "ver-doc", title: "故事.txt",
      context: { content: text, meta: {}, currentVersionId: "ver-doc", supersededBy: null, canonicalUrl: null, folderIds: [], grantId: null } }
  }
  const other = (score: number): ChunkHit => hit("other", "另一份文件：仓库的钥匙在前台。", { score })
  const docText = (result: ReturnType<typeof assemble>): string => result.items.filter((item) => item.entry_id === "ent-doc").map((item) => item.text).join("\n")
  const RULE = "budget:entry_share_concentrated:knowledge"

  test("concentratedEntry: the entry of the leading hits, or the only one; undefined when another entry competes", () => {
    const of = (...entries: string[]) => entries.map((entry, index) => ({ entry_id: entry, chunk_id: `c${String(index)}` }))
    expect(CONCENTRATED_HITS).toBe(3)
    expect(concentratedEntry(of("a", "a", "a", "b"))).toBe("a")
    expect(concentratedEntry(of("a", "a"))).toBe("a")
    expect(concentratedEntry(of("a", "b", "a", "a"))).toBeUndefined()
    expect(concentratedEntry(of("a", "a", "b"))).toBeUndefined()
    expect(concentratedEntry([])).toBeUndefined()
  })

  test("the entry holding the best hits uses the budget the share left unclaimed: its second-ranked chunk is packed", () => {
    const hits = [chunk(1, "【第一块】", 0.9), chunk(5, "【第二块】", 0.8), chunk(9, "【第三块】", 0.7), other(0.3)]
    const result = assemble({ plan: plan({ budgetTokens: 4000 }), hits })
    expect(docText(result)).toContain("【第一块】")
    expect(docText(result)).toContain("【第二块】")
    expect(result.route.rules_fired).toContain(RULE)
    // The other entry keeps its place.
    expect(result.items.some((item) => item.entry_id === "ent-other")).toBe(true)
    expect(result.tokens_used).toBeLessThanOrEqual(4000)
    expect(wholeCount(result)).toBe(result.tokens_used)
    for (const source of result.route.sources) expect(source.used).toBeLessThanOrEqual(source.budget)
    DeveloperContextResponseSchema.parse({ pack_id: PACK_ID, ...result })
  })

  test("when another entry competes among the leading hits the 40 % share holds and no rule fires", () => {
    const hits = [chunk(1, "【第一块】", 0.9), other(0.85), chunk(5, "【第二块】", 0.8), chunk(9, "【第三块】", 0.7)]
    const result = assemble({ plan: plan({ budgetTokens: 4000 }), hits })
    const knowledge = result.route.sources.find((source) => source.source === "knowledge")
    expect(docText(result)).not.toContain("【第二块】")
    expect(result.route.rules_fired).not.toContain(RULE)
    const docTokens = countContextTokens(JSON.stringify(result.items.filter((item) => item.entry_id === "ent-doc")))
    expect(docTokens).toBeLessThanOrEqual(Math.ceil((knowledge?.budget ?? 0) * 0.4) + 200)
  })

  test("nothing changes when the leading entry fits under its share", () => {
    const short = [hit("s1", "短文。答案在这里。", { score: 0.9 }), { ...hit("s2", "短文的另一段。", { score: 0.8 }), entry_id: "ent-s1", version_id: "ver-s1" }]
    const result = assemble({ plan: plan({ budgetTokens: 4000 }), hits: short })
    expect(result.route.rules_fired).not.toContain(RULE)
  })

  test("property: for random long documents and budgets the pack and every source stay within budget", () => {
    const random = seeded(17)
    for (let round = 0; round < 40; round++) {
      const budget = 800 + Math.floor(random() * 6000)
      const count = 1 + Math.floor(random() * 5)
      const hits = [
        ...Array.from({ length: count }, (_, index) => chunk(index * 3, `【块${String(index)}】`, 0.9 - index * 0.05)),
        ...(random() < 0.5 ? [other(0.2)] : []),
      ]
      for (const metering of [undefined, "compact"] as const) {
        const result = assemble({ plan: plan({ budgetTokens: budget, ...(metering === undefined ? {} : { metering }) }), hits })
        expect(result.tokens_used, `budget ${String(budget)}`).toBeLessThanOrEqual(budget)
        for (const source of result.route.sources) expect(source.used, `${source.source} at ${String(budget)}`).toBeLessThanOrEqual(source.budget)
      }
    }
  })
})
