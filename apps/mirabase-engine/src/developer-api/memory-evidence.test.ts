import { afterEach, describe, expect, test } from "vitest"

import { DEVELOPER_DIRECTIVE_EXTRACTION_RULES, DEVELOPER_FACT_EXTRACTION_SYSTEM_PROMPT, DEVELOPER_TYPED_FACT_EXTRACTION_SYSTEM_PROMPT } from "../adapters/fact-extraction-prompt.js"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { engineConfigEnv } from "../engine.js"
import { processUntilIdle } from "../ingest.js"
import { conversationEvidenceExtraction } from "../ingest/conversation-evidence.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { DeveloperApiConfigurationError, memoryEvidenceEnabled, resolveDeveloperApiConfig } from "./config.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `MIRABASE_MEMORY_EVIDENCE`: `/v2` conversation batches are distilled per window, carry typed fields and register
// entities.
// When off, prompts and stored rows are unchanged. When on, only conversation batches change; text, file and `/v1`
// entries behave as before.
// Attribute revision edges are covered in `memory-evidence-revisions.test.ts`. Here two values from the same batch and
// instant have no order and are not linked.

const DEVELOPER_ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "developer-test-key" } as const
const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const EVIDENCE = { ...ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const PARIS = "I live in Paris"
const BERLIN = "I moved to Berlin"

describe("flag", () => {
  test.each([undefined, "", "  ", "off"])("%j is off", (value) => {
    expect(resolveDeveloperApiConfig({ ...DEVELOPER_ENV, MIRABASE_MEMORY_EVIDENCE: value })?.memoryEvidence).toBe(false)
    expect(memoryEvidenceEnabled({ ...DEVELOPER_ENV, MIRABASE_MEMORY_EVIDENCE: value })).toBe(false)
  })

  test("on enables it; an invalid value fails at startup and names only the variable", () => {
    expect(resolveDeveloperApiConfig({ ...DEVELOPER_ENV, MIRABASE_MEMORY_EVIDENCE: " on " })?.memoryEvidence).toBe(true)
    expect(memoryEvidenceEnabled({ ...DEVELOPER_ENV, MIRABASE_MEMORY_EVIDENCE: "on" })).toBe(true)
    for (const value of ["1", "true", "ON", "evidence-v1"]) {
      const resolve = () => resolveDeveloperApiConfig({ ...DEVELOPER_ENV, MIRABASE_MEMORY_EVIDENCE: value })
      expect(resolve).toThrow(DeveloperApiConfigurationError)
      expect(resolve).toThrow("MIRABASE_MEMORY_EVIDENCE must be on or off")
    }
  })

  test.each([{}, { MIRABASE_DEVELOPER_API: "off" }])("is not read when the developer API is off (%j): an invalid value does not fail and the runtime check is off", (env) => {
    for (const value of ["on", "garbage"]) {
      expect(resolveDeveloperApiConfig({ ...env, MIRABASE_MEMORY_EVIDENCE: value })).toBeUndefined()
      expect(memoryEvidenceEnabled({ ...env, MIRABASE_MEMORY_EVIDENCE: value })).toBe(false)
    }
  })

  test("is in the engine.env allowlist so the worker can read it", () => {
    expect(engineConfigEnv({ MIRABASE_MEMORY_EVIDENCE: "on", LLM_API_KEY: "secret" })).toEqual({ MIRABASE_MEMORY_EVIDENCE: "on" })
  })

  test("the write-path check requires the developer API, the flag, agent-conversation and the review marker together", () => {
    const on = { ...DEVELOPER_ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
    const batch = { source_type: "agent-conversation", conversation_review: "candidate" }
    expect(conversationEvidenceExtraction(on, batch)).toBe(true)
    expect(conversationEvidenceExtraction(on, { ...batch, conversation_review: "confirmed" })).toBe(true)
    expect(conversationEvidenceExtraction(on, { ...batch, conversation_review: null })).toBe(false)
    expect(conversationEvidenceExtraction(on, { ...batch, source_type: "note" })).toBe(false)
    expect(conversationEvidenceExtraction(DEVELOPER_ENV, batch)).toBe(false)
    expect(conversationEvidenceExtraction({ MIRABASE_MEMORY_EVIDENCE: "on" }, batch)).toBe(false)
  })
})

type Call = { readonly text: string; readonly systemPrompt: string | undefined }

let fixture: ApiKeyFixture | undefined
let calls: Call[] = []

/**
 * A fact is emitted only when its quote appears in the prompt text. Typed fields are always returned; the parser
 * decides whether to keep them.
 */
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string, _signal?: AbortSignal, systemPrompt?: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    calls.push({ text: event.text, systemPrompt })
    const memoryFacts = [[PARIS, "Paris"], [BERLIN, "Berlin"]].flatMap(([quote, city]) => (
      quote === undefined || city === undefined || !event.text.includes(quote) ? [] : [{
        id: `lives-${city}`, kind: "profile", statement: `User lives in ${city}`,
        predicate: { name: "lives_in", subject: "user", object: city, category: "city", cardinality: "single" },
        polarity: "positive", modality: "stated", explicitness: "explicit",
        sources: [{ rawEventId: event.id, quote }],
      }]
    ))
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
})

async function open(env: Readonly<Record<string, string>>): Promise<{ readonly opened: ApiKeyFixture; readonly admin: SeededApiKey }> {
  calls = []
  const opened = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  fixture = opened
  await opened.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  return { opened, admin: await opened.seedKey({ principalId: "principal-alice" }) }
}

const pad = (text: string): string => `${text} ${"word ".repeat(100).trim()}`

/** 20 messages of about 11,000 characters do not fit in one window: Paris is in message 2 and Berlin in message 18. */
function longConversation(): readonly { readonly role: string; readonly content: string }[] {
  return Array.from({ length: 20 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: pad(index === 1 ? `${PARIS}.` : index === 17 ? `${BERLIN}.` : `routine status line ${index} for the weekly review.`),
  }))
}

async function ingest(opened: ApiKeyFixture, env: Readonly<Record<string, string>>, token: string, body: unknown): Promise<string> {
  const response = await opened.appWithEnv(env).request(INGEST, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(opened.engine)
  return (await response.json() as { entry_id: string }).entry_id
}

async function count(opened: ApiKeyFixture, sql: string, params: readonly unknown[] = []): Promise<number> {
  return (await opened.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]?.n ?? 0
}

const CONVERSATION = { kind: "conversation", session_id: "evidence-1" }
/**
 * The two keys that only the typed prompt keeps. The default parser drops them, so the claim content hash does not
 * depend on whether the model returns them.
 */
const TYPED_DETAILS = "predicate ? 'cardinality' AND predicate ? 'category'"

describe("/v2 conversation batches", () => {
  test("on: distills per window with the typed prompt, registers entities, and does not link two values stated in the same batch and instant", async () => {
    const { opened, admin } = await open(EVIDENCE)
    const entryId = await ingest(opened, EVIDENCE, admin.token, { ...CONVERSATION, messages: longConversation() })
    expect(calls.length).toBeGreaterThan(1)
    // User directives are recognized by default (`MIRABASE_MEMORY_DIRECTIVES=report`): their rules follow the typed prompt.
    expect(new Set(calls.map((call) => call.systemPrompt))).toEqual(new Set([`${DEVELOPER_TYPED_FACT_EXTRACTION_SYSTEM_PROMPT}\n\n${DEVELOPER_DIRECTIVE_EXTRACTION_RULES}`]))
    expect(calls.some((call) => call.text.includes(PARIS) && call.text.includes(BERLIN))).toBe(false)
    const facts = await opened.admin.query<{ statement: string }>(
      "SELECT statement FROM facts WHERE strpos(id, $1) = 1 AND status = 'active' ORDER BY statement", [`distill:${entryId}:`],
    )
    expect(facts.rows.map((row) => row.statement)).toEqual(["User lives in Berlin", "User lives in Paris"])
    expect(await count(opened, `claims WHERE ${TYPED_DETAILS} AND recorded_to IS NULL`)).toBe(2)
    expect(await count(opened, "entity_mentions")).toBeGreaterThan(0)
    expect(await count(opened, "claim_links WHERE rule = 'attribute-revision'")).toBe(0)
  })

  test("off (default): one distillation, the default prompt and no entities", async () => {
    const { opened, admin } = await open(ENV)
    await ingest(opened, ENV, admin.token, { ...CONVERSATION, messages: longConversation() })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.systemPrompt).toBe(DEVELOPER_FACT_EXTRACTION_SYSTEM_PROMPT)
    expect(await count(opened, `claims WHERE ${TYPED_DETAILS}`)).toBe(0)
    expect(await count(opened, "entity_mentions")).toBe(0)
  })

  test("on without memory:confirm: per-window distillation still yields candidates, with no claims and no entities", async () => {
    const { opened } = await open(EVIDENCE)
    const writer = await opened.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    const entryId = await ingest(opened, EVIDENCE, writer.token, { ...CONVERSATION, messages: longConversation() })
    expect(calls.length).toBeGreaterThan(1)
    const facts = await opened.admin.query<{ status: string; review_state: string }>(
      "SELECT status, review_state FROM facts WHERE strpos(id, $1) = 1", [`distill:${entryId}:`],
    )
    expect(facts.rows).toHaveLength(2)
    expect(new Set(facts.rows.map((row) => row.status))).toEqual(new Set(["deleted"]))
    expect(await count(opened, "claims")).toBe(0)
    expect(await count(opened, "entity_mentions")).toBe(0)
  })

  test("on: text ingest still uses one distillation and the default prompt", async () => {
    const { opened, admin } = await open(EVIDENCE)
    await ingest(opened, EVIDENCE, admin.token, { kind: "text", text: `${PARIS}.\n${BERLIN}.` })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.systemPrompt).toBe(DEVELOPER_FACT_EXTRACTION_SYSTEM_PROMPT)
    expect(await count(opened, "entity_mentions")).toBe(0)
  })
})
