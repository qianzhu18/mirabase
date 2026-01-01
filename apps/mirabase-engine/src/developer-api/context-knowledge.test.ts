import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Knowledge items in the context pack (`MIRABASE_CONTEXT_KNOWLEDGE`, `recall/context-router/knowledge-facts.ts`): with
// the knowledge layer on, a task passage whose distilled document fact covers it is packed as that fact (its quote,
// the statement attached, source counts). Real routes, keys, database and worker; the distiller and reranker are
// scripted.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
  MIRABASE_KNOWLEDGE_MAP: "on",
}
const ON = { ...ENV, MIRABASE_CONTEXT_KNOWLEDGE: "on" }
const OFF = { ...ENV, MIRABASE_CONTEXT_KNOWLEDGE: "off" }
const SPACE = `/v2/spaces/${TREE_SPACE}`
const CONTEXT = "/v2/retrieval/context"

const SCRIPT: readonly (readonly [quote: string, id: string, statement: string])[] = [
  ["The cart cache TTL is 300 seconds", "ttl", "The cart cache TTL is 300 seconds"],
  ["Releases ship on 2026-10-03", "release", "Releases ship on 2026-10-03"],
  // The docs quickstart's file: a fact from its second line only.
  ["Tina owns the checklist.", "checklist", "Tina owns the launch checklist"],
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = SCRIPT.flatMap(([quote, id, statement]) => !event.text.includes(quote) ? [] : [{
      id, kind: "decision", statement, polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Memory = { readonly id: string; readonly text: string; readonly sources?: { readonly files: number; readonly independent: number } }
type Item = {
  readonly entry_id: string; readonly version_id: string; readonly text: string; readonly path?: string
  readonly selected_by: string; readonly memory?: Memory
}
type Pack = { readonly items: readonly Item[]; readonly tokens_used: number; readonly route: { readonly rules_fired: readonly string[] }; readonly rendered?: { readonly text: string } }
type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }

let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>>): Promise<Opened> {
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

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

async function write(at: Opened, path: string, text: string): Promise<string> {
  const response = await at.app.request(`${SPACE}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: text,
  })
  expect(response.status, await response.clone().text()).toBeLessThan(300)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry: { id: string } }).entry.id
}

const CACHE = "# Cache design\n\nThe cart cache TTL is 300 seconds. Eviction is least recently used across every node of the cart service fleet.\n\nReleases ship on 2026-10-03.\n"

const pack = (at: Opened, task: string, extra: Readonly<Record<string, unknown>> = {}, token?: string): Promise<Pack> =>
  send(at, "POST", CONTEXT, { task, render: "compact", ...extra }, token).then((response) => ok<Pack>(response))

const knowledgeItems = (body: Pack): readonly Item[] => body.items.filter((item) => item.selected_by === "knowledge")

describe("knowledge items in the context pack", () => {
  test("on: the passage becomes the fact's quote, cited by the same entry and version, with the statement and source counts", async () => {
    const at = await open(ON)
    const ids = [await write(at, "/design/cache.md", CACHE), await write(at, "/design/cache-copy.md", CACHE)]
    const body = await pack(at, "What is the cart cache TTL?")
    // The two byte-identical files are one item (the other is named in its `duplicate` flag).
    const item = knowledgeItems(body).find((candidate) => ids.includes(candidate.entry_id))
    expect(item, JSON.stringify(body.items)).toBeDefined()
    expect(item?.text).toBe("The cart cache TTL is 300 seconds.")
    expect(item?.memory).toMatchObject({ text: "The cart cache TTL is 300 seconds", sources: { files: 2, independent: 1 } })
    expect(body.route.rules_fired.some((rule) => rule.startsWith("knowledge:items:"))).toBe(true)
    expect(body.rendered?.text).toContain("Fact: as quoted · in 2 files, 1 independent")
    // The citation resolves: the quote stands at that version of that file.
    const read = await send(at, "GET", `${SPACE}/files?path=${encodeURIComponent(item?.path ?? "")}&version=${item?.version_id ?? ""}`)
    expect(read.status).toBe(200)
    expect(await read.text()).toContain(item?.text ?? "-")
  })

  test("off, or without the knowledge map: the pack is the passage as before, and on costs fewer tokens", async () => {
    const task = "What is the cart cache TTL?"
    const on = await open(ON)
    await write(on, "/design/cache.md", CACHE)
    const withKnowledge = await pack(on, task)
    await on.fixture.close()
    opened = undefined
    for (const env of [OFF, { ...ON, MIRABASE_KNOWLEDGE_MAP: "off" }]) {
      const at = await open(env)
      await write(at, "/design/cache.md", CACHE)
      const body = await pack(at, task)
      expect(knowledgeItems(body)).toEqual([])
      expect(body.route.rules_fired.some((rule) => rule.startsWith("knowledge:"))).toBe(false)
      expect(body.items.some((item) => item.text.includes("Eviction is least recently used"))).toBe(true)
      expect(withKnowledge.tokens_used).toBeLessThan(body.tokens_used)
      await at.fixture.close()
      opened = undefined
    }
  })

  test("a passage the fact does not cover stays a passage", async () => {
    const at = await open(ON)
    await write(at, "/design/cache.md", CACHE.replace("\n\nReleases", " Releases"))
    const body = await pack(at, "cart cache TTL and eviction policy across the fleet")
    expect(knowledgeItems(body)).toEqual([])
    expect(body.items.some((item) => item.text.includes("least recently used"))).toBe(true)
  })

  test("the docs quickstart: a fact quoting one line does not replace a passage whose other line answers the task", async () => {
    const at = await open(ON)
    await write(at, "/notes/launch.md", "The launch is on March 14.\nTina owns the checklist.\n")
    for (const extra of [{}, { render: "json" }]) {
      const body = await pack(at, "When is the launch, and who owns the checklist?", extra)
      expect(knowledgeItems(body)).toEqual([])
      expect(body.items.some((item) => item.text.includes("March 14") && item.text.includes("Tina owns the checklist")), JSON.stringify(body.items)).toBe(true)
    }
    // Asked about the line the fact quotes, the passage still becomes the knowledge item.
    const narrow = await pack(at, "Who owns the checklist?")
    expect(knowledgeItems(narrow).map((item) => item.text)).toEqual(["Tina owns the checklist."])
  })

  test("as_of: nothing is replaced and the rule says why", async () => {
    const at = await open(ON)
    await write(at, "/design/cache.md", CACHE)
    const body = await pack(at, "What is the cart cache TTL?", { as_of: new Date(Date.now() + 1000).toISOString() })
    expect(knowledgeItems(body)).toEqual([])
    expect(body.route.rules_fired).toContain("knowledge:skipped:as_of")
  })

  test("a forgotten fact is no knowledge item; the passage comes back", async () => {
    const at = await open(ON)
    const cache = await write(at, "/design/cache.md", CACHE)
    const first = knowledgeItems(await pack(at, "What is the cart cache TTL?")).find((item) => item.entry_id === cache)
    expect(first?.memory?.id).toBeDefined()
    const forget = await send(at, "DELETE", `/v2/memories/${encodeURIComponent(first?.memory?.id ?? "")}`)
    expect(forget.status, await forget.clone().text()).toBeLessThan(300)
    await processUntilIdle(at.fixture.engine)
    const after = await pack(at, "What is the cart cache TTL?")
    expect(knowledgeItems(after)).toEqual([])
    expect(JSON.stringify(after.items.map((item) => item.memory))).not.toContain(first?.memory?.id ?? "-")
  })

  test("a member with a read root: source counts cover only what the member can read", async () => {
    const at = await open(ON)
    await write(at, "/design/cache.md", CACHE)
    await write(at, "/hidden/cache-copy.md", CACHE)
    await ok(await send(at, "PUT", `${SPACE}/members/principal-carol`, { role: "viewer", read_root: "/design" }))
    const carol = await at.fixture.seedKey({ principalId: "principal-carol", capabilities: ["knowledge:read"] })
    const owner = knowledgeItems(await pack(at, "What is the cart cache TTL?"))
    expect(owner.map((item) => item.memory?.sources?.files)).toContain(2)
    const member = await pack(at, "What is the cart cache TTL?", {}, carol.token)
    const items = knowledgeItems(member)
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) expect(item.memory?.sources).toEqual({ files: 1, independent: 1 })
    expect(JSON.stringify(member)).not.toContain("/hidden")
  })

  test("a key with a metadata scope and a Space-narrowed key: copies they cannot read are not counted", async () => {
    const at = await open(ON)
    const put = async (path: string, metadata: Readonly<Record<string, string>>, space = TREE_SPACE): Promise<void> => {
      const response = await at.app.request(`/v2/spaces/${space}/files?path=${encodeURIComponent(path)}&metadata=${encodeURIComponent(JSON.stringify(metadata))}`, {
        method: "PUT", headers: keyHeaders(at.admin.token, { "content-type": "text/markdown" }), body: CACHE,
      })
      expect(response.status, await response.clone().text()).toBeLessThan(300)
      await processUntilIdle(at.fixture.engine)
    }
    await put("/a/cache.md", { customer: "a" })
    await put("/b/cache.md", { customer: "b" })
    const other = await ok<{ id: string }>(await send(at, "POST", "/v2/spaces", { name: "private" }), 201)
    await put("/c/cache.md", { customer: "a" }, other.id)
    const scoped = await ok<{ token: string }>(await send(at, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: "scoped", metadata_scope: { customer: "a" }, grant_capabilities: ["knowledge:read"],
    }), 201)
    const narrowed = await at.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    const owner = knowledgeItems(await pack(at, "What is the cart cache TTL?", { space_ids: [TREE_SPACE] }))
    expect(owner.map((item) => item.memory?.sources?.files)).toContain(2)
    const scopedItems = knowledgeItems(await pack(at, "What is the cart cache TTL?", { space_ids: [TREE_SPACE] }, scoped.token))
    expect(scopedItems.length).toBeGreaterThan(0)
    for (const item of scopedItems) expect(item.memory?.sources).toEqual({ files: 1, independent: 1 })
    const narrowedPack = await pack(at, "What is the cart cache TTL?", {}, narrowed.token)
    for (const item of knowledgeItems(narrowedPack)) expect(item.memory?.sources?.files).toBe(2)
    expect(JSON.stringify(narrowedPack)).not.toContain(other.id)
  })
})
