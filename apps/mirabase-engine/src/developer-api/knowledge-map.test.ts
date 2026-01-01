import { appendFileSync } from "node:fs"

import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { countContextTokens } from "../adapters/context-tokenizer.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordRoundTrips, statementsOf } from "../testing/round-trips.js"
import { resolveDeveloperApiConfig } from "./config.js"
import { mapRequestBudget } from "../cloud-api/mcp/developer-tools.js"
import { LLMS_TXT_KNOWLEDGE } from "../cloud-api/resources/developer-llms-knowledge.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The knowledge layer, phase 1 (`MIRABASE_KNOWLEDGE_MAP`): the map, items, an item by id with its evidence, a server
// aggregate and `/.mirabase/knowledge/INDEX.md`. Real routes, keys, database and worker; the distiller is scripted and
// counted, so "a read calls no model" is an assertion.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const ON = { ...ENV, MIRABASE_KNOWLEDGE_MAP: "on" }
const SPACE = `/v2/spaces/${TREE_SPACE}`
const MAP = `${SPACE}/knowledge`
const ITEMS = `${SPACE}/knowledge/items`
const INDEX = `${SPACE}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`
/**
 * Statements per request (key lookup and access event included), pinned so a change shows up in review. Each read that
 * covers a whole Space (documents, fact groups, sheets, the members of a fact) is a transaction of two statements: the
 * settings (timeout, no JIT) and the read. On the production pool that is one round trip more than a plain statement.
 * `get` with `view=evidence` and a window reads the Space's forget requests (one statement) to mask the windows; with
 * `window=0` it is 12.
 */
const STATEMENT_BUDGET = { map: 12, items: 11, get: 13, aggregate: 9, index: 12 }

type Scripted = { readonly id: string; readonly kind: string; readonly statement: string; readonly validFrom?: string }

/** Quote → fact. A document containing the quote yields the fact, with the quote as its source. */
const SCRIPT: readonly (readonly [quote: string, fact: Scripted])[] = [
  ["The cart cache TTL is 300 seconds", { id: "ttl", kind: "decision", statement: "The cart cache TTL is 300 seconds" }],
  ["Releases ship on 2026-10-03", { id: "release", kind: "workflow", statement: "Releases ship on 2026-10-03", validFrom: "2026-10-03T00:00:00Z" }],
  ["Deploys run on Tuesdays", { id: "deploys", kind: "workflow", statement: "Deploys run on Tuesdays" }],
  ["The secret budget is 9000417 dollars", { id: "secret", kind: "decision", statement: "The secret budget is 9000417 dollars" }],
]

let modelCalls = 0

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    modelCalls += 1
    const event = promptEvent(prompt)
    const memoryFacts = SCRIPT.flatMap(([quote, fact]) => !event.text.includes(quote) ? [] : [{
      id: fact.id, kind: fact.kind, statement: fact.statement, ...(fact.validFrom === undefined ? {} : { validFrom: fact.validFrom }),
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Json = Record<string, unknown>

/** Measured numbers for the implementation report: written only when `MIRABASE_KNOWLEDGE_REPORT` names a file. */
function report(name: string, value: unknown): void {
  const file = process.env["MIRABASE_KNOWLEDGE_REPORT"]
  if (file !== undefined && file !== "") appendFileSync(file, `${JSON.stringify({ name, value })}\n`)
}
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>> = ON): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: {
      distiller,
      reranker: { model: "sync", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string, options: { readonly space?: string; readonly metadata?: Json; readonly type?: string } = {}): Promise<string> {
  const query = `path=${encodeURIComponent(path)}${options.metadata === undefined ? "" : `&metadata=${encodeURIComponent(JSON.stringify(options.metadata))}`}`
  const response = await at.app.request(`/v2/spaces/${options.space ?? TREE_SPACE}/files?${query}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": options.type ?? "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

const CACHE = "# Cache design\n\nThe cart cache TTL is 300 seconds.\nReleases ship on 2026-10-03.\n"
const ORDERS = "date,region,units\n2026-10-01,north,10 台\n2026-10-02,south,5 台\n2026-11-01,north,7 台\n"

/** The shared corpus: a document, a byte-identical copy, a runbook and a CSV. */
async function seed(at: Opened): Promise<Readonly<Record<string, string>>> {
  return {
    cache: await write(at, "/design/cache.md", CACHE),
    copy: await write(at, "/design/cache-copy.md", CACHE),
    deploy: await write(at, "/runbooks/deploy.md", "# Deploys\n\nDeploys run on Tuesdays.\n"),
    orders: await write(at, "/sales/orders.csv", ORDERS, { type: "text/csv" }),
  }
}

type FactItem = { id: string; memory_id: string; text: string; sources: { files: number; independent: number }; dates: Json; quote?: string; evidence_ref?: string }

const factByText = (items: readonly FactItem[], text: string): FactItem => {
  const found = items.find((item) => item.text === text)
  if (found === undefined) throw new Error(`no fact: ${text} in ${JSON.stringify(items.map((item) => item.text))}`)
  return found
}

describe("switch", () => {
  test("off: no knowledge routes, INDEX.md is an ordinary reserved path, memories carry no origin, startup rejects a bad value", async () => {
    const at = await open(ENV)
    await seed(at)
    expect((await send(at, "GET", MAP)).status).toBe(404)
    expect((await send(at, "GET", ITEMS)).status).toBe(404)
    // Without the switch INDEX.md is an ordinary reserved path.
    expect((await send(at, "GET", INDEX)).status).toBe(403)
    const memories = await ok<{ data: Json[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    expect(memories.data.length).toBeGreaterThan(0)
    for (const memory of memories.data) expect(memory).not.toHaveProperty("origin")
    expect(() => resolveDeveloperApiConfig({ ...FILE_ENV, MIRABASE_KNOWLEDGE_MAP: "yes" })).toThrow(/MIRABASE_KNOWLEDGE_MAP/u)
    expect(resolveDeveloperApiConfig({ MIRABASE_KNOWLEDGE_MAP: "yes" })).toBeUndefined()
  })
})

describe("reads", () => {
  test("map: counts over readable documents, copies folded, coverage, tables with detected headers; no model call", async () => {
    const at = await open()
    await seed(at)
    const calls = modelCalls
    const map = await ok<Json & { map_id: string; sources: Json; facts: Json; tables: { count: number; items: Json[] }; coverage: Json; attention: Json }>(await send(at, "GET", MAP))
    expect(map.sources).toMatchObject({ files: 4, independent: 3, kinds: { document: 3, table: 1 }, folders: [{ path: "/design", count: 2 }, { path: "/runbooks", count: 1 }, { path: "/sales", count: 1 }] })
    expect(map.facts).toEqual({ count: 3 })
    expect(map.coverage).toMatchObject({ extraction: "on", sources: 4, extracted: 4, pending: 0, failed: 0 })
    expect(map.attention).toEqual({ failed: 0, duplicate_groups: 1, superseded: 0, not_extracted: 0 })
    expect(map.tables.count).toBe(1)
    expect(map.tables.items[0]).toMatchObject({ path: "/sales/orders.csv", rows: 3, columns: 3, column_names: ["date", "region", "units"], header_detected: true })
    expect(map.map_id).toMatch(/^km1\./u)
    // Same input, same map id, and an ETag the caller can send back.
    const again = await send(at, "GET", MAP)
    expect((await again.json() as Json)["map_id"]).toBe(map.map_id)
    expect((await send(at, "GET", MAP, undefined, at.admin.token, { "if-none-match": again.headers.get("etag") ?? "" })).status).toBe(304)
    // A map cut to a budget is another representation with its own id: holding it and asking for more is 200, never 304.
    const cut = await send(at, "GET", `${MAP}?budget_tokens=1`)
    const cutMap = await cut.json() as { map_id: string; truncated: boolean; tables: { count: number; items: Json[] }; sources: { folders: Json[]; files: number } }
    expect(cutMap).toMatchObject({ truncated: true, tables: { count: 1, items: [] }, sources: { folders: [], files: 4 } })
    expect(cutMap.map_id).not.toBe(map.map_id)
    expect(cut.headers.get("etag")).toBe(`"${cutMap.map_id}"`)
    expect((await send(at, "GET", MAP, undefined, at.admin.token, { "if-none-match": cut.headers.get("etag") ?? "" })).status).toBe(200)
    expect((await send(at, "GET", `${MAP}?budget_tokens=1`, undefined, at.admin.token, { "if-none-match": cut.headers.get("etag") ?? "" })).status).toBe(304)
    expect(modelCalls).toBe(calls)
  })

  test("items: facts grouped across files, independent sources, stated date only when the quote names it; literal filter; paging", async () => {
    const at = await open()
    await seed(at)
    const page = await ok<{ data: FactItem[]; next_cursor?: string; truncated: boolean }>(await send(at, "GET", `${ITEMS}?limit=50`))
    expect(page.data.map((item) => item.text).toSorted()).toEqual(["Deploys run on Tuesdays", "Releases ship on 2026-10-03", "The cart cache TTL is 300 seconds"])
    const ttl = factByText(page.data, "The cart cache TTL is 300 seconds")
    expect(ttl.sources).toEqual({ files: 2, independent: 1 })
    expect(ttl.quote).toBe("The cart cache TTL is 300 seconds")
    expect(ttl.dates).not.toHaveProperty("stated_date")
    expect(ttl.dates).toHaveProperty("written_at")
    expect(ttl.evidence_ref).toMatch(/^ev_[0-9a-f]{24}$/u)
    expect(factByText(page.data, "Releases ship on 2026-10-03").dates).toMatchObject({ stated_date: "2026-10-03" })
    // Sorted by independent sources: the copied document's facts first.
    expect(page.data[0]?.sources.files).toBe(2)

    const literal = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?q=tuesdays`))
    expect(literal.data.map((item) => item.text)).toEqual(["Deploys run on Tuesdays"])
    const figures = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?figures=true&limit=50`))
    expect(figures.data.map((item) => item.text).toSorted()).toEqual(["Releases ship on 2026-10-03", "The cart cache TTL is 300 seconds"])

    const first = await ok<{ data: FactItem[]; next_cursor: string }>(await send(at, "GET", `${ITEMS}?limit=1`))
    const second = await ok<{ data: FactItem[]; next_cursor?: string }>(await send(at, "GET", `${ITEMS}?limit=1&cursor=${first.next_cursor}`))
    expect(second.data[0]?.id).not.toBe(first.data[0]?.id)
    expect((await send(at, "GET", `${ITEMS}?limit=1&q=x&cursor=${first.next_cursor}`)).status).toBe(422)

    const tables = await ok<{ data: Json[] }>(await send(at, "GET", `${ITEMS}?type=table`))
    expect(tables.data).toEqual([expect.objectContaining({ type: "table", path: "/sales/orders.csv" })])
    const duplicates = await ok<{ data: Json[] }>(await send(at, "GET", `${ITEMS}?type=attention:duplicate`))
    expect(duplicates.data).toEqual([expect.objectContaining({ kind: "duplicate", related: [expect.objectContaining({ path: expect.stringMatching(/^\/design\//u) })] })])
  })

  test("budget: whole items within budget_tokens, truncated with a cursor", async () => {
    const at = await open()
    await seed(at)
    const tight = await ok<{ data: Json[]; truncated: boolean; tokens: number; next_cursor?: string }>(await send(at, "GET", `${ITEMS}?limit=50&budget_tokens=60`))
    expect(tight.data).toHaveLength(1)
    expect(tight.truncated).toBe(true)
    expect(tight.next_cursor).toBeDefined()
    const map = await ok<{ tokens: number; truncated: boolean; tables: { items: Json[] } }>(await send(at, "GET", `${MAP}?budget_tokens=150`))
    expect(map.truncated).toBe(true)
    expect(map.tables.items).toEqual([])
  })

  test("get: evidence quotes with code-point offsets into the cited version and a window around them", async () => {
    const at = await open()
    const ids = await seed(at)
    const page = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?limit=50`))
    const ttl = factByText(page.data, "The cart cache TTL is 300 seconds")
    const item = await ok<{ evidence: { evidence_id: string; entry_id: string; version_id: string; path: string; quote: string; char_start: number; char_end: number; window_before: string; window_after: string; stale: boolean }[] }>(
      await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(ttl.id)}?view=evidence&window=20`))
    expect(item.evidence.map((evidence) => evidence.path).toSorted()).toEqual(["/design/cache-copy.md", "/design/cache.md"])
    for (const evidence of item.evidence) {
      const content = (await at.fixture.admin.query<{ content: string }>("SELECT content FROM documents WHERE version_id = $1 ORDER BY created_at DESC LIMIT 1", [evidence.version_id])).rows[0]?.content ?? ""
      expect([...content].slice(evidence.char_start, evidence.char_end).join("")).toBe(evidence.quote)
      expect(evidence.window_before.length).toBeLessThanOrEqual(20)
      expect(evidence.stale).toBe(false)
    }
    // The evidence id does not depend on the version: an edit that keeps the quote keeps it.
    const cacheEvidence = item.evidence.find((evidence) => evidence.entry_id === ids["cache"])
    await write(at, "/design/cache.md", `${CACHE}\nMore notes.\n`)
    const after = await ok<{ evidence: { evidence_id: string; entry_id: string; version_id: string }[] }>(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(ttl.id)}?view=evidence`))
    const moved = after.evidence.find((evidence) => evidence.entry_id === ids["cache"])
    expect(moved?.evidence_id).toBe(cacheEvidence?.evidence_id)
    expect(moved?.version_id).not.toBe(cacheEvidence?.version_id)

    const table = await ok<{ column_types: Json[] }>(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(`table:${ids["orders"] ?? ""}:0`)}`))
    expect(table.column_types).toEqual([
      expect.objectContaining({ name: "date", type: "date" }), expect.objectContaining({ name: "region", type: "text" }),
      expect.objectContaining({ name: "units", type: "number", unit: "台" }),
    ])
    expect((await send(at, "GET", "/v2/knowledge/items/fact:distill:nope:x")).status).toBe(404)
    expect((await send(at, "GET", "/v2/knowledge/items/weird")).status).toBe(404)
  })

  test("aggregate: the computed-table code on explicit columns and filters", async () => {
    const at = await open()
    const ids = await seed(at)
    const route = `${SPACE}/knowledge/tables/${ids["orders"] ?? ""}/aggregate`
    expect(await ok(await send(at, "POST", route, { op: "sum", column: "units", filter: [{ column: "region", equals: ["North"] }] })))
      .toMatchObject({ computed: true, op: "sum", value: "17", unit: "台", rows_matched: 2, rows_total: 3, conditions: { filter: [{ column: "region", equals: ["North"] }] } })
    expect(await ok(await send(at, "POST", route, { op: "count", date: { column: "date", year: 2026, month: 10 } }))).toMatchObject({ value: "2", rows_matched: 2 })
    expect(await ok(await send(at, "POST", route, { op: "sum", column: "units", group_by: "region" })))
      .toMatchObject({ groups: [{ label: "north", value: "17", rows: 2 }, { label: "south", value: "5", rows: 1 }] })
    const refused = await send(at, "POST", route, { op: "sum", column: "region" })
    expect(refused.status).toBe(422)
    expect((await refused.json() as { error: Json }).error).toMatchObject({ code: "table_not_computable" })
    expect((await send(at, "POST", route, { op: "sum", column: "nope" })).status).toBe(422)
    expect((await send(at, "POST", `${SPACE}/knowledge/tables/${ids["cache"] ?? ""}/aggregate`, { op: "count" })).status).toBe(404)
  })

  test("INDEX.md: the map only, within 800 tokens, ETag and 304; memories carry origin", async () => {
    const at = await open()
    await seed(at)
    const response = await send(at, "GET", INDEX)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text.startsWith("# Knowledge map\nmap_id: km1.")).toBe(true)
    expect(text).toContain("/sales/orders.csv · 3 rows · date, region, units")
    expect(text).not.toContain("TTL")
    expect(countContextTokens(text)).toBeLessThanOrEqual(800)
    expect((await send(at, "GET", INDEX, undefined, at.admin.token, { "if-none-match": response.headers.get("etag") ?? "" })).status).toBe(304)
    expect((await send(at, "PUT", INDEX, "x")).status).toBe(403)
    const memories = await ok<{ data: Json[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}`))
    expect(new Set(memories.data.map((memory) => memory["origin"]))).toEqual(new Set(["document"]))
  })
})

describe("no leakage", () => {
  // The hidden amount has seven digits: the responses carry timestamps with microseconds, and a three-digit amount
  // matched one of them now and then.
  /** Everything a narrowed caller reads through the four reads and INDEX.md, as one comparable value. */
  async function readAll(at: Opened, token: string, space = TREE_SPACE): Promise<Json> {
    const base = `/v2/spaces/${space}`
    const body = async (route: string): Promise<unknown> => {
      const response = await send(at, "GET", route, undefined, token)
      const parsed = response.headers.get("content-type")?.includes("json") === true ? await response.json() as Json : await response.text()
      // The request id differs per request; everything else must be identical.
      if (typeof parsed === "object" && typeof parsed["error"] === "object" && parsed["error"] !== null) delete (parsed["error"] as Json)["request_id"]
      return { status: response.status, body: parsed }
    }
    return {
      map: await body(`${base}/knowledge?view=full&budget_tokens=4000`),
      facts: await body(`${base}/knowledge/items?limit=50&budget_tokens=8000`),
      tables: await body(`${base}/knowledge/items?type=table&limit=50`),
      attention: await body(`${base}/knowledge/items?type=attention&limit=50`),
      index: await body(`${base}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`),
    }
  }

  async function secretIds(at: Opened, entryId: string): Promise<{ readonly fact: string }> {
    const row = (await at.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE strpos(id, $1) = 1", [`distill:${entryId}:`])).rows[0]
    if (row === undefined) throw new Error("no secret fact")
    return { fact: `fact:${row.id}` }
  }

  async function assertSecretUnreachable(at: Opened, token: string, entryId: string, space = TREE_SPACE): Promise<void> {
    const { fact } = await secretIds(at, entryId)
    expect((await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(fact)}?view=evidence`, undefined, token)).status).toBe(404)
    const aggregate = await send(at, "POST", `/v2/spaces/${space}/knowledge/tables/${entryId}/aggregate`, { op: "count" }, token)
    expect([403, 404]).toContain(aggregate.status)
    // Search by meaning (`query=`, the search pipeline) with the hidden words themselves: no fact, table or passage of it.
    const query = `query=${encodeURIComponent("secret budget 9000417 dollars plan")}&limit=20&budget_tokens=8000`
    const searched = await send(at, "GET", `${ITEMS}?${query}`, undefined, token)
    expect(searched.status, await searched.clone().text()).toBe(200)
    expect(await searched.text()).not.toMatch(/secret|9000417/u)
    if (space !== TREE_SPACE) expect((await send(at, "GET", `/v2/spaces/${space}/knowledge/items?${query}`, undefined, token)).status).toBe(404)
    // The same search by the owner finds it, so the narrowed caller's empty result is the permission and not the index.
    expect(await (await send(at, "GET", `/v2/spaces/${space}/knowledge/items?${query}`)).text()).toMatch(/9000417/u)
  }

  test("a Space-narrowed key: the other Space's document changes nothing and cannot be read", async () => {
    const at = await open()
    await seed(at)
    const other = await ok<{ id: string }>(await send(at, "POST", "/v2/spaces", { name: "private" }), 201)
    const narrowed = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const before = await readAll(at, narrowed.token)
    const secret = await write(at, "/secret/plan.md", "The secret budget is 9000417 dollars.\n", { space: other.id })
    await write(at, "/secret/plan.csv", "date,amount\n2026-10-01,9000417\n", { space: other.id, type: "text/csv" })
    const after = await readAll(at, narrowed.token)
    expect(after).toEqual(before)
    expect(JSON.stringify(after)).not.toMatch(/secret|9000417/u)
    await assertSecretUnreachable(at, narrowed.token, secret, other.id)
    expect((await send(at, "GET", `/v2/spaces/${other.id}/knowledge`, undefined, narrowed.token)).status).toBe(404)
  })

  test("a member with a read root: documents outside it change nothing and cannot be read", async () => {
    const at = await open()
    await seed(at)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    const before = await readAll(at, carol.token)
    const secret = await write(at, "/secret/plan.md", "The secret budget is 9000417 dollars.\n")
    await write(at, "/secret/plan.csv", "date,amount\n2026-10-01,9000417\n", { type: "text/csv" })
    const after = await readAll(at, carol.token)
    expect(after).toEqual(before)
    const serialized = JSON.stringify(after)
    expect(serialized).not.toMatch(/secret|9000417|runbooks|sales/u)
    expect(serialized).toContain("/design")
    await assertSecretUnreachable(at, carol.token, secret)
  })

  test("a key with a metadata scope: other documents change nothing; INDEX.md stays closed to it", async () => {
    const at = await open()
    await write(at, "/a/cache.md", CACHE, { metadata: { customer: "a" } })
    await write(at, "/a/orders.csv", ORDERS, { metadata: { customer: "a" }, type: "text/csv" })
    const issued = await ok<{ token: string }>(await send(at, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "a" }, grant_capabilities: ["knowledge:read"],
    }), 201)
    const before = await readAll(at, issued.token)
    const secret = await write(at, "/b/plan.md", "The secret budget is 9000417 dollars.\n", { metadata: { customer: "b" } })
    await write(at, "/b/plan.csv", "date,amount\n2026-10-01,9000417\n", { metadata: { customer: "b" }, type: "text/csv" })
    const after = await readAll(at, issued.token)
    expect(after).toEqual(before)
    expect(JSON.stringify(after)).not.toMatch(/secret|9000417/u)
    expect((after["index"] as { status: number }).status).toBe(403)
    expect((after["map"] as { status: number }).status).toBe(200)
    await assertSecretUnreachable(at, issued.token, secret)
  })
})

describe("cost", () => {
  test("zero writes: no read writes a row, checked with statement-level triggers on every table but the access log", async () => {
    const at = await open()
    const ids = await seed(at)
    const tables = (await at.fixture.admin.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('access_events')`,
    )).rows.map((row) => row.name)
    await at.fixture.admin.query("CREATE TABLE knowledge_write_audit (tbl TEXT NOT NULL, op TEXT NOT NULL)")
    await at.fixture.admin.query(`CREATE FUNCTION knowledge_write_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO knowledge_write_audit VALUES (TG_TABLE_NAME, TG_OP); RETURN NULL; END $$`)
    for (const table of tables) {
      await at.fixture.admin.query(`CREATE TRIGGER ${table}_kw_audit AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH STATEMENT EXECUTE FUNCTION knowledge_write_audit_fn()`)
    }
    const page = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?limit=50`))
    await ok(await send(at, "GET", MAP))
    await ok(await send(at, "GET", `${ITEMS}?type=attention`))
    await ok(await send(at, "GET", `/v2/knowledge/items/${encodeURIComponent(page.data[0]?.id ?? "")}?view=evidence`))
    await ok(await send(at, "POST", `${SPACE}/knowledge/tables/${ids["orders"] ?? ""}/aggregate`, { op: "count" }))
    expect((await send(at, "GET", INDEX)).status).toBe(200)
    // Key bookkeeping (`last_used_at`, rate counters) and the tenant lifecycle row that background fences insert with
    // `ON CONFLICT DO NOTHING` are not knowledge state; anything else is a write by a read.
    const writes = (await at.fixture.admin.query<{ write: string }>("SELECT DISTINCT tbl || ' ' || op AS write FROM knowledge_write_audit")).rows.map((row) => row.write)
    expect(writes.filter((write) => !/^(?:api_keys|api_usage_counters|api_request_logs|request_usage_hourly|tenant_lifecycle_state) /u.test(write))).toEqual([])
  })

  test("statement budget per read, with no model call", async () => {
    const at = await open()
    const ids = await seed(at)
    const page = await ok<{ data: FactItem[] }>(await send(at, "GET", `${ITEMS}?limit=50`))
    const calls = modelCalls
    const recorder = recordRoundTrips()
    try {
      const measure = async (method: string, route: string, body?: unknown): Promise<number> => {
        expect((await send(at, method, route, body)).status).toBe(200)
        recorder.take()
        expect((await send(at, method, route, body)).status).toBe(200)
        return statementsOf(recorder.take()).length
      }
      const budget = {
        map: await measure("GET", MAP),
        items: await measure("GET", `${ITEMS}?limit=5`),
        get: await measure("GET", `/v2/knowledge/items/${encodeURIComponent(page.data[0]?.id ?? "")}?view=evidence`),
        aggregate: await measure("POST", `${SPACE}/knowledge/tables/${ids["orders"] ?? ""}/aggregate`, { op: "count" }),
        index: await measure("GET", INDEX),
      }
      report("statement_budget", budget)
      expect(budget).toEqual(STATEMENT_BUDGET)
    } finally {
      recorder.stop()
    }
    expect(modelCalls).toBe(calls)
  })
})

type Rpc = { result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean; instructions?: string }; error?: { code: number } }

async function rpc(at: Opened, method: string, params?: unknown, target: ApiKeyFixture["app"] = at.app, token = at.admin.token): Promise<Rpc> {
  const response = await Promise.resolve(target.request("/mcp", {
    method: "POST", headers: keyHeaders(token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  }))
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as Rpc
}

async function called(at: Opened, name: string, args: unknown): Promise<Json> {
  const reply = await rpc(at, "tools/call", { name, arguments: args })
  expect(reply.error, JSON.stringify(reply)).toBeUndefined()
  expect(reply.result?.isError, JSON.stringify(reply.result)).not.toBe(true)
  return JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as Json
}

describe("agents", () => {
  test("MCP: the knowledge toolset is listed only with the switch on; /llms.txt and the instructions gain one section", async () => {
    const at = await open()
    await seed(at)
    const names = async (target: ApiKeyFixture["app"], query = ""): Promise<readonly string[]> =>
      ((await Promise.resolve(target.request(`/mcp${query}`, {
        method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })).then(async (response) => await response.json() as Rpc)).result?.tools ?? []).map((tool) => tool.name)
    const off = at.fixture.appWithEnv(ENV)
    const baseline = await names(off)
    expect(baseline.filter((name) => name.startsWith("mira.knowledge."))).toEqual([])
    expect(await names(at.app)).toEqual([...baseline, "mira.knowledge.map", "mira.knowledge.search", "mira.knowledge.get", "mira.knowledge.aggregate"])
    expect(await names(at.app, "?toolsets=knowledge")).toEqual(["mira.knowledge.map", "mira.knowledge.search", "mira.knowledge.get", "mira.knowledge.aggregate"])
    expect(await names(at.app, "?toolsets=core")).toEqual(await names(off, "?toolsets=core"))
    // Off: `knowledge` is not a toolset, the 422 names the five that exist; on: the message lists it.
    const refused = async (target: ApiKeyFixture["app"], toolset: string): Promise<unknown> => {
      const response = await Promise.resolve(target.request(`/mcp?toolsets=${toolset}`, {
        method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }))
      expect(response.status).toBe(422)
      return (await response.json() as { error: { message: string } }).error.message
    }
    expect(await refused(off, "knowledge")).toBe("toolsets: unknown toolset knowledge; use core, history, memory, ingest, answer")
    expect(await refused(at.app, "nope")).toBe("toolsets: unknown toolset nope; use core, history, memory, ingest, answer, knowledge")

    const llms = async (target: ApiKeyFixture["app"]): Promise<string> => (await Promise.resolve(target.request("/llms.txt"))).text()
    expect(await llms(at.app)).toBe(await llms(off) + LLMS_TXT_KNOWLEDGE)
    expect(await llms(at.fixture.appWithEnv({ ...ENV, MIRABASE_KNOWLEDGE_MAP: "off" }))).toBe(await llms(off))

    const hint = "read /.mirabase/knowledge/INDEX.md or call mira.knowledge.map"
    const instructions = async (target: ApiKeyFixture["app"]): Promise<string> => (await rpc(at, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, target)).result?.instructions ?? ""
    expect(await instructions(at.app)).toContain(hint)
    expect(await instructions(off)).not.toContain(hint)

    const map = await called(at, "mira.knowledge.map", { space_id: TREE_SPACE })
    expect(String(map["map"])).toContain("# Knowledge map")
    expect(map["tokens"]).toBeLessThanOrEqual(800)
    // Every budget the tool accepts reaches the route within what the route accepts (the
    // tool once doubled the budget, and above 2000 the route answered 422 about a number the agent never sent).
    for (const budget of [100, 2000, 2001, 2500, 4000]) {
      const wide = await called(at, "mira.knowledge.map", { space_id: TREE_SPACE, budget_tokens: budget })
      expect(String(wide["map"]), String(budget)).toContain("# Knowledge map")
      // The fixed lines of the map take about 160 tokens; below that the budget only drops what can be dropped.
      if (budget >= 800) expect(wide["tokens"], String(budget)).toBeLessThanOrEqual(budget)
    }
    expect([100, 800, 2000, 2001, 4000].map(mapRequestBudget)).toEqual([800, 1600, 4000, 4000, 4000])
    const facts = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, q: "TTL" })
    expect((facts["data"] as FactItem[]).map((item) => item.text)).toEqual(["The cart cache TTL is 300 seconds"])
    const tables = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, type: "table" })
    const table = (tables["data"] as { entry_id: string }[])[0]
    expect(await called(at, "mira.knowledge.aggregate", { space_id: TREE_SPACE, entry_id: table?.entry_id, op: "sum", column: "units" })).toMatchObject({ value: "22" })
    const evidence = await called(at, "mira.knowledge.get", { id: (facts["data"] as FactItem[])[0]?.id, view: "evidence" })
    expect((evidence["evidence"] as unknown[]).length).toBe(2)
  })

  test("items?query= runs the search pipeline and maps hits to facts, tables and passages", async () => {
    const at = await open()
    await seed(at)
    const found = await ok<{ data: { type: string; text?: string; path?: string }[]; trace_id: string }>(await send(at, "GET", `${ITEMS}?query=${encodeURIComponent("cart cache TTL")}&limit=10`))
    expect(found.trace_id).toBeDefined()
    expect(found.data.some((item) => item.type === "fact" && item.text === "The cart cache TTL is 300 seconds")).toBe(true)
    expect((await send(at, "GET", `${ITEMS}?query=x&q=y`)).status).toBe(422)
    expect((await send(at, "GET", `${ITEMS}?query=x&type=attention`)).status).toBe(422)
  })

  test("agent usefulness: parameter questions answered from knowledge items with fewer tokens than reading the files or raw search", async () => {
    const at = await open()
    const filler = (topic: string): string => Array.from({ length: 12 }, (_, index) => `${topic} background paragraph ${String(index)}: the team reviewed dashboards, alerts and the on-call rota without changing any setting.`).join("\n")
    const corpus: readonly (readonly [path: string, fact: string, question: string, answer: string])[] = [
      ["/design/cache.md", "The cart cache TTL is 300 seconds", "cart cache TTL", "300 seconds"],
      ["/design/releases.md", "Releases ship on 2026-10-03", "release ship date", "2026-10-03"],
      ["/runbooks/deploy.md", "Deploys run on Tuesdays", "deploy day", "Tuesdays"],
    ]
    for (const [path, fact] of corpus) await write(at, path, `# ${path}\n\n${filler(path)}\n${fact}.\n${filler(path)}\n`)
    const tally = { knowledge: { tokens: 0, correct: 0 }, files: { tokens: 0, correct: 0 }, search: { tokens: 0, correct: 0 } }
    for (const [path, , question, answer] of corpus) {
      const knowledge = await called(at, "mira.knowledge.search", { space_id: TREE_SPACE, query: question, type: "fact", limit: 3 })
      tally.knowledge.tokens += countContextTokens(JSON.stringify(knowledge))
      if (((knowledge["data"] as FactItem[] | undefined) ?? []).some((item) => item.text.includes(answer))) tally.knowledge.correct += 1
      const search = await called(at, "mira.search", { query: question, space_ids: [TREE_SPACE], limit: 3 })
      tally.search.tokens += countContextTokens(JSON.stringify(search))
      if (JSON.stringify(search).includes(answer)) tally.search.correct += 1
      const file = await (await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent(path)}&view=text`)).text()
      tally.files.tokens += countContextTokens(file)
      if (file.includes(answer)) tally.files.correct += 1
    }
    report("agent_usefulness", tally)
    expect(tally.knowledge.correct).toBe(corpus.length)
    expect(tally.knowledge.tokens).toBeLessThan(tally.files.tokens)
    expect(tally.knowledge.tokens).toBeLessThan(tally.search.tokens)
  })
})
