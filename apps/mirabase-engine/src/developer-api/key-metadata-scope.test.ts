import { afterAll, beforeAll, expect, test } from "vitest"

import type { AnswerProvider, ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { METADATA_SCOPE_ROUTES } from "../cloud-api/key-metadata-scope.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Keys with a metadata scope (`cloud-api/key-metadata-scope.ts`, migration 0115).
//
// Two halves are covered:
// 1. Every route on the allowlist has a case: an entry outside the scope does not exist for a scoped key (404 or
//    absent), and one inside is visible.
// 2. Every other route in the runtime route table answers 403 `scoped_key_route_unavailable` to a scoped key. A new
//    route falls into this half by default; to allow it, add it to the allowlist and add a case here, or this file
//    fails.
//
// Bob's scope is `{customer: ["bob", "shared"]}`: he reads bob's and shared entries and writes only as bob. Alice
// likewise. Unlabeled entries are given to no scoped key.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
  // The knowledge layer: its four reads are on the allowlist, INDEX.md and the dossier are not.
  MIRABASE_KNOWLEDGE_MAP: "on",
}
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const BOB_WORD = "zebracorn"
const ALICE_WORD = "quokkafish"
const SHARED_WORD = "narwhalite"
const BARE_WORD = "walrusoid"

type Json = Record<string, unknown>
type Receipt = { readonly entry_id: string; readonly job_id: string }
type Failure = { readonly status: number; readonly code?: unknown; readonly field?: unknown; readonly action?: unknown }

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let bob: string
let alice: string
let bobKeyId: string
const entry: Record<"bob" | "alice" | "shared" | "bare", Receipt> = { bob: { entry_id: "", job_id: "" }, alice: { entry_id: "", job_id: "" }, shared: { entry_id: "", job_id: "" }, bare: { entry_id: "", job_id: "" } }
let aliceMemoryId = ""
let projectMemoryId = ""
/** Files for the knowledge layer: a document with a distilled fact and a table for bob and for alice. */
const kb = { bobDoc: "", aliceDoc: "", bobCsv: "", aliceCsv: "" }
const KNOWLEDGE = `/v2/spaces/${TREE_SPACE}/knowledge`
const ORDERS = "date,region,units\n2026-10-01,north,10 台\n2026-10-02,south,5 台\n"

/**
 * Writes the evidence it reads straight into the answer: evidence outside the scope that reached the model would show
 * in the response.
 */
const echoAnswerer: AnswerProvider = {
  async generateAnswer(_question, contexts) {
    return { kind: "generated", answer: contexts.map((context) => `${context.text} [${context.label ?? ""}]`).join("\n") }
  },
}

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = [["bob", "Bob prefers trains"], ["alice", "Alice prefers boats"]].flatMap(([who, quote]) => !event.text.includes(quote as string) ? [] : [{
      id: `${String(who)}-travel`, kind: "preference", statement: `${quote as string}.`,
      predicate: { name: "prefers", subject: who, object: (quote as string).split(" ").at(-1), category: "travel", cardinality: "multi" },
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

function send(method: string, path: string, body?: unknown, token: string = admin.token): Promise<Response> {
  return Promise.resolve(app.request(path, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response, status?: number): Promise<T> {
  const text = await response.clone().text()
  if (status === undefined ? response.status >= 300 : response.status !== status) throw new Error(`expected ${String(status ?? "2xx")}, got ${String(response.status)}: ${text}`)
  return await response.json() as T
}

async function failureOf(response: Response): Promise<Failure> {
  if (response.headers.get("content-type")?.startsWith("application/json") !== true) return { status: response.status }
  const error = (await response.json() as { error?: Json }).error ?? {}
  return { status: response.status, code: error["code"], field: error["field"], action: (error["remediation"] as Json | undefined)?.["action"] }
}

async function notFound(response: Response): Promise<void> {
  expect(await failureOf(response)).toMatchObject({ status: 404, code: "not_found" })
}

async function issue(name: string, scope: Json, token = admin.token): Promise<Response> {
  return send("POST", "/v2/api-keys", {
    actor_id: "principal-alice", name, metadata_scope: scope,
    grant_capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "memory:candidate", "memory:confirm"],
  }, token)
}

/** The version of a receipt, read from the entry with the owner's key. */
async function versionOf(receipt: Receipt): Promise<string> {
  return (await ok<{ latest_version_id: string }>(await send("GET", `/v2/entries/${receipt.entry_id}`))).latest_version_id
}

/** A file written by the owner's key with a `customer` label; returns its Entry id. */
async function putFile(path: string, text: string, customer: string, type = "text/markdown"): Promise<string> {
  const response = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}&metadata=${encodeURIComponent(JSON.stringify({ customer }))}`, {
    method: "PUT", headers: keyHeaders(admin.token, { "content-type": type }), body: text,
  }))
  return (await ok<{ entry: { id: string } }>(response)).entry.id
}

async function ingestText(text: string, metadata: Json | undefined, token = admin.token): Promise<Receipt> {
  return ok<Receipt>(await send("POST", INGEST, { kind: "text", text, ...(metadata === undefined ? {} : { metadata }) }, token), 202)
}

beforeAll(async () => {
  fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), answerer: echoAnswerer, engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  const bobKey = await ok<{ id: string; token: string }>(await issue("bob", { customer: ["bob", "shared"] }), 201)
  bob = bobKey.token
  bobKeyId = bobKey.id
  alice = (await ok<{ token: string }>(await issue("alice", { customer: ["alice", "shared"] }), 201)).token
  entry.bob = await ingestText(`Bob notes about the ${BOB_WORD} launch plan.`, { customer: "bob" })
  entry.alice = await ingestText(`Alice notes about the ${ALICE_WORD} budget review.`, { customer: "alice" })
  entry.shared = await ingestText(`Team handbook: the ${SHARED_WORD} policy applies to everyone.`, { customer: "shared" })
  entry.bare = await ingestText(`Untagged draft about ${BARE_WORD} experiments.`, undefined)
  // A conversation of alice: the distilled memory must be visible only to alice.
  await ok(await send("POST", INGEST, { kind: "conversation", session_id: "alice-1", messages: [{ role: "user", content: "Alice prefers boats for travel." }] }, alice), 202)
  kb.bobDoc = await putFile("/kb/bob-plan.md", "# Bob\n\nBob prefers trains for long trips.\n", "bob")
  kb.aliceDoc = await putFile("/kb/alice-plan.md", "# Alice\n\nAlice prefers boats for long trips.\n", "alice")
  kb.bobCsv = await putFile("/kb/bob-orders.csv", ORDERS, "bob", "text/csv")
  kb.aliceCsv = await putFile("/kb/alice-orders.csv", ORDERS, "alice", "text/csv")
  projectMemoryId = (await ok<{ id: string }>(await send("POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind: "decision", text: `没有标签的项目决定 ${BARE_WORD}` }), 201)).id
  await processUntilIdle(fixture.engine)
  const memories = await ok<{ data: readonly { id: string; text: string }[] }>(await send("GET", `/v2/memories?space_id=${TREE_SPACE}`, undefined, alice))
  aliceMemoryId = memories.data.find((memory) => memory.text.includes("boats"))?.id ?? ""
  expect(aliceMemoryId, JSON.stringify(memories.data)).not.toBe("")
}, 120_000)

afterAll(async () => { await fixture.close() })

test("a scope given at issue is returned unchanged by read, whoami and list, and a rotated key keeps the scope", async () => {
  const who = await ok<{ key: Json }>(await send("GET", "/v2/whoami", undefined, bob))
  expect(who.key["metadata_scope"]).toEqual({ customer: ["bob", "shared"] })
  const view = await ok<Json>(await send("GET", `/v2/api-keys/${bobKeyId}`))
  expect(view["metadata_scope"]).toEqual({ customer: ["bob", "shared"] })
  const plain = await ok<{ key: Json }>(await send("GET", "/v2/whoami"))
  expect(plain.key).not.toHaveProperty("metadata_scope")

  const temp = await ok<{ id: string }>(await issue("to-rotate", { team: "sales", customer: "carol" }), 201)
  const rotated = await ok<{ id: string; token: string; metadata_scope: Json }>(await send("POST", `/v2/api-keys/${temp.id}/rotate`))
  expect(rotated.id).not.toBe(temp.id)
  expect(rotated.metadata_scope).toEqual({ team: "sales", customer: "carol" })
  // The new key is really bound by the scope: it cannot read bob's entry.
  await notFound(await send("GET", `/v2/entries/${entry.bob.entry_id}`, undefined, rotated.token))
})

test("a malformed scope is 422, and a scoped key cannot issue keys", async () => {
  for (const scope of [{}, { "Bad Key": "x" }, { customer: "" }, { customer: [] }, { "mirabase.mode": "x" }, Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`k${String(index)}`, "v"]))]) {
    const failure = await failureOf(await issue("bad", scope))
    expect(failure, JSON.stringify(scope)).toMatchObject({ status: 422, code: "validation_error" })
  }
  expect(await failureOf(await issue("from-scoped", { customer: "bob" }, bob))).toMatchObject({ status: 403, code: "scoped_key_route_unavailable", action: "use_unscoped_key" })
})

type Case = () => Promise<void>

async function searchText(route: string, body: Json, token: string): Promise<string> {
  return JSON.stringify(await ok(await send("POST", route, body, token)))
}

const CASES: Readonly<Record<string, Case>> = {
  "GET /mcp": async () => { expect((await send("GET", "/mcp", undefined, bob)).status).not.toBe(403) },
  "POST /mcp": async () => {
    const call = async (name: string, args: Json): Promise<string> => {
      const response = await send("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, bob)
      expect(response.status, await response.clone().text()).toBe(200)
      return JSON.stringify(await response.json())
    }
    const found = await call("mira.search", { query: `${ALICE_WORD} ${BOB_WORD}` })
    expect(found).toContain(BOB_WORD)
    expect(found).not.toContain(ALICE_WORD)
    // A tool outside the allowlist is stopped by its inner `/v2` request: the tool returns an error instead of passing.
    const listed = await call("mira.files.list", { path: "/" })
    expect(listed).toContain("scoped_key_route_unavailable")
  },
  "GET /v2/whoami": async () => { expect((await send("GET", "/v2/whoami", undefined, bob)).status).toBe(200) },
  "GET /v2/limits": async () => { expect((await send("GET", "/v2/limits", undefined, bob)).status).toBe(200) },
  "GET /v2/openapi.yaml": async () => { expect((await send("GET", "/v2/openapi.yaml", undefined, bob)).status).not.toBe(403) },
  "GET /v2/spaces": async () => {
    const body = await ok<{ data: readonly Json[] }>(await send("GET", "/v2/spaces", undefined, bob))
    expect(body.data.map((space) => space["id"])).toContain(TREE_SPACE)
  },
  "GET /v2/spaces/:space_id": async () => { expect((await send("GET", `/v2/spaces/${TREE_SPACE}`, undefined, bob)).status).toBe(200) },
  "GET /v2/entries": async () => {
    const ids = async (token: string, query = ""): Promise<readonly unknown[]> =>
      (await ok<{ data: readonly Json[] }>(await send("GET", `/v2/entries?limit=100${query}`, undefined, token))).data.map((row) => row["id"])
    const mine = await ids(bob)
    expect(mine).toContain(entry.bob.entry_id)
    expect(mine).toContain(entry.shared.entry_id)
    expect(mine).not.toContain(entry.alice.entry_id)
    expect(mine).not.toContain(entry.bare.entry_id)
    // Filtering by someone else's label returns nothing either.
    expect(await ids(bob, `&metadata=${encodeURIComponent(JSON.stringify({ customer: "alice" }))}`)).toEqual([])
    expect(await ids(admin.token)).toEqual(expect.arrayContaining([entry.alice.entry_id, entry.bare.entry_id]))
  },
  "GET /v2/entries/:entry_id": async () => {
    expect((await send("GET", `/v2/entries/${entry.bob.entry_id}`, undefined, bob)).status).toBe(200)
    expect((await send("GET", `/v2/entries/${entry.shared.entry_id}`, undefined, bob)).status).toBe(200)
    await notFound(await send("GET", `/v2/entries/${entry.alice.entry_id}`, undefined, bob))
    await notFound(await send("GET", `/v2/entries/${entry.bare.entry_id}`, undefined, bob))
  },
  "GET /v2/entries/:entry_id/content": async () => {
    expect(await (await send("GET", `/v2/entries/${entry.bob.entry_id}/content`, undefined, bob)).text()).toContain(BOB_WORD)
    await notFound(await send("GET", `/v2/entries/${entry.alice.entry_id}/content`, undefined, bob))
  },
  // The card: the Entry is read under the scope, and the memories and related Entries it lists are read again under it.
  "GET /v2/entries/:entry_id/card": async () => {
    const card = await send("GET", `/v2/entries/${entry.bob.entry_id}/card`, undefined, bob)
    expect(card.status).toBe(200)
    expect(((await card.json()) as { entry_id: string }).entry_id).toBe(entry.bob.entry_id)
    await notFound(await send("GET", `/v2/entries/${entry.alice.entry_id}/card`, undefined, bob))
    await notFound(await send("GET", `/v2/entries/${entry.bare.entry_id}/card`, undefined, bob))
  },
  "GET /v2/entries/:entry_id/processing": async () => {
    expect((await send("GET", `/v2/entries/${entry.bob.entry_id}/processing`, undefined, bob)).status).toBe(200)
    await notFound(await send("GET", `/v2/entries/${entry.alice.entry_id}/processing`, undefined, bob))
  },
  // Reading processing status by version: a version outside the metadata scope is the same as a nonexistent one.
  "GET /v2/versions/:version_id/status": async () => {
    expect((await send("GET", `/v2/versions/${await versionOf(entry.bob)}/status`, undefined, bob)).status).toBe(200)
    await notFound(await send("GET", `/v2/versions/${await versionOf(entry.alice)}/status`, undefined, bob))
    await notFound(await send("GET", `/v2/versions/${await versionOf(entry.bare)}/status`, undefined, bob))
  },
  "POST /v2/versions/batch-status": async () => {
    const [mine, theirs] = [await versionOf(entry.bob), await versionOf(entry.alice)]
    const body = await ok<{ data: readonly Json[] }>(await send("POST", "/v2/versions/batch-status", { version_ids: [mine, theirs] }, bob))
    expect(body.data[0]).toMatchObject({ version_id: mine, entry_id: entry.bob.entry_id })
    expect(body.data[1]).toEqual({ version_id: theirs, error: { code: "not_found" } })
  },
  "GET /v2/jobs/:job_id": async () => {
    expect((await send("GET", `/v2/jobs/${entry.bob.job_id}`, undefined, bob)).status).toBe(200)
    await notFound(await send("GET", `/v2/jobs/${entry.alice.job_id}`, undefined, bob))
    // A subtree job started by an unscoped key of the same principal: its result contains paths the scoped key cannot
    // read.
    for (const path of ["/big/a.md", "/big/b.md"]) {
      expect((await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`, {
        method: "PUT", headers: keyHeaders(admin.token, { "content-type": "text/markdown" }), body: "x",
      }))).status).toBeLessThan(300)
    }
    const queued = await Promise.resolve(app.request(`/v2/spaces/${TREE_SPACE}/exports`, {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ path: "/big" }),
    }))
    const exportJob = await ok<{ job_id: string }>(queued, 202)
    expect(exportJob.job_id.startsWith("tjb_")).toBe(true)
    expect((await send("GET", `/v2/jobs/${exportJob.job_id}`)).status).toBe(200)
    await notFound(await send("GET", `/v2/jobs/${exportJob.job_id}`, undefined, bob))
  },
  "GET /v2/memories": async () => {
    const texts = async (token: string): Promise<string> =>
      JSON.stringify((await ok<{ data: readonly Json[] }>(await send("GET", `/v2/memories?space_id=${TREE_SPACE}`, undefined, token))).data)
    expect(await texts(alice)).toContain("boats")
    const mine = await texts(bob)
    expect(mine).not.toContain("boats")
    expect(mine).not.toContain(BARE_WORD)
    expect(await texts(admin.token)).toContain(BARE_WORD)
  },
  "GET /v2/memories/:memory_id": async () => {
    expect((await send("GET", `/v2/memories/${encodeURIComponent(aliceMemoryId)}`, undefined, alice)).status).toBe(200)
    await notFound(await send("GET", `/v2/memories/${encodeURIComponent(aliceMemoryId)}`, undefined, bob))
    await notFound(await send("GET", `/v2/memories/${encodeURIComponent(projectMemoryId)}`, undefined, bob))
  },
  "POST /v2/retrieval/search": async () => {
    const all = `${BOB_WORD} ${ALICE_WORD} ${SHARED_WORD} ${BARE_WORD} boats`
    const mine = await searchText("/v2/retrieval/search", { query: all, include: ["memory"] }, bob)
    expect(mine).toContain(BOB_WORD)
    expect(mine).toContain(SHARED_WORD)
    for (const hidden of [ALICE_WORD, BARE_WORD, "boats"]) expect(mine, hidden).not.toContain(hidden)
    // The caller's own filter is combined with the scope by AND and cannot select anything outside the scope.
    expect(await searchText("/v2/retrieval/search", { query: all, filter: { metadata: { customer: "alice" } } }, bob)).not.toContain(ALICE_WORD)
    expect(await searchText("/v2/retrieval/search", { query: all }, admin.token)).toContain(ALICE_WORD)
  },
  "POST /v2/retrieval/context": async () => {
    const all = `${BOB_WORD} ${ALICE_WORD} ${SHARED_WORD} ${BARE_WORD} boats`
    for (const tier of ["fast", "standard"]) {
      const mine = await searchText("/v2/retrieval/context", { task: all, tier }, bob)
      expect(mine, tier).toContain(BOB_WORD)
      for (const hidden of [ALICE_WORD, BARE_WORD, "boats"]) expect(mine, `${tier} ${hidden}`).not.toContain(hidden)
    }
  },
  "POST /v2/retrieval/context/:pack_id/feedback": async () => {
    const mine = await ok<{ pack_id: string; items: readonly { citation_id: string }[] }>(await send("POST", "/v2/retrieval/context", { task: BOB_WORD, tier: "fast" }, bob))
    expect((await send("POST", `/v2/retrieval/context/${mine.pack_id}/feedback`, { used_citation_ids: mine.items.slice(0, 1).map((item) => item.citation_id) }, bob)).status).toBe(204)
    const theirs = await ok<{ pack_id: string; items: readonly { citation_id: string }[] }>(await send("POST", "/v2/retrieval/context", { task: ALICE_WORD, tier: "fast" }))
    // A pack created by another key: a scoped key cannot report on it and gets the same 404 as a nonexistent one
    // (details in `key-metadata-scope-lanes.test.ts`).
    await notFound(await send("POST", `/v2/retrieval/context/${theirs.pack_id}/feedback`, { used_citation_ids: theirs.items.slice(0, 1).map((item) => item.citation_id) }, alice))
  },
  "POST /v2/retrieval/answer": async () => {
    const all = `${BOB_WORD} ${ALICE_WORD} ${BARE_WORD}`
    const mine = JSON.stringify(await ok(await send("POST", "/v2/retrieval/answer", { question: all, tier: "fast" }, bob)))
    expect(mine).toContain(BOB_WORD)
    expect(mine).not.toContain(ALICE_WORD)
    expect(mine).not.toContain(BARE_WORD)
    const owner = JSON.stringify(await ok(await send("POST", "/v2/retrieval/answer", { question: all, tier: "fast" })))
    expect(owner).toContain(ALICE_WORD)
  },
  // The knowledge layer: every count, name and text passes the per-entry predicate, which carries the scope, before it is
  // aggregated. What is outside the scope changes nothing and cannot be read.
  "GET /v2/spaces/:space_id/knowledge": async () => {
    const map = async (token: string): Promise<{ facts: { count: number }; sources: { files: number }; tables: { items: readonly { path?: string }[] } }> =>
      ok(await send("GET", `${KNOWLEDGE}?view=full`, undefined, token))
    const [mine, all] = [await map(bob), await map(admin.token)]
    expect(mine.tables.items.map((table) => table.path)).toEqual(["/kb/bob-orders.csv"])
    expect(all.tables.items.map((table) => table.path)).toEqual(expect.arrayContaining(["/kb/alice-orders.csv", "/kb/bob-orders.csv"]))
    expect(mine.facts.count).toBeGreaterThan(0)
    expect(mine.facts.count).toBeLessThan(all.facts.count)
    expect(mine.sources.files).toBeLessThan(all.sources.files)
    for (const hidden of ["alice-orders", "alice-plan", "boats", kb.aliceDoc, kb.aliceCsv]) expect(JSON.stringify(mine), hidden).not.toContain(hidden)
  },
  "GET /v2/spaces/:space_id/knowledge/items": async () => {
    const items = async (token: string, query: string): Promise<string> =>
      JSON.stringify(await ok(await send("GET", `${KNOWLEDGE}/items?limit=50&budget_tokens=8000${query}`, undefined, token)))
    const facts = await items(bob, "")
    expect(facts).toContain("Bob prefers trains")
    expect(facts).not.toContain("boats")
    expect(await items(admin.token, "")).toContain("boats")
    const tables = await items(bob, "&type=table")
    expect(tables).toContain(kb.bobCsv)
    expect(tables).not.toContain(kb.aliceCsv)
    const attention = await items(bob, "&type=attention")
    for (const hidden of ["alice-orders", "alice-plan", kb.aliceDoc, kb.aliceCsv]) expect(attention, hidden).not.toContain(hidden)
    // A search by meaning goes through the retrieval pipeline and its authorization recheck.
    const found = await items(bob, `&query=${encodeURIComponent("who prefers boats or trains")}`)
    expect(found).not.toContain("boats")
  },
  // Entities: the scope narrows them through the facts; the three-way case with typed facts (Space-bound
  // key, read root, metadata scope) is `knowledge-entities.test.ts`. Here: what the scoped key lists is a subset of the
  // full list, and an entity only the full list holds is 404 to it.
  "GET /v2/spaces/:space_id/knowledge/entities": async () => {
    type Page = { data: readonly { id: string; fact_count: number }[] }
    const [mine, all] = [await ok<Page>(await send("GET", `${KNOWLEDGE}/entities?limit=100`, undefined, bob)), await ok<Page>(await send("GET", `${KNOWLEDGE}/entities?limit=100`))]
    const full = new Map(all.data.map((entity) => [entity.id, entity.fact_count]))
    for (const entity of mine.data) expect(entity.fact_count).toBeLessThanOrEqual(full.get(entity.id) ?? -1)
    expect(JSON.stringify(mine)).not.toContain("boats")
  },
  "GET /v2/knowledge/entities/:entity_id": async () => {
    type Page = { data: readonly { id: string }[] }
    const mine = new Set((await ok<Page>(await send("GET", `${KNOWLEDGE}/entities?limit=100`, undefined, bob))).data.map((entity) => entity.id))
    for (const entity of (await ok<Page>(await send("GET", `${KNOWLEDGE}/entities?limit=100`))).data) {
      const response = await send("GET", `/v2/knowledge/entities/${entity.id}`, undefined, bob)
      if (mine.has(entity.id)) expect(JSON.stringify(await ok(response))).not.toContain("boats")
      else await notFound(response)
    }
    await notFound(await send("GET", "/v2/knowledge/entities/ent_00000000000000000000000000000000", undefined, bob))
  },
  "GET /v2/knowledge/items/:item_id": async () => {
    const list = await ok<{ data: readonly { id: string; text: string }[] }>(await send("GET", `${KNOWLEDGE}/items?limit=50`))
    const boats = list.data.find((item) => item.text.includes("boats"))
    const trains = list.data.find((item) => item.text.includes("trains"))
    if (boats === undefined || trains === undefined) throw new Error(JSON.stringify(list.data))
    const item = (id: string): string => `/v2/knowledge/items/${encodeURIComponent(id)}`
    await notFound(await send("GET", `${item(boats.id)}?view=evidence`, undefined, bob))
    const evidence = JSON.stringify(await ok(await send("GET", `${item(boats.id)}?view=evidence`, undefined, alice)))
    expect(evidence).toContain("/kb/alice-plan.md")
    expect(evidence).not.toContain("/kb/bob")
    expect((await send("GET", item(trains.id), undefined, bob)).status).toBe(200)
    await notFound(await send("GET", item(`table:${kb.aliceCsv}:0`), undefined, bob))
    expect((await send("GET", item(`table:${kb.bobCsv}:0`), undefined, bob)).status).toBe(200)
  },
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate": async () => {
    const aggregate = (entryId: string, token: string): Promise<Response> =>
      send("POST", `${KNOWLEDGE}/tables/${entryId}/aggregate`, { op: "sum", column: "units" }, token)
    expect(await ok(await aggregate(kb.bobCsv, bob))).toMatchObject({ computed: true, value: "15", entry_id: kb.bobCsv })
    await notFound(await aggregate(kb.aliceCsv, bob))
    expect((await aggregate(kb.aliceCsv, admin.token)).status).toBe(200)
  },
  "POST /v2/spaces/:space_id/ingest": async () => {
    // Without a label the write gets the first value of the scope: the writer can read it back and alice cannot.
    const written = await ingestText("Bob wrote this through his own key: pangolino.", { topic: "notes" }, bob)
    const mine = await ok<{ metadata: Json }>(await send("GET", `/v2/entries/${written.entry_id}`, undefined, bob))
    expect(mine.metadata).toEqual({ topic: "notes", customer: "bob" })
    await notFound(await send("GET", `/v2/entries/${written.entry_id}`, undefined, alice))
    // Search right after the write, while it is still in the fresh buffer: the writer finds it and alice does not.
    expect(await searchText("/v2/retrieval/search", { query: "pangolino" }, bob)).toContain("pangolino")
    expect(await searchText("/v2/retrieval/search", { query: "pangolino" }, alice)).not.toContain("pangolino")
    // Writing the same value explicitly is allowed; writing as shared or as someone else is 403 and writes nothing.
    expect((await send("POST", INGEST, { kind: "text", text: "same value is fine", metadata: { customer: "bob" } }, bob)).status).toBe(202)
    const count = async (): Promise<number> => (await fixture.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM entries")).rows[0]?.n ?? -1
    const before = await count()
    for (const other of ["shared", "alice", ["bob", "alice"]]) {
      expect(await failureOf(await send("POST", INGEST, { kind: "text", text: "tapirette must not land", metadata: { customer: other } }, bob)))
        .toMatchObject({ status: 403, code: "outside_metadata_scope", field: "metadata.customer", action: "omit_scope_metadata_keys" })
    }
    expect(await count()).toBe(before)
  },
}

test("every route on the allowlist has a case", () => {
  expect(Object.keys(CASES).toSorted()).toEqual([...METADATA_SCOPE_ROUTES].toSorted())
})

test.each(Object.keys(CASES))("%s: outside the scope it does not exist, inside it is visible", async (route) => {
  const run = CASES[route]
  if (run === undefined) throw new Error(route)
  await run()
}, 60_000)

test("knowledge layer: INDEX.md and both source dossiers stay closed to a scoped key, its own documents included", async () => {
  const closed = [
    `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/.mirabase/knowledge/INDEX.md")}`,
    `/v2/entries/${kb.bobDoc}/dossier`,
    `/v2/spaces/${TREE_SPACE}/files/dossier?path=${encodeURIComponent("/kb/bob-plan.md")}`,
  ]
  for (const route of closed) {
    expect(await failureOf(await send("GET", route, undefined, bob)), route)
      .toMatchObject({ status: 403, code: "scoped_key_route_unavailable", action: "use_unscoped_key" })
    // Control: the same reads with an unscoped key.
    expect((await send("GET", route)).status, route).toBe(200)
  }
})

test.each([
  ["做梦关闭", undefined], ["做梦打开", { MIRABASE_MEMORY_DREAMING: "on" }],
  // The relations read, the graph walk and the profile are not on the allowlist: a scoped key gets 403 on each.
  ["记忆关系与画像打开", { MIRABASE_MEMORY_LINKING: "on", MIRABASE_MEMORY_PROFILE: "on" }],
  // Task records are not on the allowlist either: a scoped key gets 403.
  ["任务记录打开", { MIRABASE_EXPERIENCE: "on" }],
])("%s: every other route in the route table answers 403 to a scoped key", async (_label, extra) => {
  const target = extra === undefined ? app : fixture.appWithEnv({ ...ENV, ...extra })
  if (extra !== undefined && "MIRABASE_MEMORY_PROFILE" in extra) {
    expect(target.routes.map((route) => `${route.method} ${route.path}`)).toEqual(expect.arrayContaining([
      "GET /v2/memories/:memory_id/related", "POST /v2/spaces/:space_id/memory/graph", "GET /v2/spaces/:space_id/profile",
    ]))
  }
  const allowed = new Set(METADATA_SCOPE_ROUTES)
  const routes = [...new Set(target.routes
    .filter((route) => ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(route.method) && !route.path.includes("*"))
    .filter((route) => route.path.startsWith("/v2/") || route.path === "/mcp")
    .map((route) => `${route.method} ${route.path}`))]
  const denied = routes.filter((route) => !allowed.has(route))
  // The allowlist names no nonexistent route: such a line would protect nothing and go unnoticed.
  for (const route of allowed) expect(routes, route).toContain(route)
  expect(denied.length).toBeGreaterThan(80)
  for (const route of denied) {
    const [method = "GET", pattern = ""] = route.split(" ")
    const path = pattern.replaceAll(/:[a-z_0-9]+/gu, "x")
    const response = await Promise.resolve(target.request(path, {
      method, headers: keyHeaders(bob), ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
    }))
    expect(await failureOf(response), route).toMatchObject({ status: 403, code: "scoped_key_route_unavailable" })
  }
})

test("control: an unscoped key reads all of it, and no route applies this restriction to a key without a scope", async () => {
  for (const which of ["bob", "alice", "shared", "bare"] as const) {
    expect((await send("GET", `/v2/entries/${entry[which].entry_id}`)).status, which).toBe(200)
  }
  expect((await send("GET", `/v2/spaces/${TREE_SPACE}/tree`)).status).toBe(200)
})
