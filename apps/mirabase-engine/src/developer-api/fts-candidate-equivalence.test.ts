import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"

import { bindDbToScope } from "@mirabase/database"

import { withEngineTenant, type Engine } from "../engine.js"
import { enableLexicalIndex } from "../ops/lexical-index.js"
import { processUntilIdle } from "../ingest.js"
import { ftsCandidates, type CandidateRef } from "../recall/recall-candidates.js"
import type { CandidateFilter } from "../recall/recall-scope.js"
import type { PreviewLimit } from "../recall/preview-limits.js"
import { openReadWorld, send, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// 迁移 0128：词面候选先经 `mirabase_fts_candidate_ids`（`chunk_lexemes` 上按租户和 Space 分键的 GIN）取块 id，再连回
// `chunks`。这里钉住“结果一个字不变”：同一个库、同一批请求，生产语句和 0128 之前的语句（`ftsBranchByScan`，只在测试里
// 调）各跑一遍，响应逐字段相同：命中、次序、分数、解释里的名次和词项。语料让每一条读判据都真的在筛东西：读范围
// （`/team` 之外的 `/hr`）、标签范围的 Key、别的 Agent 的私有记忆、进了废纸篓的、正在彻底删除的、写了还没处理的、
// 被新版本换下的旧正文。读得到整个 Space 的调用方经索引（正文按 id 取，记忆另走一臂）；读范围、标签范围、分享预览
// 的调用方不经索引，发出的就是原语句。
//
// 旁表在这里由真实的写入路径经触发器维护（没有人手写它）。读的页数只跟调用方读得到的数据走、各臂的覆盖、
// 隔离矩阵在 `migrations/chunk-lexemes-migration.test.ts`。

const lexicalSource = vi.hoisted(() => ({ current: "index" as "index" | "scan", calls: { index: 0, scan: 0 } }))

vi.mock("../recall/recall-candidates.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../recall/recall-candidates.js")>()
  const ftsBranch: typeof original.ftsBranch = (engine, ...rest) => {
    lexicalSource.calls[lexicalSource.current] += 1
    // 引擎的开关默认关：经索引的那一边把 `MIRABASE_LEXICAL_INDEX` 打开再调生产入口。
    return lexicalSource.current === "scan" ? original.ftsBranchByScan(engine, ...rest)
      : original.ftsBranch({ db: engine.db, env: { ...engine.env, MIRABASE_LEXICAL_INDEX: "on" } }, ...rest)
  }
  return { ...original, ftsBranch }
})

type Json = Record<string, unknown>

async function ok<T = Json>(pending: Response | Promise<Response>, expected = 200): Promise<T> {
  const response = await pending
  const text = await response.clone().text()
  if (response.status !== expected) throw new Error(`expected ${String(expected)}, got ${String(response.status)}: ${text}`)
  return await response.json() as T
}

/** 每次请求都不同的字段（轨迹号、包号、耗时；上下文包的 token 总数随包号的长短差几个）；其余的逐字比。 */
const VOLATILE = /^(trace_id|pack_id|request_id|expires_at|created_at|tokens_used|unused_tokens)$|_ms$/u

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !VOLATILE.test(key)).map(([key, inner]) => [key, stable(inner)]))
}

const LONG = Array.from({ length: 400 }, (_, index) => `paragraph ${String(index)} about turbine maintenance schedule and gearbox inspection kestrel${String(index % 7)}.`).join("\n\n")

const QUERIES = [
  "turbine maintenance schedule",
  "gearbox",
  "kestrel3",
  "\"gearbox inspection\"",
  "what is the turbine schedule and who owns the budget",
  "预算 审批 流程",
  "季度预算审批流程是什么",
  "zebrafishmerger",
  "ospreyvendorswitch",
  "narwhalite quokkafish zebracorn",
  "trashedonlyword",
  "purgingonlyword",
  "pendingonlyword",
  "supersededonlyword",
  "replacementword budget",
  "nothingmatchesthisqueryatall",
  "MX4821 serial",
  "the of and",
] as const

/** 只在某一类内容的正文里出现的片段（查询词本身会被回显，所以不拿单个词判）。 */
const PROBES = ["zebrafishmerger zebrafishmerger", "decision 0", "notes for alice", "notes without labels", "notes for bob", "trashedonlyword turbine", "purgingonlyword turbine"] as const

describe("0128：词面候选经旁表的索引取与原来那条语句的结果逐字相同", () => {
  let world: ReadWorld
  let engine: Engine
  let bobToken = ""
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    world = await openReadWorld()
    engine = withEngineTenant(world.fixture.engine, TREE_TENANT)
    // 旁表在迁移之后是关着的（没有触发器）：先打开，下面的写入才经触发器写键。
    await enableLexicalIndex(bindDbToScope(world.fixture.engine.db, { kind: "all", reason: "fts-equivalence" }))
    const write = async (path: string, body: string): Promise<void> => { ids[path] = (await world.files.write(path, body)).entry.id }
    await write("/team/turbine.md", LONG)
    await write("/team/budget.md", "季度预算审批流程：部门提交预算，财务复核，总经理审批。 The budget owner is Dana. Serial MX4821.")
    await write("/team/notes.md", "turbine schedule notes. gearbox inspection every quarter. zebrafishmerger mentioned once. ospreyvendorswitch mentioned once.")
    await write("/team/replaced.md", "supersededonlyword old body about budget")
    await write("/team/trashed.md", "trashedonlyword turbine maintenance schedule gearbox")
    await write("/team/purging.md", "purgingonlyword turbine maintenance schedule gearbox")
    for (let index = 0; index < 3; index += 1) {
      await write(`/hr/plan-${String(index)}.md`, `zebrafishmerger zebrafishmerger turbine maintenance schedule plan ${String(index)} 预算审批流程`)
    }
    // 别的 Agent 读不到的私有记忆，和一条项目记忆。
    for (let index = 0; index < 3; index += 1) {
      await ok(send(world, "POST", "/v2/memories", {
        scope: "agent", space_id: TREE_SPACE, kind: "decision", text: `ospreyvendorswitch ospreyvendorswitch gearbox decision ${String(index)}`,
      }, world.agent.token), 201)
    }
    await ok(send(world, "POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text: "project decision about turbine budget" }), 201)
    // 带标签的三条和不带标签的一条：给标签范围的 Key 用。
    const ingest = (text: string, metadata?: Json) => ok(send(world, "POST", `/v2/spaces/${TREE_SPACE}/ingest`, { kind: "text", text, ...(metadata === undefined ? {} : { metadata }) }), 202)
    await ingest("zebracorn turbine notes for bob", { customer: "bob" })
    await ingest("quokkafish turbine notes for alice", { customer: "alice" })
    await ingest("narwhalite turbine notes shared", { customer: "shared" })
    await ingest("walrusoid turbine notes without labels")
    await processUntilIdle(world.fixture.engine)

    const issued = await ok<{ token: string }>(send(world, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "bob-scope", metadata_scope: { customer: ["bob", "shared"] },
      grant_capabilities: ["knowledge:read", "knowledge:answer"],
    }), 201)
    bobToken = issued.token

    // 进了废纸篓的；请求了彻底删除、清理任务还没跑的。
    expect((await world.files.remove("/team/trashed.md")).status).toBeLessThan(300)
    expect((await world.files.remove("/team/purging.md")).status).toBeLessThan(300)
    await ok(send(world, "POST", `/v2/entries/${ids["/team/purging.md"] ?? ""}/purge`, {}), 202)
    // 写了还没处理的：一个新文件，和一个已有文件的新版本（现行版本还是旧正文）。
    await write("/team/pending.md", "pendingonlyword turbine maintenance")
    await world.files.write("/team/replaced.md", "replacementword new body about budget")
  }, 240_000)

  afterAll(async () => { await world.fixture.close() })

  const states = async (): Promise<Record<string, unknown>> => Object.fromEntries((await world.fixture.admin.query<{
    id: string; deleted: boolean; deletion_mode: string | null; current: string | null; latest: string | null
  }>(
    "SELECT id, deleted, deletion_mode, current_version_id AS current, latest_version_id AS latest FROM entries WHERE id = ANY($1::text[])",
    [Object.values(ids)],
  )).rows.map((row) => [row.id, row]))

  test("语料里每一种状态都在：废纸篓、彻底删除中、没处理的新文件、现行版本落后于最新版本", async () => {
    const rows = await states()
    expect(rows[ids["/team/trashed.md"] ?? ""]).toMatchObject({ deleted: true })
    expect(rows[ids["/team/purging.md"] ?? ""]).toMatchObject({ deleted: true, deletion_mode: "purge" })
    expect(rows[ids["/team/pending.md"] ?? ""]).toMatchObject({ deleted: false, current: null })
    const replaced = rows[ids["/team/replaced.md"] ?? ""] as { current: string | null; latest: string | null }
    expect(replaced.current).not.toBeNull()
    expect(replaced.latest).not.toBe(replaced.current)
  })

  const callers = (): readonly (readonly [string, string])[] => [
    ["owner", world.admin.token], ["read-root member", world.carol.token], ["read-root agent", world.agent.token], ["metadata-scope key", bobToken],
  ]
  const REQUESTS: readonly (readonly [string, string, Json])[] = [
    ["search fast", "/v2/retrieval/search", { tier: "fast", explain: true }],
    ["search default", "/v2/retrieval/search", {}],
    ["search no rerank, memory", "/v2/retrieval/search", { rerank: false, include: ["memory"], explain: true }],
    ["search metadata filter", "/v2/retrieval/search", { tier: "fast", filter: { metadata: { customer: "shared" } } }],
    ["search path filter", "/v2/retrieval/search", { tier: "fast", filter: { path: "/team" } }],
    ["context fast", "/v2/retrieval/context", { tier: "fast", explain: true }],
  ]

  test("四种调用方 × 六种请求 × 十八个查询：两条语句下响应逐字段相同，而且两边都真的跑了词面分支", async () => {
    const before = { ...lexicalSource.calls }
    let compared = 0
    let withHits = 0
    const seenByCaller = new Map<string, Set<string>>()
    for (const [caller, token] of callers()) {
      for (const [label, path, extra] of REQUESTS) {
        for (const query of QUERIES) {
          const body = path.endsWith("/context") ? { task: query, ...extra } : { query, ...extra }
          const run = async (source: "index" | "scan"): Promise<{ status: number; body: unknown }> => {
            lexicalSource.current = source
            const response = await send(world, "POST", path, body, token)
            return { status: response.status, body: stable(await response.json()) }
          }
          const viaScan = await run("scan")
          const viaIndex = await run("index")
          expect(viaIndex, `${caller} / ${label} / ${query}`).toEqual(viaScan)
          compared += 1
          const text = JSON.stringify(viaIndex.body)
          if (viaIndex.status === 200 && /"(data|items)":\[\{/u.test(text)) withHits += 1
          const seen = seenByCaller.get(caller) ?? new Set<string>()
          for (const word of PROBES) {
            if (text.includes(word)) seen.add(word)
          }
          seenByCaller.set(caller, seen)
        }
      }
    }
    lexicalSource.current = "index"
    expect(compared).toBe(4 * REQUESTS.length * QUERIES.length)
    // 不是两边都空：大半请求有命中。
    expect(withHits).toBeGreaterThan(compared / 3)
    expect(lexicalSource.calls.index - before.index).toBeGreaterThan(compared / 2)
    expect(lexicalSource.calls.scan - before.scan).toBe(lexicalSource.calls.index - before.index)
    // 判据确实在筛：读范围里的两个调用方看不到 `/hr`，标签范围的 Key 看不到 alice 的和没标签的，
    // 谁都看不到废纸篓里的和彻底删除中的；主人看得到 `/hr`。
    expect([...(seenByCaller.get("owner") ?? [])]).toContain("zebrafishmerger zebrafishmerger")
    for (const caller of ["read-root member", "read-root agent", "metadata-scope key"]) {
      expect([...(seenByCaller.get(caller) ?? [])], caller).not.toContain("zebrafishmerger zebrafishmerger")
    }
    expect([...(seenByCaller.get("read-root member") ?? [])]).not.toContain("decision 0")
    expect([...(seenByCaller.get("metadata-scope key") ?? [])]).toContain("notes for bob")
    expect([...(seenByCaller.get("owner") ?? [])]).toContain("notes for alice")
    expect([...(seenByCaller.get("read-root agent") ?? [])]).toContain("decision 0")
    expect([...(seenByCaller.get("metadata-scope key") ?? [])]).not.toContain("notes for alice")
    expect([...(seenByCaller.get("metadata-scope key") ?? [])]).not.toContain("notes without labels")
    for (const [caller] of callers()) {
      expect([...(seenByCaller.get(caller) ?? [])], caller).not.toContain("trashedonlyword turbine")
      expect([...(seenByCaller.get(caller) ?? [])], caller).not.toContain("purgingonlyword turbine")
    }
  }, 600_000)

  /** 一次调用的全部可见结果：候选（id、条目、分数、两个标记）和解释回调收到的东西。 */
  async function candidates(source: "index" | "scan", query: string, filter: CandidateFilter, limit: number, options: {
    readonly context?: string; readonly contentTermsOnly?: boolean; readonly previewLimits?: readonly PreviewLimit[]
    readonly asOf?: string
  } = {}): Promise<{ readonly refs: readonly CandidateRef[]; readonly lexical: readonly unknown[] }> {
    const lexical: unknown[] = []
    const refs = await ftsCandidates(
      source, engine.db, query, filter, limit, options.context,
      options.asOf === undefined ? undefined : { asOf: options.asOf },
      options.contentTermsOnly ?? false, undefined,
      (chunkId, matched, strength) => { lexical.push([chunkId, matched, strength]) },
      undefined, options.previewLimits,
    )
    return { refs, lexical }
  }

  test("语句一层：各种 scope、上限、历史时刻、分享预览前缀下，候选的 id、次序、分数、标记和命中词项逐行相同", async () => {
    const tenant: CandidateFilter = { tenant: TREE_TENANT, tiers: ["knowledge"] }
    const spaced: CandidateFilter = { ...tenant, libraries: { ids: [TREE_SPACE], includeUncollected: false } }
    const turbine = ids["/team/turbine.md"] ?? ""
    const version = (await world.fixture.admin.query<{ v: string }>("SELECT current_version_id AS v FROM entries WHERE id = $1", [turbine])).rows[0]?.v ?? ""
    const preview: readonly PreviewLimit[] = [{ entry_id: turbine, version_id: version, text_byte_end: 2000 }]
    const filters: readonly (readonly [string, CandidateFilter])[] = [
      ["tenant", tenant],
      ["memory tier too", { tenant: TREE_TENANT, tiers: ["knowledge", "memory"] }],
      // 点名了 Space 的读取走索引；上下两组（没点名 Space、点名了条目、一个 Space 都没有）发出的就是原语句。
      ["one space", spaced],
      ["one space and one that does not exist", { ...tenant, libraries: { ids: [TREE_SPACE, "col_does_not_exist"], includeUncollected: false } }],
      ["one space, memory tier too", { ...spaced, tiers: ["knowledge", "memory"] }],
      ["one space, labels", { ...spaced, labels: [["customer=bob", "customer=shared"]] }],
      ["one space, source type", { ...spaced, sourceTypes: ["file"] }],
      ["one space, uncollected too", { ...tenant, libraries: { ids: [TREE_SPACE], includeUncollected: true } }],
      ["no space", { ...tenant, libraries: { ids: [], includeUncollected: false } }],
      ["two entries", { ...tenant, entryIds: [turbine, ids["/team/notes.md"] ?? ""] }],
      ["labels", { ...tenant, labels: [["customer=bob", "customer=shared"]] }],
      ["source type", { ...tenant, sourceTypes: ["file"] }],
      ["other tenant", { tenant: "tenant-that-does-not-exist", tiers: ["knowledge"] }],
    ]
    let compared = 0
    let nonEmpty = 0
    for (const [label, filter] of filters) {
      for (const query of QUERIES) {
        for (const limit of [1, 3, 24, 500]) {
          const viaScan = await candidates("scan", query, filter, limit)
          const viaIndex = await candidates("index", query, filter, limit)
          expect(viaIndex, `${label} / ${query} / ${String(limit)}`).toEqual(viaScan)
          compared += 1
          if (viaIndex.refs.length > 0) nonEmpty += 1
        }
      }
    }
    for (const query of QUERIES) {
      for (const options of [
        { contentTermsOnly: true }, { context: "earlier we talked about the gearbox budget" },
        { asOf: new Date().toISOString() }, { asOf: "2000-01-01T00:00:00Z" }, { previewLimits: preview }, { previewLimits: [] },
      ]) {
        const viaScan = await candidates("scan", query, spaced, 200, options)
        const viaIndex = await candidates("index", query, spaced, 200, options)
        expect(viaIndex, `${JSON.stringify(Object.keys(options))} / ${query}`).toEqual(viaScan)
        compared += 1
        if (viaIndex.refs.length > 0) nonEmpty += 1
      }
    }
    expect(compared).toBe(filters.length * QUERIES.length * 4 + QUERIES.length * 6)
    expect(nonEmpty).toBeGreaterThan(compared / 5)

    // 判据确实在筛，而不是两边恰好都空。
    const all = await candidates("index", "turbine maintenance schedule", spaced, 500)
    const entriesHit = new Set(all.refs.map((ref) => ref.entryId))
    expect(all.refs.length).toBeGreaterThan(20)
    expect(entriesHit.has(turbine)).toBe(true)
    expect(entriesHit.has(ids["/hr/plan-0.md"] ?? "")).toBe(true)
    expect(entriesHit.has(ids["/team/trashed.md"] ?? "")).toBe(false)
    expect(entriesHit.has(ids["/team/purging.md"] ?? "")).toBe(false)
    expect(entriesHit.has(ids["/team/pending.md"] ?? "")).toBe(false)
    // 被新版本换下的旧正文还是现行版本（新版本没处理），新正文搜不到。
    expect((await candidates("index", "supersededonlyword", spaced, 10)).refs.map((ref) => ref.entryId)).toEqual([ids["/team/replaced.md"]])
    expect((await candidates("index", "replacementword", spaced, 10)).refs).toEqual([])
    // 别的租户：一行都没有。
    expect((await candidates("index", "turbine", { tenant: "tenant-that-does-not-exist", tiers: ["knowledge"] }, 500)).refs).toEqual([])
    // 分享预览：只有落在前 2000 字节里的块，而且只有那一个条目。
    const previewed = await candidates("index", "turbine maintenance schedule", spaced, 500, { previewLimits: preview })
    expect(previewed.refs.length).toBeGreaterThan(0)
    expect(previewed.refs.length).toBeLessThan(all.refs.filter((ref) => ref.entryId === turbine).length)
    expect(new Set(previewed.refs.map((ref) => ref.entryId))).toEqual(new Set([turbine]))
    const ends = (await world.fixture.admin.query<{ id: string; char_end: number }>(
      "SELECT id, char_end FROM chunks WHERE id = ANY($1::text[])", [previewed.refs.map((ref) => ref.chunkId)])).rows
    expect(ends.every((row) => row.char_end <= 2000)).toBe(true)
    expect((await candidates("index", "turbine", spaced, 500, { previewLimits: [] })).refs).toEqual([])
  }, 300_000)
})
