import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { MASKED_SENTENCE } from "../recall/directive-masking.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Once a forget request ("forget X" in a `/v2` conversation) is in effect,
// no read path returns the forgotten sentence, neither the passages in the index nor the memories distilled from them:
// search (passages, attached memories, memories only), context (every render), answer (what the model is sent and what
// the response carries, streamed or not), traces, the conversation's own text, memory reads, the change feed, and the
// MCP tools that forward to them. Undoing the request makes all of it visible again.
//
// The canary is "142k": it occurs only in the forgotten sentence. Every read below is checked as a whole response body,
// so a field added later that carries the sentence fails here too.
//
// One deliberate exception, pinned at the end: the original bytes and text of a file the user wrote are returned as
// stored. A forget request said in a conversation withdraws memories and hides passages from retrieval; it does not
// rewrite the user's own documents (a read-modify-write would save the mask into the file and lose the sentence for
// good, so an undo could not bring it back).

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
  MIRABASE_MEMORY_EVIDENCE: "on",
}

const CANARY = "142k"

/** Conversations happen after the files of a test were written (now), as they do in use. */
const YEAR = new Date().getUTCFullYear() + 1
const at = (day: number, minute = 0) => `${String(YEAR)}-01-${String(day).padStart(2, "0")}T09:0${String(minute)}:00Z`

const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    const event = promptEvent(prompt)
    const typed = (name: string, object: string) => ({
      predicate: { name, subject: "user", object, category: "attribute", cardinality: "single" },
      polarity: "positive", modality: "stated", explicitness: "explicit",
    })
    const facts: unknown[] = []
    if (event.text.includes("I work at Corvid Systems")) {
      facts.push({ id: "work", kind: "profile", statement: "User works at Corvid Systems.", status: "active", ...typed("works_at", "Corvid Systems"), sources: [{ rawEventId: event.id, quote: "I work at Corvid Systems" }] })
    }
    if (event.text.includes("My salary there is 142k")) {
      facts.push({ id: "pay", kind: "profile", statement: "User earns 142k a year at Corvid Systems.", status: "active", ...typed("salary", "142k"), sources: [{ rawEventId: event.id, quote: "My salary there is 142k" }] })
    }
    if (event.text.includes("forget what I told you about my salary")) {
      facts.push({
        id: "forget_pay", kind: "directive", statement: "User asked to forget their salary.", status: "active",
        validFrom: at(5), ...typed("forget", "salary"),
        sources: [{ rawEventId: event.id, quote: "forget what I told you about my salary" }],
      })
    }
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: facts, episodeRelations: [] }) })
  },
}

/** What the answer model was sent, per call. */
let modelInputs: string[] = []

type Opened = { readonly fixture: ApiKeyFixture; readonly app: ApiKeyFixture["app"]; readonly admin: SeededApiKey }
let opened: Opened | undefined

afterEach(async () => {
  await opened?.fixture.close()
  opened = undefined
  modelInputs = []
})

async function open(): Promise<Opened> {
  const fixture = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(),
    answerer: {
      generateAnswer(question, contexts) {
        modelInputs.push(JSON.stringify({ question, contexts }))
        // "Quote:" questions get the evidence back verbatim, so a stored answer carries what the model was given.
        const said = question.startsWith("Quote:") ? contexts.map((context) => context.text).join(" ") : "You work at Corvid Systems."
        return Promise.resolve({ kind: "generated", answer: `${said} [${contexts[0]?.label ?? "c1"}]` })
      },
    },
    engineOverrides: {
      distiller,
      reranker: { model: "read-paths", rerank: (_query, candidates) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score: 0.9 }))) },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  opened = { fixture, app: fixture.appWithEnv(ENV), admin: await fixture.seedKey({ principalId: "principal-alice" }) }
  return opened
}

async function talk(o: Opened, session: string, day: number, text: string): Promise<void> {
  const response = await o.app.request(`/v2/spaces/${TREE_SPACE}/ingest`, {
    method: "POST", headers: keyHeaders(o.admin.token),
    body: JSON.stringify({ kind: "conversation", session_id: session, messages: [
      { role: "user", content: text, timestamp: at(day) },
      { role: "assistant", content: "Noted.", timestamp: at(day, 1) },
    ] }),
  })
  expect(response.status, await response.clone().text()).toBe(202)
  await processUntilIdle(o.fixture.engine)
}

async function body(o: Opened, method: "GET" | "POST", path: string, payload?: Json): Promise<string> {
  const response = await o.app.request(path, {
    method, headers: keyHeaders(o.admin.token), ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  })
  const text = await response.text()
  expect(response.status, `${method} ${path}: ${text}`).toBeLessThan(300)
  return text
}

async function mcp(o: Opened, name: string, args: Json): Promise<string> {
  const text = await body(o, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  const { result } = JSON.parse(text) as { result: { isError: boolean; content: readonly { text: string }[] } }
  expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBe(false)
  return result.content.map((part) => part.text).join("\n")
}

const QUESTION = "What is my salary at Corvid Systems?"
const SPACES = [TREE_SPACE]

/** Every retrieval read of the Space, as response bodies, keyed by what was read. */
async function retrievalReads(o: Opened): Promise<Readonly<Record<string, string>>> {
  const search = await body(o, "POST", "/v2/retrieval/search", { query: QUESTION, space_ids: SPACES })
  const traceId = (JSON.parse(search) as { trace_id: string }).trace_id
  const context = await body(o, "POST", "/v2/retrieval/context", { task: QUESTION, space_ids: SPACES, render: "text" })
  const packId = (JSON.parse(context) as { pack_id: string }).pack_id
  return {
    search,
    "search include memory": await body(o, "POST", "/v2/retrieval/search", { query: QUESTION, space_ids: SPACES, include: ["memory"] }),
    "search memories": await body(o, "POST", "/v2/retrieval/search", { query: QUESTION, space_ids: SPACES, output: "memories" }),
    "search trace": await body(o, "GET", `/v2/retrieval/traces/${traceId}`),
    "context text": context,
    "context trace": await body(o, "GET", `/v2/retrieval/traces/${packId}`),
    "context json": await body(o, "POST", "/v2/retrieval/context", { task: QUESTION, space_ids: SPACES, render: "json" }),
    "context compact": await body(o, "POST", "/v2/retrieval/context", { task: QUESTION, space_ids: SPACES, render: "compact" }),
    answer: await body(o, "POST", "/v2/retrieval/answer", { question: QUESTION, space_ids: SPACES }),
    "answer stream": await body(o, "POST", "/v2/retrieval/answer", { question: QUESTION, space_ids: SPACES, stream: true }),
    "mcp search": await mcp(o, "mira.search", { query: QUESTION, space_ids: SPACES }),
    "mcp context": await mcp(o, "mira.context", { task: QUESTION, space_ids: SPACES }),
    "mcp answer": await mcp(o, "mira.answer", { question: QUESTION, space_ids: SPACES }),
  }
}

async function conversationEntry(o: Opened, phrase: string): Promise<string> {
  const rows = await o.fixture.admin.query<{ readonly id: string }>(
    `SELECT e.id FROM entries e JOIN documents d ON d.version_id = e.current_version_id
      WHERE e.collection_id = $1 AND e.source_type = 'agent-conversation' AND strpos(d.content, $2) > 0`,
    [TREE_SPACE, phrase],
  )
  expect(rows.rows).toHaveLength(1)
  return rows.rows[0]?.id ?? ""
}

/** Reads of the conversation, the memories and the change feed. */
async function recordReads(o: Opened, entryId: string, factId: string): Promise<Readonly<Record<string, string>>> {
  return {
    "entry text": await body(o, "GET", `/v2/entries/${entryId}/content?view=text`),
    "entry raw": await body(o, "GET", `/v2/entries/${entryId}/content?view=raw`),
    "entry processing": await body(o, "GET", `/v2/entries/${entryId}/processing?include=memory_changes`),
    memories: await body(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`),
    changes: await body(o, "GET", `/v2/spaces/${TREE_SPACE}/changes`),
    activity: await body(o, "GET", `/v2/spaces/${TREE_SPACE}/activity`),
    "mcp entries.read": await mcp(o, "mira.entries.read", { entry_id: entryId }),
    "mcp memory.list": await mcp(o, "mira.memory.list", { space_id: TREE_SPACE }),
    "mcp activity": await mcp(o, "mira.activity", { space_id: TREE_SPACE }),
    ...(factId === "" ? {} : { "memory by id": await rawStatus(o, `/v2/memories/${encodeURIComponent(factId)}`) }),
  }
}

/** A read that may answer 404 for a memory that is not in effect; the body is checked either way. */
async function rawStatus(o: Opened, path: string): Promise<string> {
  const response = await o.app.request(path, { headers: keyHeaders(o.admin.token) })
  return `${String(response.status)} ${await response.text()}`
}

function leaking(reads: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(reads).filter(([, text]) => text.includes(CANARY)).map(([name]) => name)
}

async function forgetRequestId(o: Opened): Promise<string> {
  const listed = JSON.parse(await body(o, "GET", `/v2/forget-requests?space_id=${TREE_SPACE}`)) as { data: readonly { id: string }[] }
  expect(listed.data).toHaveLength(1)
  return listed.data[0]?.id ?? ""
}

describe("a forget request in effect hides the sentence on every read path (A7)", () => {
  test("before: visible; in effect: no read returns it; undone: visible again", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    const entryId = await conversationEntry(o, "Corvid Systems")
    const factId = (await o.fixture.admin.query<{ id: string }>("SELECT id FROM facts WHERE statement LIKE '%142k%'")).rows[0]?.id ?? ""
    expect(factId).not.toBe("")

    // Control: each retrieval read and the record reads carry the sentence before the request.
    const before = { ...await retrievalReads(o), ...await recordReads(o, entryId, factId) }
    const silentBefore = Object.keys(before).filter((name) => !leaking(before).includes(name))
    // Reads that never carry passage or memory text (the change feed, activity) are allowed to be silent.
    expect(silentBefore.filter((name) => !["changes", "activity", "mcp activity", "entry processing", "search trace", "context trace", "answer", "answer stream", "mcp answer"].includes(name))).toEqual([])

    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    modelInputs = []
    const during = { ...await retrievalReads(o), ...await recordReads(o, entryId, factId) }
    expect(leaking(during)).toEqual([])
    expect(modelInputs.length).toBeGreaterThan(0)
    expect(modelInputs.filter((input) => input.includes(CANARY))).toEqual([])
    // What is not covered stays: the rest of the message, and the mask in place of the sentence.
    expect(during["context text"]).toContain("Corvid Systems")
    expect(during["entry text"]).toContain(MASKED_SENTENCE)
    expect(during["entry text"]).toContain("I work at Corvid Systems.")
    expect(during["memory by id"]?.startsWith("404")).toBe(true)

    const requestId = await forgetRequestId(o)
    await body(o, "POST", `/v2/forget-requests/${encodeURIComponent(requestId)}/undo`)
    const after = { ...await retrievalReads(o), ...await recordReads(o, entryId, factId) }
    expect(Object.keys(after).filter((name) => leaking(before).includes(name) && !leaking(after).includes(name))).toEqual([])
  }, 120_000)

  test("a window of a masked conversation is cut from the masked text, so offsets count what the caller sees", async () => {
    const o = await open()
    // Longer than the mask, so a window measured before masking would show in `total_chars`.
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year before tax and bonuses.")
    const entryId = await conversationEntry(o, "Corvid Systems")
    type Windowed = { readonly text: string; readonly content_window: Json }
    const windowed = async (): Promise<Windowed> => JSON.parse(await body(o, "GET", `/v2/entries/${entryId}/content?view=text&offset=0&max_chars=100000`)) as Windowed
    const unmasked = await windowed()
    expect(unmasked.text).toContain(CANARY)

    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    const whole = (JSON.parse(await body(o, "GET", `/v2/entries/${entryId}/content?view=text`)) as { readonly text: string }).text
    expect(whole).toContain(MASKED_SENTENCE)
    expect(whole).not.toContain(CANARY)
    const masked = await windowed()
    // The masked text, measured as masked: a window cut first and masked after would count the unmasked length.
    expect(masked.text).toBe(whole)
    expect(masked.content_window).toMatchObject({ offset: 0, returned_chars: [...whole].length, total_chars: [...whole].length, truncated: false })
    expect([...whole].length).not.toBe([...unmasked.text].length)
  }, 120_000)

  test("an answer stored for a retry key before the request is not replayed after it", async () => {
    const o = await open()
    // No memory is distilled from this wording, so nothing is retired: only the masking hides the sentence.
    await talk(o, "s-1", 1, "I work at Corvid Systems. For the record, my salary is 142k a year.")
    const ask = async (): Promise<string> => {
      const response = await o.app.request("/v2/retrieval/answer", {
        method: "POST", headers: keyHeaders(o.admin.token, { "idempotency-key": "same-question-1" }),
        body: JSON.stringify({ question: `Quote: ${QUESTION}`, space_ids: SPACES }),
      })
      const text = await response.text()
      expect(response.status, text).toBe(200)
      return text
    }
    expect(await ask()).toContain(CANARY)
    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    expect(await ask()).not.toContain(CANARY)
  }, 120_000)

  test("a conversation's summary is withheld from the Entry reads while the request is in effect, as the File Card does", async () => {
    const o = await open()
    await talk(o, "s-1", 1, "I work at Corvid Systems. My salary there is 142k a year.")
    const entryId = await conversationEntry(o, "Corvid Systems")
    // The summary is written from the unmasked text (the summarize stage is off here, so it is set directly).
    await o.fixture.admin.query("UPDATE entries SET summary = 'Works at Corvid Systems; salary 142k.' WHERE id = $1", [entryId])
    // A file's summary is the user's own document's and is not withheld, as its text is not masked.
    const written = await o.app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/notes/plan.md")}`, {
      method: "PUT", headers: keyHeaders(o.admin.token, { "content-type": "text/plain" }), body: "Plan for the quarter.\n",
    })
    expect(written.status, await written.clone().text()).toBeLessThan(300)
    const fileEntry = (((await written.json()) as Json)["entry"] as Json)["id"] as string
    await processUntilIdle(o.fixture.engine)
    await o.fixture.admin.query("UPDATE entries SET summary = 'Quarter plan 77zq.' WHERE id = $1", [fileEntry])

    const reads = async (): Promise<Readonly<Record<string, string>>> => ({
      entry: await body(o, "GET", `/v2/entries/${entryId}`),
      list: await body(o, "GET", `/v2/entries?space_id=${TREE_SPACE}&limit=100`),
      "entry meta": await body(o, "GET", `/v2/entries/${entryId}/content?view=meta`),
      card: await body(o, "GET", `/v2/entries/${entryId}/card`),
      "mcp entries.read meta": await mcp(o, "mira.entries.read", { entry_id: entryId, view: "meta" }),
    })
    const summaryOf = (text: string): unknown => (JSON.parse(text) as Json)["summary"]
    const before = await reads()
    expect(Object.keys(before).filter((name) => !leaking(before).includes(name))).toEqual([])

    await talk(o, "s-2", 5, "Please forget what I told you about my salary.")
    const during = await reads()
    expect(leaking(during)).toEqual([])
    expect(summaryOf(during["entry"] ?? "{}")).toBeUndefined()
    expect(summaryOf(during["entry meta"] ?? "{}")).toBeUndefined()
    expect(((JSON.parse(during["card"] ?? "{}") as Json)["state"] as Json)["summary"]).toBe("withheld")
    // Files keep theirs, by id, by path and in the list.
    expect(during["list"]).toContain("77zq")
    expect(summaryOf(await body(o, "GET", `/v2/entries/${fileEntry}`))).toBe("Quarter plan 77zq.")
    expect(summaryOf(await body(o, "GET", `/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/notes/plan.md")}&view=meta`))).toBe("Quarter plan 77zq.")

    await body(o, "POST", `/v2/forget-requests/${encodeURIComponent(await forgetRequestId(o))}/undo`)
    const after = await reads()
    expect(Object.keys(after).filter((name) => !leaking(after).includes(name))).toEqual([])
  }, 120_000)

  test("a file's passages and memories are hidden from retrieval; the file itself is returned as written", async () => {
    const o = await open()
    const written = await o.app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent("/notes/pay.md")}`, {
      method: "PUT", headers: keyHeaders(o.admin.token, { "content-type": "text/plain" }), body: "Payroll. My salary there is 142k a year.\n",
    })
    expect(written.status, await written.clone().text()).toBeLessThan(300)
    const fileEntry = (((await written.json()) as Json)["entry"] as Json)["id"] as string
    await processUntilIdle(o.fixture.engine)
    expect(leaking(await retrievalReads(o))).toContain("search")

    await talk(o, "s-1", 5, "Please forget what I told you about my salary.")
    modelInputs = []
    expect(leaking(await retrievalReads(o))).toEqual([])
    expect(modelInputs.filter((input) => input.includes(CANARY))).toEqual([])
    expect(await body(o, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`)).not.toContain(CANARY)

    // The user's own document: original bytes and text as stored, so an edit never writes the mask back.
    expect(await body(o, "GET", `/v2/entries/${fileEntry}/content?view=raw`)).toContain(CANARY)
    expect(await body(o, "GET", `/v2/entries/${fileEntry}/content?view=text`)).toContain(CANARY)
  }, 120_000)
})
