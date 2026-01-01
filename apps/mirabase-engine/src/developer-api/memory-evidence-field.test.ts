import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// With `MIRABASE_MEMORY_EVIDENCE` on, `/v2` search hits and context items carry `memory`: the confirmed distilled
// memory that the passage supports and the caller can read. The distillation model and the reranker are local stubs and
// there is no dense index.
// The field is absent when the flag is off, and answer citations never carry it.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const EVIDENCE = { ...ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const SEARCH = "/v2/retrieval/search"
const CONTEXT = "/v2/retrieval/context"
const ANSWER = "/v2/retrieval/answer"

/** Quote to statement. A fact is emitted only when its quote appears in the prompt text. */
const FACTS: readonly (readonly [quote: string, statement: string])[] = [
  ["I live in Paris", "User lives in Paris"],
  ["My sister Nora teaches cello", "Nora teaches cello"],
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = FACTS.flatMap(([quote, statement], index) => !event.text.includes(quote) ? [] : [{
      id: `fact-${index}`, kind: "profile", statement,
      polarity: "positive", modality: "stated", explicitness: "explicit",
      sources: [{ rawEventId: event.id, quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

type Memory = { readonly id: string; readonly kind: string; readonly text: string }
type Hit = { readonly entry_id: string; readonly text: string; readonly memory?: Memory }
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
    answerer: {
      generateAnswer: (_question, contexts) => Promise.resolve({ kind: "generated", answer: `Paris [${contexts[0]?.label ?? "c1"}].` }),
    },
    engineOverrides: {
      distiller,
      reranker: {
        model: "memory-evidence-field",
        rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))),
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

function send(at: Opened, method: string, route: string, body?: unknown, token = at.admin.token): Promise<Response> {
  return Promise.resolve(at.app.request(route, { method, headers: keyHeaders(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
}

async function ok<T>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(200)
  return await response.json() as T
}

async function talk(at: Opened, sessionId: string, content: string, token = at.admin.token): Promise<string> {
  const response = await send(at, "POST", INGEST, { kind: "conversation", session_id: sessionId, messages: [{ role: "user", content }] }, token)
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry_id: string }).entry_id
}

const search = async (at: Opened, query: string, token?: string): Promise<readonly Hit[]> =>
  (await ok<{ data: readonly Hit[] }>(await send(at, "POST", SEARCH, { query }, token))).data
const context = async (at: Opened, task: string): Promise<readonly Hit[]> =>
  (await ok<{ items: readonly Hit[] }>(await send(at, "POST", CONTEXT, { task }))).items
const readMemory = async (at: Opened, id: string): Promise<Memory> =>
  ok<Memory>(await send(at, "GET", `/v2/memories/${encodeURIComponent(id)}`))

const PARIS_TALK = "I live in Paris these days."

describe("hits carry distilled memories", () => {
  test("on: search and context hits carry `memory`, identical to GET /v2/memories/{id}", async () => {
    const at = await open(EVIDENCE)
    const entryId = await talk(at, "field-1", PARIS_TALK)
    for (const hits of [await search(at, "lives in Paris"), await context(at, "lives in Paris")]) {
      const hit = hits.find((candidate) => candidate.entry_id === entryId && candidate.memory !== undefined)
      expect(hit?.memory).toMatchObject({ kind: "profile", text: "User lives in Paris" })
      expect(hit?.memory?.id.startsWith(`distill:${entryId}:`)).toBe(true)
      const memory = await readMemory(at, hit?.memory?.id ?? "")
      expect({ id: memory.id, text: memory.text }).toEqual({ id: hit?.memory?.id, text: hit?.memory?.text })
    }
  })

  test("on: a source chunk whose wording differs from the statement (live / lives) still carries its memory", async () => {
    const at = await open(EVIDENCE)
    const entryId = await talk(at, "field-2", PARIS_TALK)
    for (const hits of [await search(at, "Where do I live?"), await context(at, "Where do I live?")]) {
      expect(hits.find((hit) => hit.entry_id === entryId)?.memory?.text).toBe("User lives in Paris")
    }
  })

  test("on: a passage with several memories carries the one that matches the query, or none when nothing matches", async () => {
    const at = await open(EVIDENCE)
    const entryId = await talk(at, "field-3", "I live in Paris these days. My sister Nora teaches cello on weekends near the harbour.")
    expect((await search(at, "What does Nora teach?")).find((hit) => hit.entry_id === entryId)?.memory?.text).toBe("Nora teaches cello")
    const unrelated = (await search(at, "weekends near the harbour")).find((hit) => hit.entry_id === entryId)
    expect(unrelated).toBeDefined()
    expect(unrelated?.memory).toBeUndefined()
  })

  test("off (default): hits have no `memory` field", async () => {
    const at = await open(ENV)
    const entryId = await talk(at, "field-4", PARIS_TALK)
    for (const hits of [await search(at, "lives in Paris"), await context(at, "lives in Paris")]) {
      const mine = hits.filter((hit) => hit.entry_id === entryId)
      expect(mine.length).toBeGreaterThan(0)
      expect(mine.some((hit) => "memory" in hit)).toBe(false)
    }
  })

  test("on: unconfirmed candidates are not carried, and a memory is dropped after forget", async () => {
    const at = await open(EVIDENCE)
    const writer = await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    const candidate = await talk(at, "field-5", PARIS_TALK, writer.token)
    for (const token of [writer.token, at.admin.token]) {
      const mine = (await search(at, "Where do I live?", token)).filter((hit) => hit.entry_id === candidate)
      expect(mine.length).toBeGreaterThan(0)
      expect(mine.some((hit) => hit.memory !== undefined)).toBe(false)
    }

    const confirmed = await talk(at, "field-6", "My sister Nora teaches cello.")
    const memory = (await search(at, "Nora cello")).find((hit) => hit.entry_id === confirmed)?.memory
    expect(memory?.text).toBe("Nora teaches cello")
    const forgotten = await send(at, "DELETE", `/v2/memories/${encodeURIComponent(memory?.id ?? "")}`)
    expect(forgotten.status, await forgotten.clone().text()).toBeLessThan(300)
    for (const hits of [await search(at, "Nora cello"), await context(at, "Nora cello")]) {
      expect(hits.some((hit) => hit.memory?.id === memory?.id)).toBe(false)
    }
  })

  test("on: answer citations do not carry `memory`", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "field-7", PARIS_TALK)
    const body = await ok<{ citations: readonly Record<string, unknown>[] }>(await send(at, "POST", ANSWER, { question: "Where do I live?" }))
    expect(body.citations.length).toBeGreaterThan(0)
    expect(body.citations.some((citation) => "memory" in citation)).toBe(false)
  })
})
