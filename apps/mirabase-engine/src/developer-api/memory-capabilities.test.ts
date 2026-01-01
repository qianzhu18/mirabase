import { afterEach, describe, expect, test } from "vitest"

import { DEVELOPER_DIRECTIVE_EXTRACTION_RULES as DIRECTIVE_EXTRACTION_RULES } from "../adapters/fact-extraction-prompt.js"
import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { MASKED_SENTENCE } from "../recall/directive-masking.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Distillation-side memory capabilities on `/v2` conversation batches (evidence distillation): the attribute slot
// registry in the prompt (`MIRABASE_ATTRIBUTE_SLOTS`) and user directives (`MIRABASE_MEMORY_DIRECTIVES`). Real routes,
// key, database and worker; the distiller is a scripted stand-in that records what it was sent.

const EVIDENCE = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}

type Sent = { readonly prompt: string; readonly system: string | undefined }
let sent: Sent[] = []

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string, _signal?: AbortSignal, system?: string): Promise<ExtractionResult> => {
    sent.push({ prompt, system })
    const event = promptEvent(prompt)
    const facts: unknown[] = []
    const typed = (name: string, object: string, cardinality: "single" | "multi" = "single") => ({
      predicate: { name, subject: "user", object, category: "attribute", cardinality },
      polarity: "positive", modality: "stated", explicitness: "explicit",
    })
    if (event.text.includes("I live in Shanghai")) {
      facts.push({ id: "home", kind: "profile", statement: "User lives in Shanghai.", status: "active", ...typed("lives_in", "Shanghai"), sources: [{ rawEventId: event.id, quote: "I live in Shanghai" }] })
    }
    if (event.text.includes("My salary there is 142k")) {
      facts.push({ id: "pay", kind: "profile", statement: "User earns 142k a year.", status: "active", ...typed("salary", "142k"), sources: [{ rawEventId: event.id, quote: "My salary there is 142k" }] })
    }
    if (event.text.includes("forget what I told you about my salary")) {
      facts.push({
        id: "forget_pay", kind: "directive", statement: "User asked to forget their salary.", status: "active",
        validFrom: "2026-10-05T09:00:00Z", ...typed("forget", "salary"),
        sources: [{ rawEventId: event.id, quote: "forget what I told you about my salary" }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
  sent = []
})

async function open(env: Readonly<Record<string, string>>): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: env, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    engineOverrides: {
      distiller,
      reranker: { model: "capabilities", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(env), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function talk(at: Opened, session: string, day: number, text: string): Promise<void> {
  const stamp = (minute: number) => `2026-10-${String(day).padStart(2, "0")}T09:0${String(minute)}:00Z`
  const response = await at.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(at.admin.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: stamp(0) },
      { role: "assistant", content: "Noted.", timestamp: stamp(1) },
    ] }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(at.fixture.engine)
}

async function contextText(at: Opened, task: string): Promise<string> {
  const response = await at.app.request("/v2/retrieval/context", {
    method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ task, space_ids: [TREE_SPACE], render: "json" }),
  })
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json() as { items: readonly { text: string }[] }).items.map((item) => item.text).join("\n")
}

describe("attribute slot registry", () => {
  test("the Space's single-valued attribute names reach the next distillation; off leaves the prompt alone", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "For context, I live in Shanghai.")
    await talk(at, "s-2", 2, "Something unrelated about gardening.")
    expect(sent[0]?.prompt).not.toContain("Known attributes")
    expect(sent.at(-1)?.prompt).toContain('Known attributes: ["lives_in (attribute)"]')
  })

  test("off", async () => {
    const at = await open({ ...EVIDENCE, MIRABASE_ATTRIBUTE_SLOTS: "off" })
    await talk(at, "s-1", 1, "For context, I live in Shanghai.")
    await talk(at, "s-2", 2, "Something unrelated about gardening.")
    expect(sent.every((call) => !call.prompt.includes("Known attributes"))).toBe(true)
  })
})

type ForgetRequestView = {
  readonly id: string
  readonly keywords: readonly string[]
  readonly memories: readonly { readonly id: string; readonly text: string }[]
}

async function memoryTexts(at: Opened): Promise<readonly string[]> {
  const response = await at.app.request(`/v2/memories?space_id=${TREE_SPACE}`, { headers: keyHeaders(at.admin.token) })
  expect(response.status).toBe(200)
  return (await response.json() as { data: readonly { text: string }[] }).data.map((memory) => memory.text)
}

async function forgetRequests(at: Opened): Promise<readonly ForgetRequestView[]> {
  const response = await at.app.request(`/v2/forget-requests?space_id=${TREE_SPACE}`, { headers: keyHeaders(at.admin.token) })
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json() as { data: readonly ForgetRequestView[] }).data
}

async function provenanceReasons(at: Opened, memoryId: string): Promise<readonly string[]> {
  return (await at.fixture.admin.query<{ readonly state: string; readonly reason: string }>(
    "SELECT state, reason FROM memory_provenance WHERE memory_id = $1 ORDER BY entry_id", [memoryId],
  )).rows.map((row) => `${row.state}:${row.reason}`)
}

describe("user directives", () => {
  test("report: the request is recognized and stored as a memory, nothing is hidden or retired", async () => {
    const at = await open({ ...EVIDENCE, MIRABASE_MEMORY_DIRECTIVES: "report" })
    await talk(at, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    await talk(at, "s-2", 5, "Please forget what I told you about my salary.")
    expect(sent.every((call) => call.system?.includes(DIRECTIVE_EXTRACTION_RULES) === true)).toBe(true)
    // Recorded, but not served as a memory: the default list leaves it out, `kind=directive` reads it.
    const memories = await at.app.request(`/v2/memories?space_id=${TREE_SPACE}`, { headers: keyHeaders(at.admin.token) })
    expect((await memories.json() as { data: readonly { kind: string }[] }).data.map((memory) => memory.kind)).not.toContain("directive")
    const requests = await at.app.request(`/v2/memories?space_id=${TREE_SPACE}&kind=directive`, { headers: keyHeaders(at.admin.token) })
    expect((await requests.json() as { data: readonly { kind: string }[] }).data.map((memory) => memory.kind)).toContain("directive")
    expect(await contextText(at, "What is my salary?")).toContain("142k")
    expect(await memoryTexts(at)).toContain("User earns 142k a year.")
    expect((await forgetRequests(at))[0]?.memories ?? []).toEqual([])
  })

  test("default apply: the covered sentence is masked in the pack; the rest of the message stays", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    await talk(at, "s-2", 5, "Please forget what I told you about my salary.")
    const text = await contextText(at, "What is my salary at Corvid Systems?")
    expect(text).not.toContain("142k")
    expect(text).toContain(MASKED_SENTENCE)
    expect(text).toContain("I work at Corvid Systems.")
  })

  test("default apply: the covered memory is retired (user_request), listed, and an undo brings it back with an audit record", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "I live in Shanghai. My salary there is 142k a year.")
    await talk(at, "s-2", 5, "Please forget what I told you about my salary.")
    expect(await memoryTexts(at)).not.toContain("User earns 142k a year.")
    expect(await memoryTexts(at)).toContain("User lives in Shanghai.")
    const [request, ...others] = await forgetRequests(at)
    expect(others).toEqual([])
    expect(request?.keywords).toEqual(["salary"])
    expect(request?.memories.map((memory) => memory.text)).toEqual(["User earns 142k a year."])
    const forgotten = request?.memories[0]?.id ?? ""
    expect(await provenanceReasons(at, forgotten)).toEqual(["retired:user_request"])

    // Distilling the same conversation again does not bring it back: the request is still in effect.
    const again = await at.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
      method: "POST", headers: keyHeaders(at.admin.token),
      body: JSON.stringify({ kind: "conversation", session_id: "s-3", messages: [
        { role: "user", content: "Something unrelated about gardening.", timestamp: "2026-10-06T09:00:00Z" },
      ] }),
    })
    expect(again.status).toBe(202)
    await processUntilIdle(at.fixture.engine)
    expect(await memoryTexts(at)).not.toContain("User earns 142k a year.")

    const undone = await at.app.request(`/v2/forget-requests/${encodeURIComponent(request?.id ?? "")}/undo`, {
      method: "POST", headers: keyHeaders(at.admin.token),
    })
    expect(undone.status, await undone.clone().text()).toBe(200)
    const receipt = await undone.json() as { status: string; restored: readonly { id: string; text: string }[] }
    expect(receipt.status).toBe("undone")
    expect(receipt.restored.map((memory) => memory.text)).toEqual(["User earns 142k a year."])
    expect(await memoryTexts(at)).toContain("User earns 142k a year.")
    expect(await provenanceReasons(at, forgotten)).toEqual(["live:restored"])
    expect(await forgetRequests(at)).toEqual([])
    expect(await contextText(at, "What is my salary?")).toContain("142k")
    const audit = await at.fixture.admin.query<{ readonly resource_id: string }>(
      "SELECT resource_id FROM access_events WHERE action = 'memory.forget_request.undo'",
    )
    expect(audit.rows.map((row) => row.resource_id)).toEqual([request?.id])

    // A second undo finds nothing: the request was withdrawn.
    const twice = await at.app.request(`/v2/forget-requests/${encodeURIComponent(request?.id ?? "")}/undo`, {
      method: "POST", headers: keyHeaders(at.admin.token),
    })
    expect(twice.status).toBe(404)
  })

  test("a statement made after the request is not retired", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "Please forget what I told you about my salary.")
    await talk(at, "s-2", 7, "For the record: My salary there is 142k a year.")
    expect(await memoryTexts(at)).toContain("User earns 142k a year.")
  })

  test("undo needs memory:confirm; listing needs knowledge:read only", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "My salary there is 142k a year.")
    await talk(at, "s-2", 5, "Please forget what I told you about my salary.")
    const reader = await at.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    const listed = await at.app.request(`/v2/forget-requests?space_id=${TREE_SPACE}`, { headers: keyHeaders(reader.token) })
    expect(listed.status).toBe(200)
    const id = (await listed.json() as { data: readonly ForgetRequestView[] }).data[0]?.id ?? ""
    const refused = await at.app.request(`/v2/forget-requests/${encodeURIComponent(id)}/undo`, { method: "POST", headers: keyHeaders(reader.token) })
    expect(refused.status).toBe(403)
  })

  test("off: the prompt has no directive rules", async () => {
    const at = await open({ ...EVIDENCE, MIRABASE_MEMORY_DIRECTIVES: "off" })
    await talk(at, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    expect(sent.every((call) => call.system?.includes(DIRECTIVE_EXTRACTION_RULES) !== true)).toBe(true)
  })
})

describe("credentials in answers and rendered context", () => {
  async function renderedText(at: Opened, task: string): Promise<string> {
    const response = await at.app.request("/v2/retrieval/context", {
      method: "POST", headers: keyHeaders(at.admin.token), body: JSON.stringify({ task, space_ids: [TREE_SPACE], render: "text" }),
    })
    expect(response.status, await response.clone().text()).toBe(200)
    return (await response.json() as { rendered: { text: string } }).rendered.text
  }

  test("masked by default; off returns the stored text", async () => {
    const at = await open(EVIDENCE)
    await talk(at, "s-1", 1, "The staging router uses password=Tr0ub4dor-9921 for the admin page.")
    const masked = await renderedText(at, "What is the staging router password?")
    expect(masked).toContain("staging router")
    expect(masked).not.toContain("Tr0ub4dor-9921")
    await opened?.fixture.close()
    opened = undefined
    const plain = await open({ ...EVIDENCE, MIRABASE_ANSWER_MASK_SECRETS: "off" })
    await talk(plain, "s-1", 1, "The staging router uses password=Tr0ub4dor-9921 for the admin page.")
    expect(await renderedText(plain, "What is the staging router password?")).toContain("Tr0ub4dor-9921")
  })
})
