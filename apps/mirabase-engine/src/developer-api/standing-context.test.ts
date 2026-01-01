import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Standing context (`MIRABASE_CONTEXT_STANDING`): a preference said weeks earlier reaches the pack of a task that shares
// no word with it. Real routes, key and database; distiller and reranker are local stand-ins. The reranker scores only
// passages about dinner above the floor, so anything else in the knowledge source got there by being pinned.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  // Off by default since 2026-11-25; these cases turn it on.
  MIRABASE_CONTEXT_STANDING: "on",
}

type Spec = { readonly quote: string; readonly id: string; readonly kind: string; readonly statement: string }
const FACTS: readonly Spec[] = [
  { quote: "I only eat vegetarian food", id: "vegetarian", kind: "preference", statement: "User only eats vegetarian food." },
  { quote: "the gutters were cleaned", id: "gutters", kind: "experience", statement: "The gutters were cleaned." },
]

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const memoryFacts = FACTS.flatMap((spec) => !event.text.includes(spec.quote) ? [] : [{
      id: spec.id, kind: spec.kind, statement: spec.statement, status: "active",
      sources: [{ rawEventId: event.id, quote: spec.quote }],
    }])
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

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
      reranker: { model: "standing", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: candidate.text.includes("dinner") ? 0.9 : 0.001 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function talk(at: Opened, session: string, day: number, text: string): Promise<string> {
  const response = await at.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(at.admin.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: `2026-10-${String(day).padStart(2, "0")}T09:00:00Z` },
      { role: "assistant", content: "Noted.", timestamp: `2026-10-${String(day).padStart(2, "0")}T09:01:00Z` },
    ] }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
  return (await response.json() as { entry_id: string }).entry_id
}

async function packedEntries(at: Opened, task: string): Promise<readonly string[]> {
  const response = await at.app.request("/v2/retrieval/context", {
    method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ task, tier: "standard", space_ids: [TREE_SPACE], min_score: 0.5 }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  // The recent-changes source nominates every new file regardless of the task; only the knowledge source is asserted.
  return (await response.json() as { items: readonly { entry_id: string; source: string }[] }).items
    .filter((item) => item.source === "knowledge").map((item) => item.entry_id)
}

describe("standing context", () => {
  test("a preference reaches a task with no word in common; an event does not; off restores the floor", async () => {
    const at = await open(ENV)
    const vegetarian = await talk(at, "s-1", 1, "Please remember that I only eat vegetarian food.")
    const gutters = await talk(at, "s-2", 2, "Good news, the gutters were cleaned on Monday.")
    const booking = await talk(at, "s-3", 3, "We booked a dinner table at Luigi's on Friday.")
    const packed = await packedEntries(at, "Suggest a dinner for Friday")
    expect(packed).toContain(vegetarian)
    expect(packed).toContain(booking)
    expect(packed).not.toContain(gutters)
  })

  test("off (the default): nothing is carried", async () => {
    const { MIRABASE_CONTEXT_STANDING: _on, ...defaults } = ENV
    const at = await open(defaults)
    const vegetarian = await talk(at, "s-1", 1, "Please remember that I only eat vegetarian food.")
    const booking = await talk(at, "s-3", 3, "We booked a dinner table at Luigi's on Friday.")
    const packed = await packedEntries(at, "Suggest a dinner for Friday")
    expect(packed).toContain(booking)
    expect(packed).not.toContain(vegetarian)
  })
})
