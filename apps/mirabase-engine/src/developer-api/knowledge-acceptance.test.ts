import { appendFileSync } from "node:fs"

import { afterAll, beforeAll, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor, InsightProvider, InsightResult } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Acceptance of the knowledge layer, phase 1, on one mixed corpus
// written through the real routes: every readable document has a summary, short ones included; CSV headers
// and column types are read; every quote the evidence view places is the text of the cited version at that place; copies
// count as one source. The summarizer and the distiller are local stand-ins that are counted, so the numbers say what
// the pipeline and the reads do with a model's output, not how good a model is. The leakage, cost and scale criteria
// are in `knowledge-map.test.ts` and `knowledge-map-scale.test.ts`.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS: "0",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_KNOWLEDGE_MAP: "on",
}
const SPACE = `/v2/spaces/${TREE_SPACE}`
const ITEMS = `${SPACE}/knowledge/items`
const MODEL_SUMMARY = "A summary written by the model."

type Json = Record<string, unknown>

function report(name: string, value: unknown): void {
  const file = process.env["MIRABASE_KNOWLEDGE_REPORT"]
  if (file !== undefined && file !== "") appendFileSync(file, `${JSON.stringify({ name, value })}\n`)
}

let summaryCalls = 0
const summarizer: InsightProvider = {
  configured: true,
  generateInsight: (): Promise<InsightResult> => {
    summaryCalls += 1
    return Promise.resolve({ kind: "generated", text: MODEL_SUMMARY })
  },
}

/** A paraphrase the stand-in distiller returns for the line that starts with this marker: a quote that is not in the text. */
const PARAPHRASED_LINE = "The export limit is 500 rows per request."
const PARAPHRASE = "Exports are limited to five hundred rows"

/**
 * One fact per prose line that carries a digit, quoted verbatim (the whole line without its list marker), as the
 * extraction prompt asks. Headings, table rows and front matter give nothing. The event of a file is its title followed
 * by its text, so a bare file name (`checkout-2025.md`) is skipped: it is not a line of the document.
 */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const lines = event.text.split(/\r?\n/u).map((line) => line.trim().replace(/^[-*]\s+/u, ""))
      .filter((line) => /\p{Nd}/u.test(line) && !/^(?:#|\||---)/u.test(line) && !/^[\w.-]+\.(?:md|txt|csv)$/u.test(line))
    const memoryFacts = lines.map((line, index) => ({
      id: `f${String(index)}`, kind: "decision", statement: line.replace(/[.。]$/u, ""), polarity: "positive", modality: "stated",
      explicitness: "explicit", sources: [{ rawEventId: event.id, quote: line === PARAPHRASED_LINE ? PARAPHRASE : line }],
    }))
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

const LONG = [
  "# Checkout service design",
  "",
  ...Array.from({ length: 6 }, (_, index) => `Background paragraph ${["one", "two", "three", "four", "five", "six"][index] ?? ""}: the team reviewed dashboards, alerts and the on-call rota without changing any setting.`),
  "The cart cache TTL is 300 seconds.",
  "Releases ship on 2026-10-03.",
  "- The upload limit is 25 MiB per file.",
  "",
].join("\n")
const ZH_DENSE = "结账服务发布手册。每周二和周四 14 点发布，发布前在预发环境跑完整回归，确认支付回调、库存扣减和优惠券核销三条链路的监控面板全部为绿。发布由值班工程师执行，产品经理确认；如果错误率超过千分之五或者延迟超过八百毫秒，立即回滚到上一个版本，并在事故频道说明原因和影响范围。回滚完成后补写复盘，记录根因、修复计划和负责人，周五例会上评审。"

type Doc = { readonly path: string; readonly text: string; readonly type?: string; readonly summary: "model" | "own" }

const DOCUMENTS: readonly Doc[] = [
  { path: "/design/checkout.md", text: LONG, summary: "model" },
  // A byte-identical copy and a third copy: one independent source.
  { path: "/design/checkout-copy.md", text: LONG, summary: "model" },
  { path: "/archive/checkout-2025.md", text: LONG, summary: "model" },
  { path: "/runbooks/release-zh.md", text: ZH_DENSE, summary: "model" },
  // Short documents: their own text is the summary.
  { path: "/notes/one-line.md", text: "Deploys run on Tuesdays.\n", summary: "own" },
  { path: "/notes/heading.md", text: "# Roadmap\n", summary: "own" },
  { path: "/notes/zh-short.md", text: "缓存 TTL 为 90 秒 🚀。\n每周二发布。\n", summary: "own" },
  { path: "/notes/limits.md", text: `The retry budget is 3 attempts.\n${PARAPHRASED_LINE}\n`, summary: "own" },
  { path: "/notes/todo.txt", text: "call the vendor", type: "text/plain", summary: "own" },
]

type Column = { readonly name: string; readonly type: string; readonly unit?: string; readonly currency?: string }
type Table = Doc & { readonly header: boolean; readonly rows: number; readonly columns: readonly Column[] }

const TABLES: readonly Table[] = [
  {
    path: "/sales/orders.csv", type: "text/csv", summary: "own", header: true, rows: 3,
    text: "date,region,units\n2026-10-01,north,10 台\n2026-10-02,south,5 台\n2026-11-01,north,7 台\n",
    columns: [{ name: "date", type: "date" }, { name: "region", type: "text" }, { name: "units", type: "number", unit: "台" }],
  },
  {
    path: "/sales/revenue.csv", type: "text/csv", summary: "own", header: true, rows: 3,
    text: "region,revenue,orders\nnorth,$1200.50,31\nsouth,$900.00,12\neast,$15.25,2\n",
    columns: [{ name: "region", type: "text" }, { name: "revenue", type: "number", currency: "$" }, { name: "orders", type: "number" }],
  },
  {
    // All text: the header is a row of labels that name columns and never repeat below.
    path: "/ops/owners.csv", type: "text/csv", summary: "own", header: true, rows: 3,
    text: "service,owner,team,channel\ncheckout,lin,payments,#pay\nsearch,ao,discovery,#search\nlogin,lin,identity,#auth\n",
    columns: [{ name: "service", type: "text" }, { name: "owner", type: "text" }, { name: "team", type: "text" }, { name: "channel", type: "text" }],
  },
  {
    path: "/ops/incidents.csv", type: "text/csv", summary: "own", header: true, rows: 3,
    text: "incident_id,opened,severity,summary\nINC-1,2026-10-03,SEV2,Payment timeouts\nINC-2,2026-10-17,SEV3,Slow index\nINC-3,2026-11-02,SEV1,Outage\n",
    columns: [{ name: "incident_id", type: "text" }, { name: "opened", type: "date" }, { name: "severity", type: "text" }, { name: "summary", type: "text" }],
  },
  {
    path: "/ops/服务.csv", type: "text/csv", summary: "own", header: true, rows: 2,
    text: "服务,负责人,团队\n结账,林,支付\n搜索,敖,发现\n",
    columns: [{ name: "服务", type: "text" }, { name: "负责人", type: "text" }, { name: "团队", type: "text" }],
  },
  {
    // A first row that names no column is data: the columns keep their letters and the reads say so.
    path: "/ops/people.csv", type: "text/csv", summary: "own", header: false, rows: 3,
    text: "alice,engineer\nbob,manager\ncarol,designer\n",
    columns: [],
  },
]

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
const ids = new Map<string, string>()

function send(method: string, route: string, body?: unknown): Promise<Response> {
  return Promise.resolve(app.request(route, { method, headers: keyHeaders(admin.token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as T
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller, summarizer },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  for (const doc of [...DOCUMENTS, ...TABLES]) {
    const response = await app.request(`${SPACE}/files?path=${encodeURIComponent(doc.path)}`, {
      method: "PUT", headers: keyHeaders(admin.token, { "content-type": doc.type ?? "text/markdown" }), body: doc.text,
    })
    expect(response.status, await response.clone().text()).toBeLessThan(300)
    ids.set(doc.path, (await response.json() as { entry: { id: string } }).entry.id)
  }
  await processUntilIdle(fixture.engine)
}, 300_000)

afterAll(async () => {
  await fixture.close()
})

describe("knowledge layer acceptance (local stand-ins for the models)", () => {
  test("every readable document has a summary, short files and tables included", async () => {
    const all = [...DOCUMENTS, ...TABLES]
    const cards: { path: string; summary: string | null; state: string }[] = []
    for (const doc of all) {
      const card = await ok<{ summary: string | null; state: { knowledge: string; summary: string } }>(await send("GET", `${SPACE}/files/card?path=${encodeURIComponent(doc.path)}`))
      expect(card.state.knowledge, doc.path).toBe("indexed")
      cards.push({ path: doc.path, summary: card.summary, state: card.state.summary })
    }
    const missing = cards.filter((card) => card.summary === null || card.summary.trim() === "" || card.state !== "ready").map((card) => card.path)
    const byModel = cards.filter((card) => card.summary === MODEL_SUMMARY).map((card) => card.path)
    report("summaries", { documents: all.length, with_summary: all.length - missing.length, by_model: byModel.length, own_text: all.length - missing.length - byModel.length, model_calls: summaryCalls, missing })
    expect(missing).toEqual([])
    // Long documents and a dense short one (250 Chinese characters) are summarized by the model; the rest by their text.
    const tablePaths = new Set(TABLES.map((table) => table.path))
    expect(byModel.filter((path) => !tablePaths.has(path)).toSorted()).toEqual(DOCUMENTS.filter((doc) => doc.summary === "model").map((doc) => doc.path).toSorted())
    const own = new Map(cards.map((card) => [card.path, card.summary]))
    expect(own.get("/notes/one-line.md")).toBe("Deploys run on Tuesdays.")
    expect(own.get("/notes/heading.md")).toBe("Roadmap.")
    expect(own.get("/notes/zh-short.md")).toBe("缓存 TTL 为 90 秒 🚀。 每周二发布。")
    expect(own.get("/notes/todo.txt")).toBe("call the vendor.")
    expect(own.get("/sales/orders.csv")).toBe("date · region · units (3 rows)")
    // Byte-identical copies are summarized once each at most: no call for a short document.
    expect(summaryCalls).toBeLessThanOrEqual(byModel.length)
  })

  test("CSV headers and column types are read; a headerless table says so", async () => {
    const listed = await ok<{ data: { id: string; path: string; rows: number; columns: number; column_names: string[]; header_detected: boolean }[] }>(await send("GET", `${ITEMS}?type=table&limit=50`))
    expect(listed.data.map((table) => table.path).toSorted()).toEqual(TABLES.map((table) => table.path).toSorted())
    let headers = 0, typed = 0, columns = 0
    for (const expected of TABLES) {
      const table = listed.data.find((candidate) => candidate.path === expected.path)
      expect(table, expected.path).toBeDefined()
      expect(table?.header_detected, expected.path).toBe(expected.header)
      expect(table?.rows, expected.path).toBe(expected.rows)
      const detail = await ok<{ column_types?: Column[]; column_names: string[] }>(await send("GET", `/v2/knowledge/items/${encodeURIComponent(table?.id ?? "")}`))
      if (!expected.header) {
        // Column letters, never a data row presented as names.
        expect(detail.column_names, expected.path).toEqual(["A", "B"])
        continue
      }
      headers += 1
      expect(table?.column_names, expected.path).toEqual(expected.columns.map((column) => column.name))
      expect(detail.column_types?.map(({ name, type, unit, currency }) => ({ name, type, ...(unit === undefined ? {} : { unit }), ...(currency === undefined ? {} : { currency }) })), expected.path)
        .toEqual(expected.columns)
      columns += expected.columns.length
      typed += detail.column_types?.length ?? 0
    }
    report("tables", { tables: TABLES.length, with_header_row: TABLES.filter((table) => table.header).length, headers_detected: headers, columns, columns_typed_correctly: typed, headerless_reported_as_such: 1 })
    expect(headers).toBe(TABLES.filter((table) => table.header).length)
    // The types are what the aggregate computes on: a sum over the unit column and over the currency column.
    expect(await ok(await send("POST", `${SPACE}/knowledge/tables/${ids.get("/sales/orders.csv") ?? ""}/aggregate`, { op: "sum", column: "units" }))).toMatchObject({ value: "22", unit: "台", rows_matched: 3 })
    expect(await ok(await send("POST", `${SPACE}/knowledge/tables/${ids.get("/sales/revenue.csv") ?? ""}/aggregate`, { op: "sum", column: "revenue" }))).toMatchObject({ value: "2115.75", rows_matched: 3 })
  })

  type Evidence = { evidence_id: string; entry_id: string; version_id: string; path?: string; quote?: string; char_start?: number; char_end?: number; stale: boolean }
  type Fact = { id: string; text: string; quote?: string; sources: { files: number; independent: number } }

  async function facts(): Promise<readonly Fact[]> {
    const all: Fact[] = []
    let cursor: string | undefined
    do {
      const page = await ok<{ data: Fact[]; next_cursor?: string }>(await send("GET", `${ITEMS}?limit=50&budget_tokens=8000${cursor === undefined ? "" : `&cursor=${cursor}`}`))
      all.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== undefined)
    return all
  }

  test("every quote the evidence view places is the text of the cited version at that place; an unplaced quote carries no offsets", async () => {
    const all = await facts()
    expect(all.length).toBeGreaterThanOrEqual(7)
    const texts = new Map<string, string>()
    let quotes = 0, placed = 0, exact = 0
    const unplaced: string[] = []
    for (const fact of all) {
      const item = await ok<{ evidence: Evidence[] }>(await send("GET", `/v2/knowledge/items/${encodeURIComponent(fact.id)}?view=evidence&window=0`))
      expect(item.evidence.length, fact.text).toBeGreaterThan(0)
      for (const evidence of item.evidence) {
        quotes += 1
        expect(evidence.quote, fact.text).toBeDefined()
        if (evidence.char_start === undefined || evidence.char_end === undefined) {
          unplaced.push(evidence.quote ?? "")
          continue
        }
        placed += 1
        // The text of exactly the cited version, read through the public route with the caller's key.
        const key = `${evidence.entry_id}@${evidence.version_id}`
        if (!texts.has(key)) texts.set(key, (await ok<{ text: string }>(await send("GET", `/v2/entries/${evidence.entry_id}/content?view=text&version=${evidence.version_id}`))).text)
        if ([...(texts.get(key) ?? "")].slice(evidence.char_start, evidence.char_end).join("") === evidence.quote) exact += 1
      }
    }
    report("quotes", { facts: all.length, quotes, placed_in_cited_version: placed, text_at_place_equals_quote: exact, unplaced: unplaced.length })
    // Every verbatim quote is placed, and the text at its place is the quote: multi-byte text and emoji included.
    expect(exact).toBe(placed)
    // The one quote the stand-in paraphrased is not in the text: it is returned without offsets, never with a wrong place.
    expect(unplaced).toEqual([PARAPHRASE])
    expect(placed).toBe(quotes - 1)
    const zh = all.find((fact) => fact.text.includes("90 秒"))
    expect(zh?.quote).toBe("缓存 TTL 为 90 秒 🚀。")
  })

  test("copies count as one source: three byte-identical files are one independent source in the map and on each fact", async () => {
    const map = await ok<{ sources: { files: number; independent: number }; attention: { duplicate_groups: number }; facts: { count: number }; coverage: Json }>(await send("GET", `${SPACE}/knowledge`))
    const files = DOCUMENTS.length + TABLES.length
    expect(map.sources).toMatchObject({ files, independent: files - 2 })
    expect(map.attention.duplicate_groups).toBe(1)
    expect(map.coverage).toMatchObject({ sources: files, extracted: files, pending: 0, failed: 0 })
    const all = await facts()
    const copied = all.filter((fact) => ["The cart cache TTL is 300 seconds", "Releases ship on 2026-10-03", "The upload limit is 25 MiB per file"].includes(fact.text))
    expect(copied).toHaveLength(3)
    for (const fact of copied) expect(fact.sources, fact.text).toEqual({ files: 3, independent: 1 })
    // The same statement in three files is one fact, not three.
    expect(map.facts.count).toBe(all.length)
    expect(new Set(all.map((fact) => fact.text)).size).toBe(all.length)
    for (const fact of all.filter((candidate) => !copied.includes(candidate))) expect(fact.sources, fact.text).toEqual({ files: 1, independent: 1 })
    const duplicates = await ok<{ data: { entry_id: string; related: { path: string }[] }[] }>(await send("GET", `${ITEMS}?type=attention:duplicate`))
    expect(duplicates.data).toHaveLength(1)
    expect([duplicates.data[0]?.entry_id, ...(duplicates.data[0]?.related ?? []).map(() => "")].length).toBe(3)
    report("duplicates", { files, independent: map.sources.independent, duplicate_groups: 1, copies_in_group: 3, facts_in_copied_document: copied.map((fact) => fact.sources) })
  })
})
