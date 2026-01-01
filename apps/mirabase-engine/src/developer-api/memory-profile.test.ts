import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { LLMS_TXT_LINKING, LLMS_TXT_PROFILE } from "../cloud-api/resources/developer-llms-memory-graph.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { recordRoundTrips, statementsOf } from "../testing/round-trips.js"
import { resolveDeveloperApiConfig } from "./config.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// The profile of a Space (`MIRABASE_MEMORY_PROFILE`) and, on the same fixture, the attribute revision edge read as
// `updates` (`MIRABASE_MEMORY_LINKING`). Real routes, keys and database; the distiller is scripted and counted, so
// "a read calls no model" is an assertion.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}
const ON = { ...ENV, MIRABASE_MEMORY_PROFILE: "on", MIRABASE_MEMORY_LINKING: "on" }
const PROFILE = `/v2/spaces/${TREE_SPACE}/profile`
const PROFILE_FILE = `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/.mirabase/memory/PROFILE.md")}`
/** Statements per request (key lookup and access event included), pinned so a change shows up in review. */
const STATEMENT_BUDGET = { profile: 14, related: 13, deep: 15 }
const DAY_MS = 86_400_000
const T0 = Date.parse("2026-03-01T09:00:00Z")

type Scripted = {
  readonly id: string; readonly kind: string; readonly statement: string; readonly status?: string
  readonly attribute?: readonly [name: string, object: string, category: string, subject?: string]
}

const SCRIPT: readonly (readonly [quote: string, fact: Scripted])[] = [
  ["I live in Paris", { id: "lives-paris", kind: "profile", statement: "User lives in Paris", attribute: ["lives_in", "Paris", "city"] }],
  ["I moved to Berlin", { id: "lives-berlin", kind: "profile", statement: "User lives in Berlin", attribute: ["lives_in", "Berlin", "city"] }],
  ["I prefer short answers", { id: "short", kind: "preference", statement: "User prefers short answers" }],
  ["I will run a marathon", { id: "marathon", kind: "commitment", statement: "User will run a marathon" }],
  ["I should book the venue", { id: "venue", kind: "task", statement: "User should book the venue", status: "planned" }],
  ["I booked the flights", { id: "flights", kind: "task", statement: "User booked the flights", status: "completed" }],
  ["I always review on Fridays", { id: "fridays", kind: "workflow", statement: "User reviews on Fridays" }],
  ["My manager is Dana", { id: "manager", kind: "decision", statement: "User's manager is Dana", attribute: ["managed_by", "Dana", "person"] }],
  ["Acme is on the pro plan", { id: "acme", kind: "decision", statement: "Acme is on the pro plan", attribute: ["plan", "pro", "plan", "Acme"] }],
  ["The wifi was slow", { id: "wifi", kind: "experience", statement: "The office wifi was slow" }],
]

/** Not seeded by `seed`: a document fact typed as `profile`, and a forget request. */
const EXTRA: readonly (readonly [quote: string, fact: Scripted])[] = [
  ["The developer docs are at docs.example.com", { id: "docs", kind: "profile", statement: "The developer docs are at docs.example.com" }],
  ["My favourite editor is Helix", { id: "helix", kind: "preference", statement: "User's favourite editor is Helix" }],
  ["Please forget that my favourite editor is Helix", {
    id: "forget-helix", kind: "directive", statement: "The user asked the assistant to forget that their favourite editor is Helix",
    attribute: ["forget", "Helix", "", "user"],
  }],
]

let modelCalls = 0

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    modelCalls += 1
    const event = promptEvent(prompt)
    const memoryFacts = [...SCRIPT, ...EXTRA].flatMap(([quote, fact]) => !event.text.includes(quote) ? [] : [{
      id: fact.id, kind: fact.kind, statement: fact.statement, ...(fact.status === undefined ? {} : { status: fact.status }),
      ...(fact.attribute === undefined ? {} : {
        predicate: { name: fact.attribute[0], subject: fact.attribute[3] ?? "user", object: fact.attribute[1], category: fact.attribute[2], cardinality: "single" },
      }),
      polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Item = {
  readonly id: string; readonly text: string; readonly kind: string; readonly basis: string; readonly status: string
  readonly attribute?: string; readonly replaces?: { readonly id: string; readonly text: string }; readonly sources: number; readonly stale?: boolean
}
type Profile = {
  readonly space_id: string; readonly scope: string; readonly etag: string; readonly tokens: number; readonly truncated: boolean
  readonly updated_at?: string
  readonly sections: readonly { readonly name: string; readonly title: string; readonly items: readonly Item[] }[]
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
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token, headers), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function say(at: Opened, content: string, day: number, space = TREE_SPACE): Promise<string> {
  const response = await send(at, "POST", `/v2/spaces/${space}/ingest`, {
    kind: "conversation", session_id: `profile-${String(day)}-${String(content.length)}`,
    messages: [{ role: "user", content: `${content} these days.`, timestamp: T0 + day * DAY_MS }],
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry_id: string }).entry_id
}

const profile = async (at: Opened, query = "", token?: string): Promise<Profile> => ok<Profile>(await send(at, "GET", `${PROFILE}${query}`, undefined, token))

const lines = (read: Profile): Readonly<Record<string, readonly string[]>> =>
  Object.fromEntries(read.sections.map((section) => [section.name, section.items.map((item) => item.text)]))

const itemOf = (read: Profile, text: string): Item => {
  const found = read.sections.flatMap((section) => section.items).find((item) => item.text === text)
  if (found === undefined) throw new Error(`no line: ${text}`)
  return found
}

/** Every quote of the script, one conversation each, in order. */
async function seed(at: Opened): Promise<Readonly<Record<string, string>>> {
  const entries: Record<string, string> = {}
  for (const [index, [quote, fact]] of SCRIPT.entries()) entries[fact.id] = await say(at, quote, index)
  return entries
}

describe("the profile is a view of memories", () => {
  test("sections by kind and attribute, current values only, each line a readable memory with its source", async () => {
    const at = await open()
    const entries = await seed(at)
    const calls = modelCalls
    const read = await profile(at)
    expect(read).toMatchObject({ space_id: TREE_SPACE, scope: "project", truncated: false })
    expect(lines(read)).toEqual({
      identity: ["User lives in Berlin"],
      preferences: ["User prefers short answers"],
      goals: expect.arrayContaining(["User will run a marathon", "User should book the venue"]),
      ways_of_working: ["User reviews on Fridays"],
      relationships: ["User's manager is Dana"],
    })
    // A finished task, another subject's attribute and an experience are not profile lines.
    expect(JSON.stringify(read)).not.toMatch(/flights|Acme|wifi/u)
    const berlin = itemOf(read, "User lives in Berlin")
    expect(berlin).toMatchObject({ basis: "stated", status: "confirmed", attribute: "lives_in", sources: 1, kind: "profile" })
    expect(berlin.replaces?.text).toBe("User lives in Paris")
    expect(berlin).not.toHaveProperty("stale")

    // Every line points back to a version and a sentence of its source.
    for (const item of read.sections.flatMap((section) => section.items)) {
      const memory = await ok<{ id: string; text: string }>(await send(at, "GET", `/v2/memories/${encodeURIComponent(item.id)}`))
      expect(memory.text).toBe(item.text)
      const provenance = await ok<{ sources: readonly { entry_id: string; version_id: string; quote?: string }[] }>(
        await send(at, "GET", `/v2/memories/${encodeURIComponent(item.id)}/provenance`))
      expect(provenance.sources[0]?.version_id).toBeDefined()
      expect(provenance.sources[0]?.quote).toBeDefined()
    }
    expect(Object.values(entries)).toContain(berlin.id.split(":")[1])
    expect(modelCalls).toBe(calls)

    // The same edge read as a relation: the new value updates the old one, by rule.
    const related = await ok<{ data: readonly { relation: string; direction: string; origin: string; memory: { text: string; valid_to?: string } }[] }>(
      await send(at, "GET", `/v2/memories/${encodeURIComponent(berlin.id)}/related`))
    expect(related.data).toMatchObject([{ relation: "updates", direction: "out", origin: "rule", memory: { text: "User lives in Paris" } }])
    expect(related.data[0]?.memory.valid_to).toBeDefined()
  })

  test("Markdown, the virtual file and the ETag are the same content; nothing changed gives 304", async () => {
    const at = await open()
    await say(at, "I prefer short answers", 1)
    const written = await ok<{ id: string }>(await send(at, "POST", "/v2/memories", { space_id: TREE_SPACE, kind: "preference", text: "Answer in Chinese", scope: "project" }), 201)
    const json = await send(at, "GET", PROFILE)
    const read = await ok<Profile>(json)
    expect(json.headers.get("etag")).toBe(read.etag)
    // Written by hand comes first.
    expect(lines(read)).toEqual({ preferences: ["Answer in Chinese", "User prefers short answers"] })
    expect(itemOf(read, "Answer in Chinese")).toMatchObject({ id: written.id, basis: "written", sources: 1 })

    const markdown = await send(at, "GET", PROFILE, undefined, at.admin.token, { accept: "text/markdown" })
    expect(markdown.status).toBe(200)
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
    expect(markdown.headers.get("etag")).toBe(read.etag)
    const text = await markdown.text()
    expect(text).toBe(`# Profile\n\n## Preferences\n\n- Answer in Chinese [p1]\n- User prefers short answers [p2]\n\n## References\n\n[p1]: ${written.id}\n[p2]: ${itemOf(read, "User prefers short answers").id}\n`)
    const file = await send(at, "GET", PROFILE_FILE)
    expect(file.status, await file.clone().text()).toBe(200)
    expect(await file.text()).toBe(text)
    expect((await send(at, "PUT", PROFILE_FILE, undefined)).status).toBeGreaterThanOrEqual(400)
    // `view=text` is 422 `validation_error`, on purpose not `view_not_available`: the MCP file tools retry the latter
    // with `view=raw`, and that is the only thing between the public knowledge-repository transport and this file.
    const asText = await send(at, "GET", `${PROFILE_FILE}&view=text`)
    expect(asText.status).toBe(422)
    expect((await asText.json() as { error: { code: string } }).error.code).toBe("validation_error")

    expect((await send(at, "GET", PROFILE, undefined, at.admin.token, { "if-none-match": read.etag })).status).toBe(304)
    expect((await send(at, "GET", PROFILE_FILE, undefined, at.admin.token, { "if-none-match": read.etag })).status).toBe(304)
    expect(await profile(at)).toEqual(read)
  })

  test("sections, max_tokens and candidates", async () => {
    const at = await open()
    await seed(at)
    expect(Object.keys(lines(await profile(at, "?sections=goals,identity")))).toEqual(["identity", "goals"])
    const tight = await profile(at, "?max_tokens=30")
    expect(tight.truncated).toBe(true)
    expect(tight.tokens).toBeLessThanOrEqual(30)
    expect(tight.sections.flatMap((section) => section.items).length).toBeLessThan(6)
    // An unreviewed line is listed only when asked for.
    const short = itemOf(await profile(at), "User prefers short answers")
    await at.fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'pending' WHERE id = $1", [short.id])
    expect(lines(await profile(at))).not.toHaveProperty("preferences")
    expect(itemOf(await profile(at, "?include=candidates"), "User prefers short answers")).toMatchObject({ status: "candidate" })
  })
})

describe("only memories about the user", () => {
  test("a fact distilled from an ingested web page stays out of the profile, though it is a memory", async () => {
    const at = await open()
    await seed(at)
    const written = await at.app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/docs/links.md")}`, {
      method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: "The developer docs are at docs.example.com\n",
    })
    expect(written.status, await written.clone().text()).toBe(201)
    // The test fixture fetches no real pages, so the stored page is a written file marked as an ingested page
    // (`source_type` `web`, what `kind: "url"` stores).
    const pageId = (await written.json() as { entry: { id: string } }).entry.id
    await at.fixture.admin.query("UPDATE entries SET source_type = 'web' WHERE id = $1", [pageId])
    await processUntilIdle(at.fixture.engine)
    const memories = await ok<{ data: readonly { text: string }[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`))
    expect(memories.data.map((memory) => memory.text)).toContain("The developer docs are at docs.example.com")
    const read = await profile(at)
    expect(Object.values(lines(read)).flat()).not.toContain("The developer docs are at docs.example.com")
    expect(lines(read)["identity"]).toContain("User lives in Berlin")
  })

  test("a forget request is neither a profile line nor a listed memory; it stays under /v2/forget-requests", async () => {
    const at = await open()
    await say(at, "My favourite editor is Helix", 1)
    await say(at, "Please forget that my favourite editor is Helix", 2)
    const directive = await ok<{ data: readonly { id: string; kind: string; text: string }[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}&kind=directive`))
    expect(directive.data.map((memory) => memory.kind)).toEqual(["directive"])
    const listed = await ok<{ data: readonly { kind: string; text: string }[] }>(await send(at, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`))
    expect(listed.data.map((memory) => memory.kind)).not.toContain("directive")
    expect(listed.data.map((memory) => memory.text).join("\n")).not.toContain("Helix")
    const read = await profile(at)
    expect(JSON.stringify(read)).not.toContain("Helix")
    const requests = await ok<{ data: readonly { id: string }[] }>(await send(at, "GET", `/v2/forget-requests?space_id=${TREE_SPACE}`))
    expect(requests.data.map((request) => request.id)).toEqual([directive.data[0]?.id])
  })
})

describe("the profile follows its sources", () => {
  test("trash, restore, forget, correct and purge each change the next read and its ETag", async () => {
    const at = await open()
    const entries = await seed(at)
    const before = await profile(at)
    const berlin = itemOf(before, "User lives in Berlin")

    // Trash the Berlin conversation: the line goes, and Paris is current again.
    expect((await send(at, "DELETE", `/v2/entries/${String(entries["lives-berlin"])}`)).status).toBeLessThan(300)
    await processUntilIdle(at.fixture.engine)
    const trashed = await profile(at)
    expect(lines(trashed)["identity"]).toEqual(["User lives in Paris"])
    expect(trashed.etag).not.toBe(before.etag)
    await ok(await send(at, "POST", `/v2/entries/${String(entries["lives-berlin"])}/restore`))
    await processUntilIdle(at.fixture.engine)
    const restored = await profile(at)
    // The line is back under its id. (The revision edge to Paris is relinked by the cell's next distillation, an
    // existing boundary of attribute revisions; until then both values are listed.)
    expect(lines(restored)["identity"]).toContain("User lives in Berlin")
    expect(itemOf(restored, "User lives in Berlin").id).toBe(berlin.id)
    expect(restored.etag).not.toBe(trashed.etag)

    // Forget a line: gone, for good.
    const marathon = itemOf(restored, "User will run a marathon")
    await ok(await send(at, "DELETE", `/v2/memories/${encodeURIComponent(marathon.id)}`))
    await processUntilIdle(at.fixture.engine)
    expect(lines(await profile(at))["goals"]).toEqual(["User should book the venue"])

    // Correct a line: the replacement is a written memory, the old statement does not return.
    const fridays = itemOf(restored, "User reviews on Fridays")
    await ok(await send(at, "POST", `/v2/memories/${encodeURIComponent(fridays.id)}/correct`, { text: "User reviews on Mondays" }))
    await processUntilIdle(at.fixture.engine)
    const corrected = await profile(at)
    expect(JSON.stringify(corrected)).not.toContain("Fridays")

    // Purge the source of the preference: the line is gone with it.
    expect((await send(at, "POST", `/v2/entries/${String(entries["short"])}/purge`)).status).toBe(202)
    await processUntilIdle(at.fixture.engine)
    expect(lines(await profile(at))).not.toHaveProperty("preferences")
  })

  test("a line whose quote left the source is marked stale until the next distillation", async () => {
    const at = await open()
    await say(at, "I prefer short answers", 1)
    const item = itemOf(await profile(at), "User prefers short answers")
    await at.fixture.admin.query("UPDATE memory_provenance SET state = 'stale' WHERE memory_id = $1", [item.id])
    expect(itemOf(await profile(at), "User prefers short answers").stale).toBe(true)
  })
})

describe("who can read it", () => {
  test("only what the caller can read: another Space, a narrowed key, a read root, a metadata scope, an agent's cell", async () => {
    const at = await open()
    await say(at, "I prefer short answers", 1)
    const other = (await ok<{ id: string }>(await send(at, "POST", "/v2/spaces", { name: "Other person" }), 201)).id
    await say(at, "I will run a marathon", 2, other)
    expect(lines(await profile(at))).toEqual({ preferences: ["User prefers short answers"] })
    expect(lines(await ok<Profile>(await send(at, "GET", `/v2/spaces/${other}/profile`)))).toEqual({ goals: ["User will run a marathon"] })

    // A key narrowed to the other Space cannot read this one's profile.
    const bound = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [other] })
    expect((await send(at, "GET", PROFILE, undefined, bound.token)).status).toBe(404)
    expect(lines(await ok<Profile>(await send(at, "GET", `/v2/spaces/${other}/profile`, undefined, bound.token)))).toEqual({ goals: ["User will run a marathon"] })

    // A member with a read root reads no pathless conversation: an empty profile that says nothing about what exists.
    await ok(await send(at, "POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "mkdir", path: "/team" }] }))
    await ok(await send(at, "PUT", `/v2/spaces/${TREE_SPACE}/members/principal-carol`, { role: "editor", read_root: "/team" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol" })
    const scoped = await profile(at, "", carol.token)
    expect(scoped).toMatchObject({ sections: [], truncated: false })
    expect(scoped).not.toHaveProperty("updated_at")
    expect(await profile(at, "?include=candidates", carol.token)).toMatchObject({ sections: [] })

    // A key with a metadata scope is refused, on the route and on the file.
    const labelled = await ok<{ token: string }>(await send(at, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "acme" },
      grant_capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "memory:candidate", "memory:confirm"],
    }), 201)
    for (const route of [PROFILE, PROFILE_FILE]) {
      const refused = await send(at, "GET", route, undefined, labelled.token)
      expect(refused.status).toBe(403)
      expect((await refused.json() as { error: { code: string } }).error.code).toBe("scoped_key_route_unavailable")
    }

    // Private memories of an agent are in `scope=agent` only, and only for those who can read them.
    await at.fixture.admin.query("UPDATE principals SET roles = ARRAY['agent'] WHERE id = 'principal-editor'")
    await ok(await send(at, "PUT", `/v2/spaces/${TREE_SPACE}/members/principal-editor`, { role: "editor", write_mode: "direct" }))
    const agent = await at.fixture.seedKey({ principalId: "principal-editor" })
    await ok(await send(at, "POST", "/v2/memories", { space_id: TREE_SPACE, kind: "preference", text: "Agent keeps drafts private", scope: "agent" }, agent.token), 201)
    expect(lines(await profile(at, "?scope=agent", agent.token))).toEqual({ preferences: ["Agent keeps drafts private"] })
    expect(JSON.stringify(await profile(at, "", agent.token))).not.toContain("drafts")
    expect(JSON.stringify(await profile(at, "?scope=agent", carol.token))).not.toContain("drafts")
  })
})

describe("the request", () => {
  test("bad parameters are 422 with the field", async () => {
    const at = await open()
    for (const [query, field] of [["?scope=account", "scope"], ["?sections=hobbies", "sections"], ["?max_tokens=0", "max_tokens"],
      ["?max_tokens=2001", "max_tokens"], ["?include=inferred", "include"], ["?limit=3", "limit"]] as const) {
      const response = await send(at, "GET", `${PROFILE}${query}`)
      expect(response.status, query).toBe(422)
      expect((await response.json() as { error: { field?: string } }).error.field, query).toBe(field)
    }
  })

  test("with the switch off there is no route and no file", async () => {
    const at = await open(ENV)
    expect((await send(at, "GET", PROFILE)).status).toBe(404)
    expect((await send(at, "GET", PROFILE_FILE)).status).not.toBe(200)
    expect((await send(at, "GET", `/v2/memories/x/related`)).status).toBe(404)
  })
})

describe("the same reads elsewhere", () => {
  type Rpc = { readonly result?: { readonly content?: readonly { readonly text: string }[]; readonly tools?: readonly { readonly name: string }[]; readonly isError?: boolean }; readonly error?: { readonly code: number } }
  const rpc = async (at: Opened, method: string, params?: unknown, target = at.app): Promise<Rpc> => {
    const response = await Promise.resolve(target.request("/mcp", {
      method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
    }))
    expect(response.status, await response.clone().text()).toBe(200)
    return await response.json() as Rpc
  }
  const called = async (at: Opened, name: string, args: unknown): Promise<Record<string, unknown>> => {
    const reply = await rpc(at, "tools/call", { name, arguments: args })
    expect(reply.error, JSON.stringify(reply)).toBeUndefined()
    expect(reply.result?.isError, JSON.stringify(reply.result)).not.toBe(true)
    return JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>
  }

  test("MCP: the two tools are listed only with their switch on, and return the compact text", async () => {
    const at = await open()
    await say(at, "I live in Paris", 1)
    await say(at, "I moved to Berlin", 2)
    const names = async (target: ApiKeyFixture["app"]): Promise<readonly string[]> =>
      ((await rpc(at, "tools/list", undefined, target)).result?.tools ?? []).map((tool) => tool.name)
    const baseline = await names(at.fixture.appWithEnv(ENV))
    expect(baseline).not.toContain("mira.profile.get")
    expect(baseline).not.toContain("mira.memory.related")
    expect(await names(at.app)).toEqual([...baseline, "mira.memory.related", "mira.profile.get"])
    expect(await names(at.fixture.appWithEnv({ ...ENV, MIRABASE_MEMORY_PROFILE: "on" }))).toEqual([...baseline, "mira.profile.get"])
    expect((await rpc(at, "tools/call", { name: "mira.profile.get", arguments: {} }, at.fixture.appWithEnv(ENV))).error).toMatchObject({ code: -32_601 })

    const read = await called(at, "mira.profile.get", { space_id: TREE_SPACE })
    const berlin = itemOf(await profile(at), "User lives in Berlin")
    expect(read["profile"]).toBe(`# Profile\n\n## Identity\n\n- User lives in Berlin [p1]\n\n## References\n\n[p1]: ${berlin.id}\n`)
    expect(read).toMatchObject({ truncated: false, etag: (await profile(at)).etag })
    const related = await called(at, "mira.memory.related", { memory_id: berlin.id })
    expect(related).toMatchObject({ memory_id: berlin.id, has_more: false })
    expect(related["related"]).toEqual([`updates → User lives in Paris (${berlin.replaces?.id ?? ""})`])
  })

  test("/llms.txt gains a section per switch and is the baseline with both off; a bad value does not start", async () => {
    const at = await open()
    const llms = async (env: Readonly<Record<string, string>>): Promise<string> => (await at.fixture.appWithEnv(env).request("/llms.txt")).text()
    const baseline = await llms(ENV)
    expect(await llms({ ...ENV, MIRABASE_MEMORY_LINKING: "off", MIRABASE_MEMORY_PROFILE: "off" })).toBe(baseline)
    expect(await llms({ ...ENV, MIRABASE_MEMORY_LINKING: "on" })).toBe(baseline + LLMS_TXT_LINKING)
    expect(await llms({ ...ENV, MIRABASE_MEMORY_PROFILE: "on" })).toBe(baseline + LLMS_TXT_PROFILE)
    expect(await llms(ON)).toBe(baseline + LLMS_TXT_LINKING + LLMS_TXT_PROFILE)
    for (const name of ["MIRABASE_MEMORY_LINKING", "MIRABASE_MEMORY_PROFILE"]) {
      expect(() => at.fixture.appWithEnv({ ...ENV, [name]: "yes" })).toThrow(`${name} must be on or off`)
    }
    // Without the developer API the switches are not read at all.
    // (Asked of the configuration itself: the open build's test app always turns the developer API on.)
    expect(resolveDeveloperApiConfig({ MIRABASE_MEMORY_LINKING: "yes", MIRABASE_MEMORY_PROFILE: "yes" })).toBeUndefined()
  })

  test("statement budget: a profile read and a one-hop relation read, with no model call", async () => {
    const at = await open()
    await say(at, "I live in Paris", 1)
    await say(at, "I moved to Berlin", 2)
    await say(at, "I prefer short answers", 3)
    const berlin = itemOf(await profile(at), "User lives in Berlin")
    const calls = modelCalls
    const recorder = recordRoundTrips()
    try {
      const measure = async (route: string): Promise<{ readonly statements: number; readonly ms: number }> => {
        await ok(await send(at, "GET", route))
        recorder.take()
        const started = performance.now()
        await ok(await send(at, "GET", route))
        return { statements: statementsOf(recorder.take()).length, ms: performance.now() - started }
      }
      const read = await measure(PROFILE)
      const related = await measure(`/v2/memories/${encodeURIComponent(berlin.id)}/related`)
      const deep = await measure(`/v2/memories/${encodeURIComponent(berlin.id)}/related?depth=3&include=evidence`)
      console.info(`memory-graph budget: profile ${String(read.statements)} statements ${read.ms.toFixed(1)} ms; related ${String(related.statements)} statements ${related.ms.toFixed(1)} ms; related depth 3 with evidence ${String(deep.statements)} statements ${deep.ms.toFixed(1)} ms`)
      expect({ profile: read.statements, related: related.statements, deep: deep.statements }).toEqual(STATEMENT_BUDGET)
    } finally {
      recorder.stop()
    }
    expect(modelCalls).toBe(calls)
  })
})
