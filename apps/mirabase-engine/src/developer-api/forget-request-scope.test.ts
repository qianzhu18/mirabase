import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { LEGACY_CUTOFF_KEY } from "../memory/directive-reach.js"
import { MASKED_SENTENCE } from "../recall/directive-masking.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// A forget request reaches only what its writer could read (`memory/directive-reach.ts`): in a Space shared by two
// customers, one customer's "forget my PIN" retires and masks that customer's PIN and leaves the other's alone, whether
// the request came from a tag-scoped key or from an unscoped backend writing on the customer's behalf (the label lane).
// Batches written before the writer was recorded can record a request but never apply one, unless the request itself
// was recorded before the engine began recording writers: then it keeps the reach it had then, the whole Space.
// Real routes, keys, database and worker; the model is a script.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
  MIRABASE_MEMORY_DIRECTIVES: "apply",
}

const YEAR = new Date().getUTCFullYear() + 1
const at = (day: number, minute = 0) => `${String(YEAR)}-01-${String(day).padStart(2, "0")}T09:${String(minute).padStart(2, "0")}:00Z`

const PIN = "My PIN is 4321"
const REQUEST = "Please forget my PIN"

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const facts: unknown[] = []
    if (event.text.includes(PIN)) {
      facts.push({ id: "pin", kind: "profile", statement: "User's PIN is 4321.", status: "active", sources: [{ rawEventId: event.id, quote: PIN }] })
    }
    if (event.text.includes(REQUEST)) {
      facts.push({
        id: "forget_pin", kind: "directive", statement: "User asked to forget their PIN.", status: "active", validFrom: at(5),
        predicate: { name: "forget", subject: "user", object: "PIN", category: "attribute", cardinality: "single" },
        polarity: "positive", modality: "stated", explicitness: "explicit",
        sources: [{ rawEventId: event.id, quote: REQUEST }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey; readonly bobKey: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
})

async function open(): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: {
      distiller,
      reranker: { model: "scope", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  // A key scoped to customer bob: it also makes `customer` a lane dimension of the tenant.
  const bobKey = await fixture.seedKey({ principalId: "principal-alice" })
  await fixture.admin.query("UPDATE api_keys SET metadata_scope = '[[\"customer=bob\"]]'::jsonb WHERE id = $1", [bobKey.id])
  opened = { fixture, app: fixture.appWithEnv(ENV), admin, bobKey }
  return opened
}

async function talk(o: Opened, input: { readonly day: number; readonly text: string; readonly token?: string; readonly customer?: string; readonly process?: boolean }): Promise<string> {
  const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(input.token ?? o.admin.token),
    body: JSON.stringify({
      kind: "conversation", session_id: `s-${String(input.day)}`,
      ...(input.customer === undefined ? {} : { metadata: { customer: input.customer } }),
      messages: [{ role: "user", content: `${input.text}.`, timestamp: at(input.day) }, { role: "assistant", content: "Noted.", timestamp: at(input.day, 1) }],
    }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  if (input.process !== false) await processUntilIdle(o.fixture.engine)
  return (await response.json() as { entry_id: string }).entry_id
}

async function pinFacts(o: Opened): Promise<ReadonlyMap<string, string>> {
  const rows = await o.fixture.admin.query<{ readonly entry: string; readonly status: string }>(
    "SELECT split_part(id, ':', 2) AS entry, status FROM facts WHERE kind = 'profile' ORDER BY id")
  return new Map(rows.rows.map((row) => [row.entry, row.status]))
}

async function searchText(o: Opened): Promise<string> {
  const response = await o.app.request("/v2/retrieval/search", {
    method: "POST", headers: keyHeaders(o.admin.token), body: JSON.stringify({ query: "What is my PIN?", space_ids: [TREE_SPACE] }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return response.text()
}

describe("a forget request reaches only what its writer could read", () => {
  test("from a tag-scoped key: the PIN of its customer is retired and masked, the other customer's is not", async () => {
    const o = await open()
    const bob = await talk(o, { day: 1, text: PIN, customer: "bob" })
    const carol = await talk(o, { day: 2, text: PIN, customer: "carol" })
    await talk(o, { day: 5, text: REQUEST, token: o.bobKey.token })
    const facts = await pinFacts(o)
    expect(facts.get(bob)).toBe("deleted")
    expect(facts.get(carol)).toBe("active")
    const search = JSON.parse(await searchText(o)) as { data: readonly { entry_id: string; text?: string; snippet?: string }[] }
    const textOf = (entry: string) => search.data.filter((hit) => hit.entry_id === entry).map((hit) => hit.text ?? hit.snippet ?? "").join(" ")
    expect(textOf(carol)).toContain(PIN)
    expect(textOf(bob)).not.toContain(PIN)
    expect(textOf(bob)).toContain(MASKED_SENTENCE)
  })

  test("from an unscoped backend writing for one customer: the label lane bounds it the same way", async () => {
    const o = await open()
    const bob = await talk(o, { day: 1, text: PIN, customer: "bob" })
    const carol = await talk(o, { day: 2, text: PIN, customer: "carol" })
    const unlabelled = await talk(o, { day: 3, text: PIN })
    await talk(o, { day: 5, text: REQUEST, customer: "bob" })
    const facts = await pinFacts(o)
    expect(facts.get(bob)).toBe("deleted")
    expect(facts.get(carol)).toBe("active")
    expect(facts.get(unlabelled)).toBe("active")
    // Undo is the mirror: it brings back what the request retired and nothing it did not.
    const listed = await o.app.request(`/v2/forget-requests?space_id=${TREE_SPACE}`, { headers: keyHeaders(o.admin.token) })
    const requests = (await listed.json() as { data: readonly { id: string; memories: readonly { entry_id: string }[] }[] }).data
    expect(requests.map((request) => request.memories.map((memory) => memory.entry_id))).toEqual([[bob]])
    const undo = await o.app.request(`/v2/forget-requests/${encodeURIComponent(requests[0]?.id ?? "")}/undo`, { method: "POST", headers: keyHeaders(o.admin.token) })
    expect(undo.status, await undo.clone().text()).toBe(200)
    expect([...(await pinFacts(o)).values()]).toEqual(["active", "active", "active"])
  })

  test("without lanes or narrowing the request still reaches the whole Space, as before", async () => {
    const o = await open()
    await o.fixture.admin.query("UPDATE api_keys SET metadata_scope = NULL WHERE id = $1", [o.bobKey.id])
    await talk(o, { day: 1, text: PIN })
    await talk(o, { day: 2, text: PIN })
    await talk(o, { day: 5, text: REQUEST })
    expect([...(await pinFacts(o)).values()]).toEqual(["deleted", "deleted"])
  })

  test("a batch that recorded no writer (written before writers were recorded) records the request but applies nothing", async () => {
    const o = await open()
    const first = await talk(o, { day: 1, text: PIN })
    const request = await talk(o, { day: 5, text: REQUEST, process: false })
    await o.fixture.admin.query(
      "UPDATE captures SET provenance = provenance - 'conversationWriter' - 'conversationRoles' WHERE version_id IN (SELECT latest_version_id FROM entries WHERE id = $1)",
      [request],
    )
    await processUntilIdle(o.fixture.engine)
    expect((await pinFacts(o)).get(first)).toBe("active")
    expect(await searchText(o)).toContain(PIN)
  })

  test("a request recorded before writers were recorded keeps hiding and retiring across the Space after the upgrade", async () => {
    const o = await open()
    const first = await talk(o, { day: 1, text: PIN })
    const request = await talk(o, { day: 5, text: REQUEST, process: false })
    await o.fixture.admin.query(
      "UPDATE captures SET provenance = provenance - 'conversationWriter' - 'conversationRoles' WHERE version_id IN (SELECT latest_version_id FROM entries WHERE id = $1)",
      [request],
    )
    await processUntilIdle(o.fixture.engine)
    // The database existed before writers were recorded (the row an adopted ledger carries), and the directive fact
    // predates that time: a request from before the upgrade.
    await o.fixture.admin.query(
      "INSERT INTO meta (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [LEGACY_CUTOFF_KEY],
    )
    const moved = await o.fixture.admin.query(
      `UPDATE facts SET created_at = now() - interval '1 day'
        WHERE kind = 'directive' AND split_part(id, ':', 2) = $1 RETURNING id`,
      [request],
    )
    expect(moved.rows).toHaveLength(1)
    const search = await searchText(o)
    expect(search).not.toContain(PIN)
    expect(search).toContain(MASKED_SENTENCE)
    // A memory distilled after the upgrade from a message said before the request is retired by it, as before the upgrade.
    const later = await talk(o, { day: 2, text: PIN })
    const facts = await pinFacts(o)
    expect(facts.get(later)).toBe("deleted")
    expect(facts.has(first)).toBe(true)
  })
})
