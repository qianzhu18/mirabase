import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Credentials are masked. Distillation keeps codes and identifiers verbatim, so every read that returns memory or fact
// text masks credential-shaped values with the one definition the answer and context paths use
// (`cloud-api/content-secrets.ts`, switch `MIRABASE_ANSWER_MASK_SECRETS`, on by default). A code that is
// not credential-shaped (a renewal code, a ticket number) stays visible. Real routes, key, database and worker; the
// distiller is a stand-in that turns each line of the form "<subject> is|uses <value>" into one fact quoting that line.

const SECRET = "Tr0ub4dor-9921"
const CODE = "LYNX-58"
const CREDENTIAL_LINE = `The admin console uses password=${SECRET}.`
const CODE_LINE = `The Acme renewal code is ${CODE}.`
const DOC = `# Access\n\n${CREDENTIAL_LINE}\n${CODE_LINE}\n`
const PATH = "/ops/access.md"
const VAULT_KEY = "sk-ant-abcdefghijklmnop1234"
const VAULT_PATH = "/ops/vault.md"
const VAULT_DOC = `# Billing vault\n\nThe billing vault uses api_key: ${VAULT_KEY}\n`

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
  MIRABASE_MEMORY_DREAMING: "on",
  MIRABASE_MEMORY_LINKING: "on",
  MIRABASE_MEMORY_PROFILE: "on",
  MIRABASE_KNOWLEDGE_MAP: "on",
}

const FACT_LINE = /^(?:\[[^\]]+\] user: )?(.+? (?:is|uses) .+?)\.?$/u

/** One fact per matching line; the credential line gets a second fact on the same quote, so the two are related. */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const facts: Json[] = []
    for (const [index, raw] of event.text.split("\n").entries()) {
      const line = raw.trim()
      const sentence = FACT_LINE.exec(line)?.[1]
      if (sentence === undefined) continue
      const quote = line.replace(/^\[[^\]]+\] user: /u, "")
      facts.push({ id: `fact_${String(index)}`, kind: "profile", statement: `${sentence}.`, sources: [{ rawEventId: event.id, quote }] })
      if (line.includes("password=")) {
        facts.push({ id: `fact_${String(index)}_b`, kind: "profile", statement: "The admin console is protected by a password.", sources: [{ rawEventId: event.id, quote }] })
      }
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(env: Readonly<Record<string, string>> = ENV): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier("external"),
    engineOverrides: {
      distiller,
      reranker: { model: "mask", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function raw(o: Opened, method: string, path: string, body?: unknown, contentType = "application/json"): Promise<{ status: number; text: string }> {
  const response = await o.app.request(path, {
    method, headers: keyHeaders(o.admin.token, { "content-type": contentType }),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
  return { status: response.status, text: await response.text() }
}

async function read(o: Opened, method: string, path: string, body?: unknown): Promise<string> {
  const { status, text } = await raw(o, method, path, body)
  expect(status, `${method} ${path}: ${text.slice(0, 300)}`).toBeLessThan(300)
  return text
}

const file = (path: string) => `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(path)}`

/** The credential never leaves unmasked; when the code's fact is part of the answer, it is there as stored. */
function masked(label: string, text: string, codeExpected: boolean): void {
  expect(text, label).not.toContain(SECRET)
  if (codeExpected) expect(text, label).toContain(CODE)
}

async function seeded(o: Opened): Promise<{ readonly entry: string; readonly secretFact: string; readonly relatedFact: string; readonly codeFact: string }> {
  const receipt = JSON.parse(await read(o, "PUT", file(PATH), DOC)) as { entry: { id: string } }
  await processUntilIdle(o.fixture.engine)
  const ids = (await o.fixture.admin.query<{ id: string; statement: string }>(
    "SELECT id, statement FROM facts WHERE id LIKE $1 AND status <> 'deleted' ORDER BY id", [`distill:${receipt.entry.id}:%`],
  )).rows
  const idOf = (needle: string) => ids.find((row) => row.statement.includes(needle))?.id ?? ""
  return { entry: receipt.entry.id, secretFact: idOf(SECRET), relatedFact: idOf("protected by a password"), codeFact: idOf(CODE) }
}

describe("credentials in memory text are masked on every read; other codes stay", () => {
  test("stored as said: the fact keeps the credential, only reads mask it", async () => {
    const o = await open()
    const { secretFact } = await seeded(o)
    expect(secretFact).not.toBe("")
    const stored = (await o.fixture.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE id = $1", [secretFact])).rows[0]?.statement
    expect(stored).toContain(SECRET)
  })

  test("GET /v2/memories (list, by id, provenance) and the write receipts", async () => {
    const o = await open()
    const { secretFact, codeFact } = await seeded(o)
    masked("list", await read(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`), true)
    masked("by id", await read(o, "GET", `/v2/memories/${encodeURIComponent(secretFact)}`), false)
    expect(await read(o, "GET", `/v2/memories/${encodeURIComponent(secretFact)}`)).toContain("[redacted]")
    masked("by id (code)", await read(o, "GET", `/v2/memories/${encodeURIComponent(codeFact)}`), true)
    masked("provenance", await read(o, "GET", `/v2/memories/${encodeURIComponent(secretFact)}/provenance`), false)
    masked("create", await read(o, "POST", "/v2/memories", { space_id: TREE_SPACE, scope: "project", kind: "decision", text: `Remember the vault api_key: ${SECRET} and ticket ${CODE}.` }), true)
  })

  test("MEMORY.md, RECENT.md, PROFILE.md, the profile and INDEX.md", async () => {
    const o = await open()
    await seeded(o)
    // A project memory written directly is in MEMORY.md (distilled document facts are not, by design).
    await read(o, "POST", "/v2/memories", { space_id: TREE_SPACE, scope: "project", kind: "preference", text: `Deploys use the token api_key: ${SECRET} and runbook ${CODE}.` })
    await processUntilIdle(o.fixture.engine)
    masked("MEMORY.md", await read(o, "GET", file("/.mirabase/memory/MEMORY.md")), true)
    masked("RECENT.md", await read(o, "GET", file("/.mirabase/memory/RECENT.md")), true)
    masked("PROFILE.md", await read(o, "GET", file("/.mirabase/memory/PROFILE.md")), true)
    masked("profile", await read(o, "GET", `/v2/spaces/${TREE_SPACE}/profile`), true)
    masked("INDEX.md", await read(o, "GET", file("/.mirabase/knowledge/INDEX.md")), false)
  })

  test("related memories and the memory graph", async () => {
    const o = await open()
    const { secretFact, relatedFact } = await seeded(o)
    const related = await read(o, "GET", `/v2/memories/${encodeURIComponent(relatedFact)}/related`)
    expect(related, "the credential fact is related through the shared quote").toContain(secretFact)
    masked("related", related, false)
    masked("graph", await read(o, "POST", `/v2/spaces/${TREE_SPACE}/memory/graph`, { start: { memory_ids: [relatedFact] } }), false)
  })

  test("knowledge map, fact items (text and quote), one fact item with evidence windows", async () => {
    const o = await open()
    const { secretFact } = await seeded(o)
    masked("map", await read(o, "GET", `/v2/spaces/${TREE_SPACE}/knowledge?view=full`), false)
    const items = await read(o, "GET", `/v2/spaces/${TREE_SPACE}/knowledge/items?type=fact&limit=50`)
    masked("items", items, true)
    const id = ((JSON.parse(items) as { data: readonly { id: string; memory_id: string }[] }).data.find((item) => item.memory_id === secretFact))?.id
    expect(id).toBeDefined()
    masked("item evidence", await read(o, "GET", `/v2/knowledge/items/${encodeURIComponent(id ?? "")}?view=evidence`), false)
  })

  test("search with output memories, and the memory a passage hit carries", async () => {
    const o = await open()
    await seeded(o)
    masked("output memories", await read(o, "POST", "/v2/retrieval/search", { query: "admin console password renewal code", space_ids: [TREE_SPACE], output: "memories" }), true)
    const passages = JSON.parse(await read(o, "POST", "/v2/retrieval/search", { query: "admin console password", space_ids: [TREE_SPACE] })) as { data: readonly { memory?: unknown }[] }
    masked("hit memory", JSON.stringify(passages.data.map((hit) => hit.memory ?? null)), false)
  })

  test("POST /v2/retrieval/context: the memory of an item and the memory view are masked; the passage is the file's own", async () => {
    type Pack = {
      readonly items: readonly { readonly entry_id: string; readonly text: string; readonly memory?: { readonly text: string; readonly replaced_by?: { readonly text: string } } }[]
      readonly memory_view?: { readonly sections: readonly { readonly text: string }[] }
      readonly rendered?: { readonly text: string }
    }
    const o = await open()
    await seeded(o)
    // A file whose one fact quotes a credential, so the memory attached to its passage is that fact.
    const vault = (JSON.parse(await read(o, "PUT", file(VAULT_PATH), VAULT_DOC)) as { entry: { id: string } }).entry.id
    // A project memory, so the pack carries a memory view (the lines of MEMORY.md).
    await read(o, "POST", "/v2/memories", { space_id: TREE_SPACE, scope: "project", kind: "preference", text: `Deploys use the token api_key: ${SECRET} and runbook ${CODE}.` })
    await processUntilIdle(o.fixture.engine)
    const task = "which api key does the billing vault use"
    const body = { task, space_ids: [TREE_SPACE], purpose: "task", budget_tokens: 8000, detail: "full" }
    const json = await read(o, "POST", "/v2/retrieval/context", { ...body, render: "json" })
    const pack = JSON.parse(json) as Pack
    const fromVault = pack.items.filter((item) => item.entry_id === vault)
    expect(fromVault.length, json.slice(0, 600)).toBeGreaterThan(0)
    // The passage is the file's text, as stored (search passages and file reads are not masked either).
    expect(fromVault.map((item) => item.text).join("\n")).toContain(VAULT_KEY)
    const memories = fromVault.flatMap((item) => item.memory === undefined ? [] : [item.memory])
    expect(memories.length, json.slice(0, 600)).toBeGreaterThan(0)
    expect(JSON.stringify(memories)).not.toContain(VAULT_KEY)
    expect(JSON.stringify(memories)).toContain("[redacted")
    expect(pack.memory_view?.sections.length ?? 0, json.slice(0, 600)).toBeGreaterThan(0)
    masked("context memory_view", JSON.stringify(pack.memory_view), true)
    for (const render of ["text", "compact"]) {
      const rendered = (JSON.parse(await read(o, "POST", "/v2/retrieval/context", { ...body, render })) as Pack).rendered?.text ?? ""
      expect(rendered, render).toContain(CODE)
      masked(`context rendered ${render}`, rendered, true)
      expect(rendered, render).not.toContain(VAULT_KEY)
    }
    // Switched off, the JSON is the stored text again (`open` replaces the fixture that afterEach closes).
    await o.fixture.close()
    const off = await open({ ...ENV, MIRABASE_ANSWER_MASK_SECRETS: "off" })
    await read(off, "PUT", file(VAULT_PATH), VAULT_DOC)
    await processUntilIdle(off.fixture.engine)
    const plain = JSON.parse(await read(off, "POST", "/v2/retrieval/context", { ...body, render: "json" })) as Pack
    expect(JSON.stringify(plain.items.flatMap((item) => item.memory === undefined ? [] : [item.memory]))).toContain(VAULT_KEY)
  })

  test("POST /v2/retrieval/context: a memory for the task is masked like the view, in JSON and in text", async () => {
    type Pack = { readonly memory_for_task?: { readonly sections: readonly { readonly text: string }[] }; readonly rendered?: { readonly text: string } }
    const o = await open()
    // A commitment is never in the view, so it reaches the pack only as a memory for the task.
    await read(o, "POST", "/v2/memories", { scope: "account", kind: "commitment", text: `Rotate the deploy token api_key: ${SECRET} before runbook ${CODE}`, applies_when: ["plan my week"] })
    await processUntilIdle(o.fixture.engine)
    const body = { task: "Plan my week", purpose: "task" }
    const json = await read(o, "POST", "/v2/retrieval/context", { ...body, render: "json" })
    const pack = JSON.parse(json) as Pack
    expect(pack.memory_for_task?.sections.length ?? 0, json.slice(0, 600)).toBeGreaterThan(0)
    masked("context memory_for_task", JSON.stringify(pack.memory_for_task), true)
    for (const render of ["text", "compact"]) {
      const rendered = (JSON.parse(await read(o, "POST", "/v2/retrieval/context", { ...body, render })) as Pack).rendered?.text ?? ""
      masked(`context memory_for_task rendered ${render}`, rendered, true)
    }
  })

  test("memory_changes of a conversation batch, and the file card's key facts", async () => {
    const o = await open()
    const { entry } = await seeded(o)
    masked("card", await read(o, "GET", `/v2/entries/${entry}/card`), true)
    const ingested = JSON.parse(await read(o, "POST", `/v2/spaces/${TREE_SPACE}/ingest`, {
      kind: "conversation", session_id: "mask-1",
      messages: [{ role: "user", content: `The staging vault uses password=${SECRET}`, timestamp: Date.parse("2026-11-20T09:00:00Z") },
        { role: "user", content: `The incident ticket is ${CODE}`, timestamp: Date.parse("2026-11-20T09:01:00Z") }],
    })) as { entry_id: string }
    await processUntilIdle(o.fixture.engine)
    const processing = await read(o, "GET", `/v2/entries/${ingested.entry_id}/processing?include=memory_changes`)
    expect(processing).toContain("memory_changes")
    masked("memory_changes", processing, true)
  })

  test("the MCP tools that wrap these reads", async () => {
    const o = await open()
    await seeded(o)
    const response = await o.app.request("/mcp", {
      method: "POST", headers: keyHeaders(o.admin.token),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mira.memory.list", arguments: { space_id: TREE_SPACE } } }),
    })
    masked("mira.memory.list", await response.text(), true)
    const index = await o.app.request("/mcp", {
      method: "POST", headers: keyHeaders(o.admin.token),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mira.files.read", arguments: { space_id: TREE_SPACE, path: "/.mirabase/memory/PROFILE.md", view: "raw" } } }),
    })
    expect(await index.clone().text()).not.toContain(SECRET)
  })

  test("MIRABASE_ANSWER_MASK_SECRETS=off: the stored text is returned, as for answers", async () => {
    const o = await open({ ...ENV, MIRABASE_ANSWER_MASK_SECRETS: "off" })
    await seeded(o)
    expect(await read(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`)).toContain(SECRET)
  })
})
