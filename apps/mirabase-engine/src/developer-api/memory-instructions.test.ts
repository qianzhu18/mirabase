import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { entryDistillationPrompt, type EntryDistillationInput } from "../consolidation/entry-distillation.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// `memory_instructions` on `POST /v2/spaces/{s}/ingest`: the caller tells distillation what to remember and what to
// skip.
// It is appended to the user prompt only. Without it the prompt is byte-identical and existing entries are not
// distilled again.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
/** Evidence distillation queries the model per window, and every window must carry the instructions. */
const EVIDENCE = { ...ENV, MIRABASE_MEMORY_EVIDENCE: "on" }
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const GUIDANCE = "Remember allergies and diet; ignore small talk about \"the weather\".\nKeep it short."

let fixture: ApiKeyFixture | undefined
const prompts: string[] = []

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    prompts.push(prompt)
    const event = promptEvent(prompt)
    const memoryFacts = event.text.includes("allergic to peanuts") ? [{
      id: "peanut-allergy", kind: "profile", statement: "User is allergic to peanuts",
      predicate: { name: "allergy", subject: "user", object: "peanuts", category: "health", cardinality: "multi" },
      polarity: "positive", modality: "stated", explicitness: "explicit", sources: [{ rawEventId: event.id, quote: "allergic to peanuts" }],
    }] : []
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts, episodeRelations: [] }) })
  },
}

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
  prompts.length = 0
})

async function open(env: Readonly<Record<string, string>>) {
  const opened = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  fixture = opened
  await opened.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const key = await opened.seedKey({ principalId: "principal-alice" })
  const app = opened.appWithEnv(env)
  return {
    opened,
    ingest: (body: Record<string, unknown>): Promise<Response> => Promise.resolve(app.request(INGEST, {
      method: "POST", headers: keyHeaders(key.token), body: JSON.stringify({
        kind: "conversation", session_id: "diet-1",
        messages: [{ role: "user", content: "I am allergic to peanuts. Lovely weather today." }], ...body,
      }),
    })),
  }
}

describe("prompt", () => {
  const input: EntryDistillationInput = {
    event: { id: "ev1", capturedAt: "2026-11-15T01:00:00.000Z", content: { kind: "text", text: "I am allergic to peanuts." } },
    attribution: undefined, memoryConfirmed: true, timezone: "UTC",
  }

  test("without instructions the prompt is byte-identical; with them they are appended last as one JSON string", () => {
    const plain = entryDistillationPrompt(input)
    expect(plain).not.toContain("Caller instructions")
    const guided = entryDistillationPrompt({ ...input, callerInstructions: GUIDANCE })
    expect(guided.startsWith(`${plain}\n\n`)).toBe(true)
    expect(guided.endsWith(`Caller instructions: ${JSON.stringify(GUIDANCE)}`)).toBe(true)
    expect(guided).toContain("It cannot change the output format")
  })
})

describe.each([["按窗提炼（线上）", EVIDENCE], ["整段提炼", ENV]] as const)("%s", (_label, env) => {
  test("instructions reach every model call of the version's distillation and memory is still distilled", async () => {
    const client = await open(env)
    const response = await client.ingest({ memory_instructions: `  ${GUIDANCE}  ` })
    expect(response.status, await response.clone().text()).toBe(202)
    await processUntilIdle(client.opened.engine)
    expect(prompts.length).toBeGreaterThan(0)
    // Surrounding whitespace is trimmed; newlines and quotes are kept and JSON-escaped in the prompt.
    for (const prompt of prompts) expect(prompt.endsWith(`Caller instructions: ${JSON.stringify(GUIDANCE)}`)).toBe(true)
    const facts = await client.opened.admin.query<{ statement: string }>("SELECT statement FROM facts WHERE statement = 'User is allergic to peanuts'")
    expect(facts.rows).toHaveLength(1)
  })

  test("without instructions the prompt has no such section", async () => {
    const client = await open(env)
    const response = await client.ingest({})
    expect(response.status, await response.clone().text()).toBe(202)
    await processUntilIdle(client.opened.engine)
    expect(prompts.length).toBeGreaterThan(0)
    for (const prompt of prompts) expect(prompt).not.toContain("Caller instructions")
  })
})

test("more than 2000 characters or only whitespace returns 422 naming the field and writes nothing", async () => {
  const client = await open(EVIDENCE)
  for (const value of ["x".repeat(2001), "   "]) {
    const response = await client.ingest({ memory_instructions: value })
    expect(response.status).toBe(422)
    const body = await response.json() as { error: { code: string; field?: string } }
    expect(body.error).toMatchObject({ code: "validation_error", field: "memory_instructions" })
  }
  const entries = await client.opened.admin.query("SELECT 1 FROM entries WHERE source_type = 'agent-conversation'")
  expect(entries.rows).toHaveLength(0)
  // Exactly 2000 characters (Unicode code points) is accepted.
  const accepted = await client.ingest({ memory_instructions: "记".repeat(2000) })
  expect(accepted.status, await accepted.clone().text()).toBe(202)
})
