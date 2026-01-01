import { afterEach, describe, expect, test } from "vitest"

import type { AuthContext } from "../access/auth/index.js"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { bounded, KNOWLEDGE_STATEMENT_TIMEOUT_MS } from "../cloud-api/knowledge-view.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordRoundTrips, statementsOf } from "../testing/round-trips.js"
import { resolveDeveloperApiConfig } from "./config.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// The source dossier (`cloud-api/source-dossier.ts`, behind `MIRABASE_KNOWLEDGE_MAP`): `GET /v2/entries/{id}/dossier`
// and `GET /v2/spaces/{s}/files/dossier?path=`. Real routes, keys, database and worker; the distiller is scripted and
// counted, so "a read calls no model" is an assertion. Same style as `knowledge-map.test.ts`.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const ON = { ...ENV, MIRABASE_KNOWLEDGE_MAP: "on" }
const SPACE = `/v2/spaces/${TREE_SPACE}`
const byPath = (path: string, space = TREE_SPACE): string => `/v2/spaces/${space}/files/dossier?path=${encodeURIComponent(path)}`
const byId = (id: string): string => `/v2/entries/${id}/dossier`
/**
 * Statements per request (key lookup and access event included), pinned so a change shows up in review. Review
 * added two: the statement timeout of the one connection the sections are read on (M1), and the Space's forget requests
 * read for the head of a document (m3; not for a conversation, whose text-derived fields are withheld instead).
 */
const STATEMENT_BUDGET = { by_id: 19, by_path: 21 }

type Scripted = { readonly id: string; readonly kind: string; readonly statement: string; readonly validFrom?: string }

const SCRIPT: readonly (readonly [quote: string, fact: Scripted])[] = [
  ["The cart cache TTL is 300 seconds", { id: "ttl", kind: "decision", statement: "The cart cache TTL is 300 seconds" }],
  ["Releases ship on 2026-10-03", { id: "release", kind: "workflow", statement: "Releases ship on 2026-10-03", validFrom: "2026-10-03T00:00:00Z" }],
  ["Deploys run on Tuesdays", { id: "deploys", kind: "workflow", statement: "Deploys run on Tuesdays" }],
  ["The secret budget is 900 dollars", { id: "secret", kind: "decision", statement: "The secret budget is 900 dollars" }],
]

let modelCalls = 0
/** When a forget request is said: after every document of a test was written. */
const LATER = `${String(new Date().getUTCFullYear() + 1)}-01-05T09:00:00Z`

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    modelCalls += 1
    const event = promptEvent(prompt)
    const memoryFacts: unknown[] = SCRIPT.flatMap(([quote, fact]) => !event.text.includes(quote) ? [] : [{
      id: fact.id, kind: fact.kind, statement: fact.statement, ...(fact.validFrom === undefined ? {} : { validFrom: fact.validFrom }),
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
    }])
    if (event.text.includes("forget the launch date")) {
      memoryFacts.push({
        id: "forget_launch", kind: "directive", statement: "User asked to forget the launch date.", status: "active", validFrom: LATER,
        predicate: { name: "forget", subject: "user", object: "launch", category: "attribute", cardinality: "single" },
        polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote: "forget the launch date" }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Json = Record<string, unknown>
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>> = ON): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

type WriteOptions = { readonly space?: string; readonly metadata?: Json; readonly type?: string; readonly session?: string }

async function write(at: Opened, path: string, text: string, options: WriteOptions = {}): Promise<string> {
  const query = [
    `path=${encodeURIComponent(path)}`,
    ...(options.metadata === undefined ? [] : [`metadata=${encodeURIComponent(JSON.stringify(options.metadata))}`]),
    ...(options.session === undefined ? [] : [`session_id=${encodeURIComponent(options.session)}`]),
  ].join("&")
  const response = await at.app.request(`/v2/spaces/${options.space ?? TREE_SPACE}/files?${query}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": options.type ?? "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

const CACHE_V1 = "# Cache design 2026-09-30\n\nThe cart cache TTL is 300 seconds.\n"
const CACHE = "# Cache design 2026-10-01\n\nThe cart cache TTL is 300 seconds.\nReleases ship on 2026-10-03.\n"
const ORDERS = "date,region,units\n2026-10-01,north,10 台\n2026-10-02,south,5 台\n2026-11-01,north,7 台\n"

type Seeded = { readonly cache: string; readonly twin: string; readonly archived: string; readonly notes: string; readonly deploy: string; readonly orders: string }

/**
 * The corpus: a document written twice (the first time in session `sess-1`), a byte-identical copy of its current
 * version, a copy through `tree/operations`, another file of the same session, a runbook and a CSV.
 */
async function seed(at: Opened): Promise<Seeded> {
  const cache = await write(at, "/design/cache.md", CACHE_V1, { session: "sess-1", metadata: { team: "core" } })
  await write(at, "/design/cache.md", CACHE)
  const twin = await write(at, "/design/cache-twin.md", CACHE)
  const copied = await ok<{ copies: { path: string; entry_id: string }[] }>(
    await send(at, "POST", `${SPACE}/tree/operations`, { operations: [{ op: "copy", from: "/design/cache.md", to: "/design/archive/cache.md" }] }))
  await processUntilIdle(at.fixture.engine)
  const archived = copied.copies[0]?.entry_id ?? ""
  return {
    cache, twin, archived,
    notes: await write(at, "/design/notes.md", "# Notes\n\nWritten in the same session.\n", { session: "sess-1" }),
    deploy: await write(at, "/runbooks/deploy.md", "# Deploys\n\nDeploys run on Tuesdays.\n"),
    orders: await write(at, "/sales/orders.csv", ORDERS, { type: "text/csv" }),
  }
}

type Relation = { rule: string; entry_id: string; version_id: string; path?: string; title: string; shared_statements?: number }
type Dossier = Json & {
  entry_id: string
  version_id: string
  stored_by: { versions: number; data: Json[] }
  metadata: Json
  processing: { knowledge_state: string; jobs: (Json & { processors: Json[] })[]; outputs: Json; memory?: Json }
  time: Json & { stated: Json; facts: Json }
  relations: Relation[]
  usage: Json & { scope: string; reads: { total: number; by: Json[] }; retrievals: { total: number; scanned: number; by: Json[] } }
}

const rulesOf = (dossier: Dossier): ReadonlyMap<string, readonly string[]> => {
  const map = new Map<string, string[]>()
  for (const relation of dossier.relations) map.set(relation.rule, [...(map.get(relation.rule) ?? []), relation.entry_id])
  return map
}

async function insertProviderCall(at: Opened, entryId: string, stage: string, provider: string, model: string): Promise<void> {
  const job = (await at.fixture.admin.query<{ id: string }>(
    "SELECT j.id FROM jobs AS j JOIN entries AS e ON e.id = j.entry_id WHERE j.entry_id = $1 AND j.version_id = e.current_version_id AND j.stage = 'index' LIMIT 1",
    [entryId],
  )).rows[0]
  if (job === undefined) throw new Error("no index job")
  await at.fixture.admin.query(
    `INSERT INTO provider_call_events (id, tenant, stage, provider, model, total_tokens, units, unit, estimated, outcome, job_id, created_at, latency_ms)
     SELECT $1, j.tenant, $2, $3, $4, 120, 1, 'calls', FALSE, 'ok', j.id, j.updated_at, 35 FROM jobs AS j WHERE j.id = $5`,
    [`pce_${stage}_${job.id}`, stage, provider, model, job.id],
  )
}

describe("switch", () => {
  test("off: both routes 404; startup rejects a bad provider-names value", async () => {
    const at = await open(ENV)
    const ids = await seed(at)
    expect((await send(at, "GET", byId(ids.cache))).status).toBe(404)
    expect((await send(at, "GET", byPath("/design/cache.md"))).status).toBe(404)
    expect(() => resolveDeveloperApiConfig({ ...FILE_ENV, MIRABASE_DOSSIER_PROVIDER_NAMES: "yes" })).toThrow(/MIRABASE_DOSSIER_PROVIDER_NAMES/u)
    expect(resolveDeveloperApiConfig({ ...FILE_ENV, MIRABASE_DOSSIER_PROVIDER_NAMES: "on" })).toBeDefined()
  })
})

describe("sections", () => {
  test("a document: stored_by, metadata, processing, time and relations; by id and by path agree; no model call", async () => {
    const at = await open()
    const ids = await seed(at)
    const calls = modelCalls
    const dossier = await ok<Dossier>(await send(at, "GET", byId(ids.cache)))
    expect(modelCalls).toBe(calls)

    // stored_by: two versions, newest first; the first in session sess-1; the admin sees the key and its name.
    expect(dossier.stored_by.versions).toBe(2)
    expect(dossier.stored_by.data.map((row) => row["operation"])).toEqual(["update", "create"])
    expect(dossier.stored_by.data[1]).toMatchObject({ session_id: "sess-1", key_id: at.admin.id, key_name: "test key", principal_id: "principal-alice" })
    expect(dossier.stored_by.data[0]).not.toHaveProperty("session_id")
    for (const row of dossier.stored_by.data) expect(Object.keys(row)).not.toContain("prefix")

    // metadata
    expect(dossier.metadata).toMatchObject({
      title: "cache.md", path: "/design/cache.md", source_type: "file", media_type: "text/markdown", size_bytes: Buffer.byteLength(CACHE),
      labels: { team: "core" }, memory_exclude: false,
    })
    expect(dossier.metadata["sha256"]).toMatch(/^[0-9a-f]{64}$/u)
    expect(dossier.metadata).not.toHaveProperty("url")

    // processing: every job of the current version succeeded; outputs as recorded.
    expect(dossier.processing.knowledge_state).toBe("indexed")
    const stages = dossier.processing.jobs.map((job) => job["stage"])
    expect(stages).toEqual(expect.arrayContaining(["parse", "index", "publish", "distill"]))
    for (const job of dossier.processing.jobs) {
      expect(job).toMatchObject({ status: "succeeded" })
      expect(job["finished_at"]).toEqual(expect.any(String))
      expect(job["elapsed_ms"]).toEqual(expect.any(Number))
    }
    expect(dossier.processing.outputs).toMatchObject({
      // Summaries are off in this fixture (`MIRABASE_AUTO_SUMMARIZE=off`): none is recorded, so none is claimed.
      summary: "absent", outline: 1, language: "en", facts: { count: 2, confirmed: expect.any(Number), candidate: expect.any(Number), superseded: 0 },
    })
    expect(dossier.processing.outputs["chunks"]).toBeGreaterThan(0)
    expect(dossier.processing.outputs["embedding_dimensions"]).toEqual(expect.any(Number))
    expect(dossier.processing.memory).toMatchObject({ state: "ready" })

    // time: write times apart from the dates the text states.
    expect(dossier.time["written_at"]).toBe((dossier.stored_by.data[1] as Json)["written_at"])
    expect(dossier.time["modified_at"]).toBe((dossier.stored_by.data[0] as Json)["written_at"])
    expect(dossier.time.stated).toEqual({ document_date: "2026-10-01", in_text: ["2026-10-01", "2026-10-03"], scanned_chars: [...CACHE.trim()].length })
    expect(dossier.time.facts).toMatchObject({ with_valid_from: 1, with_valid_to: 0, superseded: 0, earliest_valid_from: expect.stringMatching(/^2026-10-03T/u) })

    // relations, each with its rule.
    const rules = rulesOf(dossier)
    expect(rules.get("same_bytes")?.toSorted()).toEqual([ids.archived, ids.twin].toSorted())
    expect(rules.get("copied_to")).toEqual([ids.archived])
    expect(rules.get("same_session")).toEqual([ids.notes])
    expect(rules.get("shared_facts")?.toSorted()).toEqual([ids.archived, ids.twin].toSorted())
    expect(dossier.relations.find((relation) => relation.rule === "shared_facts")).toMatchObject({ shared_statements: 2 })
    expect([...rules.values()].flat()).not.toContain(ids.deploy)
    expect(dossier.relations.find((relation) => relation.entry_id === ids.twin)).toMatchObject({ path: "/design/cache-twin.md", title: "cache-twin.md" })
    expect(dossier).not.toHaveProperty("topics")

    // The copy names its origin.
    const archived = await ok<Dossier>(await send(at, "GET", byPath("/design/archive/cache.md")))
    expect(rulesOf(archived).get("copy_of")).toEqual([ids.cache])
    expect(archived.stored_by.data[0]).toMatchObject({ operation: "copy" })

    // By path: the same dossier (usage aside: the first read is now on record).
    const viaPath = await ok<Dossier>(await send(at, "GET", byPath("/design/cache.md")))
    expect({ ...viaPath, usage: null }).toEqual({ ...dossier, usage: null })
  })

  test("a CSV: tables with detected headers; parameters are checked", async () => {
    const at = await open()
    const ids = await seed(at)
    const orders = await ok<Dossier>(await send(at, "GET", byId(ids.orders)))
    expect(orders.metadata).toMatchObject({ media_type: "text/csv", path: "/sales/orders.csv" })
    expect(orders.processing.outputs["tables"]).toEqual([{ rows: 3, columns: 3, header_detected: true }])
    expect(orders.relations).toEqual([])
    for (const query of ["days=0", "days=91", "days=x", "branch=main", "nope=1", "days=3&days=4"]) {
      expect((await send(at, "GET", `${byId(ids.orders)}?${query}`)).status, query).toBe(422)
    }
    expect((await send(at, "GET", `${byPath("/sales/orders.csv")}&branch=main`)).status).toBe(422)
    expect((await send(at, "GET", `/v2/spaces/${TREE_SPACE}/files/dossier`)).status).toBe(422)
    expect((await send(at, "GET", byPath("/sales/nope.csv"))).status).toBe(404)
    expect((await ok<Dossier>(await send(at, "GET", `${byId(ids.orders)}?days=7`))).usage["window_days"]).toBe(7)
  })

  test("usage: reads and retrievals; a plain key sees only its own rows and no other caller's attribution", async () => {
    const at = await open()
    const ids = await seed(at)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    expect((await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent("/design/cache.md")}`)).status).toBe(200)
    expect((await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent("/design/cache.md")}`, undefined, carol.token)).status).toBe(200)
    // A retrieval trace citing the source, as search, context and answer write them.
    await at.fixture.admin.query(
      `INSERT INTO recall_traces (id, tenant, principal_id, question, mode, citations, retrieval, key_id)
       VALUES ('trace-dossier-1', 'tenant-acme', 'principal-alice', '', 'context', $1::jsonb, '{}'::jsonb, $2)`,
      [JSON.stringify([{ entry_id: ids.cache, version_id: "v", citation_id: "c1", source: "knowledge" }]), at.admin.id],
    )

    const admin = await ok<Dossier>(await send(at, "GET", byId(ids.cache)))
    expect(admin.usage.scope).toBe("all")
    const principals = admin.usage.reads.by.map((group) => group["principal_id"])
    expect(principals).toEqual(expect.arrayContaining(["principal-alice", "principal-carol"]))
    expect(admin.usage.reads.by.find((group) => group["principal_id"] === "principal-carol")).toMatchObject({ key_id: carol.id, key_name: "test key", count: 1 })
    expect(admin.usage.retrievals).toMatchObject({ total: 1, by: [{ principal_id: "principal-alice", key_id: at.admin.id, count: 1 }] })
    expect(admin.usage).toHaveProperty("memory_served")
    // The dossier's own reads are not use of the source.
    expect((await ok<Dossier>(await send(at, "GET", byId(ids.cache)))).usage.reads).toEqual(admin.usage.reads)

    const own = await ok<Dossier>(await send(at, "GET", byId(ids.cache), undefined, carol.token))
    expect(own.usage.scope).toBe("own")
    expect(own.usage.reads).toEqual({ total: 1, by: [expect.objectContaining({ principal_id: "principal-carol", key_id: carol.id, count: 1 })] })
    expect(own.usage.retrievals).toMatchObject({ total: 0, by: [] })
    expect(own.usage).not.toHaveProperty("memory_served")
    // Alice wrote the versions: Carol sees that they exist, not which key or client wrote them.
    for (const version of own.stored_by.data) {
      for (const field of ["key_id", "key_name", "client", "client_name", "client_version", "principal_id"]) expect(version).not.toHaveProperty(field)
    }
    const serialized = JSON.stringify(own)
    expect(serialized).not.toContain(at.admin.id)
    expect(serialized).not.toContain("principal-alice")
  })

  test("processors: neutral labels by default, provider and model only with the switch", async () => {
    const hidden = await open()
    const ids = await seed(hidden)
    await insertProviderCall(hidden, ids.cache, "embed_index", "dashscope", "secret-embedder-v9")
    const plain = await ok<Dossier>(await send(hidden, "GET", byId(ids.cache)))
    const index = plain.processing.jobs.find((job) => job["stage"] === "index")
    expect(index?.processors).toEqual([expect.objectContaining({ stage: "embed_index", processor: expect.stringMatching(/^embedding:\d+$/u), calls: 1, errors: 0, outcome: "ok", tokens: 120, latency_ms: 35 })])
    expect(JSON.stringify(plain)).not.toMatch(/dashscope|secret-embedder/u)
    await hidden.fixture.close()
    opened = undefined

    const named = await open({ ...ON, MIRABASE_DOSSIER_PROVIDER_NAMES: "on" })
    const again = await seed(named)
    await insertProviderCall(named, again.cache, "embed_index", "dashscope", "secret-embedder-v9")
    const shown = await ok<Dossier>(await send(named, "GET", byId(again.cache)))
    expect(shown.processing.jobs.find((job) => job["stage"] === "index")?.processors)
      .toEqual([expect.objectContaining({ processor: expect.stringMatching(/^embedding:/u), provider: "dashscope", model: "secret-embedder-v9" })])
  })
})

describe("no leakage", () => {
  /** The dossier as the narrowed caller reads it, comparable before and after: the request id is dropped. */
  async function read(at: Opened, token: string, route: string): Promise<Json> {
    const response = await send(at, "GET", route, undefined, token)
    const body = await response.json() as Json
    if (typeof body["error"] === "object" && body["error"] !== null) delete (body["error"] as Json)["request_id"]
    return { status: response.status, body }
  }

  test("a Space-narrowed key: writes in another Space change nothing", async () => {
    const at = await open()
    const ids = await seed(at)
    const other = await ok<{ id: string }>(await send(at, "POST", "/v2/spaces", { name: "private" }), 201)
    const narrowed = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const before = await read(at, narrowed.token, byId(ids.cache))
    expect(before["status"]).toBe(200)
    // A narrowed key is not a request-log reader: its principal's other key (which wrote the versions) is not named.
    const body = before["body"] as Dossier
    expect(body.usage.scope).toBe("own")
    for (const version of body.stored_by.data) expect(version).not.toHaveProperty("key_id")
    expect(JSON.stringify(body)).not.toContain(at.admin.id)
    const secret = await write(at, "/design/cache.md", CACHE, { space: other.id, session: "sess-1" })
    await write(at, "/secret/plan.md", "The secret budget is 900 dollars.\n", { space: other.id, session: "sess-1" })
    expect(await read(at, narrowed.token, byId(ids.cache))).toEqual(before)
    // Ids and timestamps are hex and digits: only names and ids are compared.
    expect(JSON.stringify(before)).not.toMatch(/secret/u)
    expect(JSON.stringify(before)).not.toContain(secret)
    expect((await send(at, "GET", byId(secret), undefined, narrowed.token)).status).toBe(404)
    expect((await send(at, "GET", byPath("/design/cache.md", other.id), undefined, narrowed.token)).status).toBe(404)
  })

  test("a member with a read root: sources outside it are never related, and invisible is the same 404 as missing", async () => {
    const at = await open()
    const ids = await seed(at)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    const before = await read(at, carol.token, byId(ids.cache))
    expect(before["status"]).toBe(200)
    // A byte-identical twin, a file of the same session and a copy, all outside /design.
    const twin = await write(at, "/secret/cache.md", CACHE, { session: "sess-1" })
    await write(at, "/secret/plan.md", "The secret budget is 900 dollars.\n", { session: "sess-1" })
    await ok(await send(at, "POST", `${SPACE}/tree/operations`, { operations: [{ op: "copy", from: "/design/cache.md", to: "/secret/copy.md" }] }))
    await processUntilIdle(at.fixture.engine)
    // The admin sees them related; Carol's dossier is unchanged.
    const admin = await ok<Dossier>(await send(at, "GET", byId(ids.cache)))
    expect(rulesOf(admin).get("same_bytes")).toContain(twin)
    expect(rulesOf(admin).get("same_session")).toContain(twin)
    expect(await read(at, carol.token, byId(ids.cache))).toEqual(before)
    expect(JSON.stringify(before)).not.toMatch(/secret|runbooks|sales/u)
    for (const hidden of [twin, ids.deploy, ids.orders]) expect(JSON.stringify(before)).not.toContain(hidden)
    const missing = await read(at, carol.token, byId("ent_doesnotexist"))
    expect(await read(at, carol.token, byId(ids.deploy))).toEqual(missing)
    expect(await read(at, carol.token, byId(twin))).toEqual(missing)
    expect((missing["status"])).toBe(404)
    expect((await send(at, "GET", byPath("/runbooks/deploy.md"), undefined, carol.token)).status).toBe(404)
  })

  test("a key with a metadata scope: both routes are closed to it", async () => {
    const at = await open()
    const ids = await seed(at)
    const issued = await ok<{ token: string }>(await send(at, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { team: "core" }, grant_capabilities: ["knowledge:read"],
    }), 201)
    for (const route of [byId(ids.cache), byPath("/design/cache.md")]) {
      const response = await send(at, "GET", route, undefined, issued.token)
      expect(response.status, route).toBe(403)
      expect((await response.json() as { error: Json }).error).toMatchObject({ code: "scoped_key_route_unavailable" })
    }
  })
})

describe("forget requests", () => {
  test("a date stated in a sentence a forget request covers is not listed, nor counted in the language; undo brings it back", async () => {
    const at = await open()
    const plan = await write(at, "/plans/launch.md", "# Plan\n\nThe launch is on 2026-12-24.\nThe review is on 2026-10-05.\n")
    const before = await ok<Dossier>(await send(at, "GET", byId(plan)))
    expect(before.time.stated).toMatchObject({ in_text: ["2026-12-24", "2026-10-05"] })
    const said = await send(at, "POST", `${SPACE}/ingest`, { kind: "conversation", session_id: "s-1", messages: [
      { role: "user", content: "Please forget the launch date.", timestamp: LATER },
      { role: "assistant", content: "Noted.", timestamp: LATER },
    ] })
    expect(said.status, await said.clone().text()).toBe(202)
    await processUntilIdle(at.fixture.engine)
    const masked = await ok<Dossier>(await send(at, "GET", byId(plan)))
    expect(masked.time.stated).toMatchObject({ in_text: ["2026-10-05"] })
    expect(JSON.stringify(masked)).not.toContain("2026-12-24")
    // The same by path: the rule is the read's, not the route's.
    expect(JSON.stringify(await ok<Dossier>(await send(at, "GET", byPath("/plans/launch.md"))))).not.toContain("2026-12-24")
    const listed = await ok<{ data: { id: string }[] }>(await send(at, "GET", `/v2/forget-requests?space_id=${TREE_SPACE}`))
    expect(listed.data).toHaveLength(1)
    await ok(await send(at, "POST", `/v2/forget-requests/${encodeURIComponent(listed.data[0]?.id ?? "")}/undo`))
    expect((await ok<Dossier>(await send(at, "GET", byId(plan)))).time.stated).toMatchObject({ in_text: ["2026-12-24", "2026-10-05"] })
  })

  test("with forget requests only reported, the dates are listed as stored", async () => {
    const at = await open({ ...ON, MIRABASE_MEMORY_DIRECTIVES: "report" })
    const plan = await write(at, "/plans/launch.md", "# Plan\n\nThe launch is on 2026-12-24.\n")
    const said = await send(at, "POST", `${SPACE}/ingest`, { kind: "conversation", session_id: "s-1", messages: [
      { role: "user", content: "Please forget the launch date.", timestamp: LATER },
      { role: "assistant", content: "Noted.", timestamp: LATER },
    ] })
    expect(said.status).toBe(202)
    await processUntilIdle(at.fixture.engine)
    expect((await ok<Dossier>(await send(at, "GET", byId(plan)))).time.stated).toMatchObject({ in_text: ["2026-12-24"] })
  })
})

describe("cost", () => {
  test("zero writes: a dossier read writes no row but the access event", async () => {
    const at = await open()
    const ids = await seed(at)
    const tables = (await at.fixture.admin.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('access_events')`,
    )).rows.map((row) => row.name)
    await at.fixture.admin.query("CREATE TABLE dossier_write_audit (tbl TEXT NOT NULL, op TEXT NOT NULL)")
    await at.fixture.admin.query(`CREATE FUNCTION dossier_write_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO dossier_write_audit VALUES (TG_TABLE_NAME, TG_OP); RETURN NULL; END $$`)
    for (const table of tables) {
      await at.fixture.admin.query(`CREATE TRIGGER ${table}_dw_audit AFTER INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH STATEMENT EXECUTE FUNCTION dossier_write_audit_fn()`)
    }
    const events = async (): Promise<number> => Number((await at.fixture.admin.query<{ n: string }>(
      "SELECT count(*) AS n FROM access_events WHERE action = 'entry.dossier'")).rows[0]?.n ?? 0)
    const start = await events()
    await ok(await send(at, "GET", byId(ids.cache)))
    await ok(await send(at, "GET", byPath("/sales/orders.csv")))
    expect(await events()).toBe(start + 2)
    const writes = (await at.fixture.admin.query<{ write: string }>("SELECT DISTINCT tbl || ' ' || op AS write FROM dossier_write_audit")).rows.map((row) => row.write)
    // Key bookkeeping and the tenant lifecycle row that background fences insert with `ON CONFLICT DO NOTHING` are not
    // the dossier's writes (the same list as `knowledge-map.test.ts`; the fence fires now and then during the read).
    expect(writes.filter((write) => !/^(?:api_keys|api_usage_counters|api_request_logs|request_usage_hourly|tenant_lifecycle_state) /u.test(write))).toEqual([])
  })

  test("the dossier's statements run on one connection under the knowledge layer's statement timeout", async () => {
    const at = await open()
    const ids = await seed(at)
    const recorder = recordRoundTrips()
    try {
      expect((await send(at, "GET", byId(ids.cache))).status).toBe(200)
      const statements = statementsOf(recorder.take())
      const timeout = statements.findIndex((statement) => statement.includes("set_config('statement_timeout'"))
      const trace = statements.findIndex((statement) => statement.includes("/* dossier-retrievals */"))
      expect(timeout).toBeGreaterThanOrEqual(0)
      expect(statements.findIndex((statement) => statement.includes("/* dossier-sha */"))).toBeGreaterThan(timeout)
      expect(trace).toBeGreaterThan(timeout)
    } finally {
      recorder.stop()
    }
    // The helper itself: a statement past the timeout ends the read with 504 `deadline_exceeded`, not a held connection.
    const auth = { principal_id: "principal-alice", tenant_id: TREE_TENANT, roles: [], entitlements: [], capabilities: ["knowledge:read"] } as unknown as AuthContext
    await expect(bounded(at.fixture.engine, auth, (tx) => tx.query("SELECT pg_sleep(1)"), 50)).rejects.toMatchObject({ code: "deadline_exceeded", status: 504 })
    expect(await bounded(at.fixture.engine, auth, async (tx) => (await tx.query<{ t: string }>("SELECT current_setting('statement_timeout') AS t")).rows[0]?.t))
      .toBe(`${String(KNOWLEDGE_STATEMENT_TIMEOUT_MS / 1000)}s`)
  })

  test("statement budget per read, with no model call", async () => {
    const at = await open()
    const ids = await seed(at)
    const calls = modelCalls
    const recorder = recordRoundTrips()
    try {
      const measure = async (route: string): Promise<{ readonly statements: number; readonly ms: number }> => {
        expect((await send(at, "GET", route)).status).toBe(200)
        recorder.take()
        const started = performance.now()
        expect((await send(at, "GET", route)).status).toBe(200)
        const ms = performance.now() - started
        return { statements: statementsOf(recorder.take()).length, ms }
      }
      const id = await measure(byId(ids.cache))
      const path = await measure(byPath("/design/cache.md"))
      console.info(`dossier statement budget: ${JSON.stringify({ by_id: id, by_path: path })}`)
      expect({ by_id: id.statements, by_path: path.statements }).toEqual(STATEMENT_BUDGET)
    } finally {
      recorder.stop()
    }
    expect(modelCalls).toBe(calls)
  })
})
