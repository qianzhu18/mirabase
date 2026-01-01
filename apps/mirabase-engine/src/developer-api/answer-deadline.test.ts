import { afterEach, expect, test } from "vitest"

import type { AnswerResult } from "../adapters/llm.js"
import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { answerDeadlineMs, DEFAULT_ANSWER_DEADLINE_MS } from "./config.js"
import { FILE_ENV, fileClient } from "./file-test-support.js"

// The answer deadline (`MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS`): a model that has not finished when it passes is
// stopped, and the caller gets the evidence with `reason: "deadline_exceeded"` instead of waiting. The stub model waits
// for its abort signal, so the test does not depend on timing beyond the one-second deadline itself.

const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS: "1000" }

let fixture: ApiKeyFixture | undefined

afterEach(async () => { await fixture?.close() })

async function open(model: (signal: AbortSignal | undefined) => Promise<AnswerResult>) {
  const signals: { aborted: boolean }[] = []
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    answerer: {
      async generateAnswer(_question, _contexts, _onDelta, _history, _page, signal) {
        const seen = { aborted: false }
        signals.push(seen)
        signal?.addEventListener("abort", () => { seen.aborted = true }, { once: true })
        return model(signal)
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const admin = await fixture.seedKey({ principalId: "principal-alice" })
  const app = fixture.appWithEnv(ENV)
  await fileClient(app, () => admin.token).write("/notes/plan.md", "The blueberry release ships on Friday; Lin owns it.\n")
  await processUntilIdle(fixture.engine)
  const ask = async (extra: Record<string, unknown> = {}) => {
    const response = await app.request("/v2/retrieval/answer", {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ question: "When does the blueberry release ship?", tier: "fast", ...extra }),
    })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  const stream = async () => {
    const response = await app.request("/v2/retrieval/answer", {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ question: "When does the blueberry release ship?", tier: "fast", stream: true }),
    })
    return { status: response.status, text: await response.text() }
  }
  return { ask, stream, signals }
}

/** Never answers on its own: resolves only when the call is aborted, as a provider adapter does. */
function hangUntilAborted(signal: AbortSignal | undefined): Promise<AnswerResult> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
}

test("a model that does not finish in time: 200 abstained/deadline_exceeded, partial, with the evidence; the model call was aborted", async () => {
  const { ask, signals } = await open(hangUntilAborted)
  const started = Date.now()
  const { status, body } = await ask()
  expect(status).toBe(200)
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(body).toMatchObject({ status: "abstained", reason: "deadline_exceeded", answer: "", citations: [], partial: true })
  const evidence = body["evidence"] as readonly { readonly path?: string }[]
  expect(evidence.map((item) => item.path)).toContain("/notes/plan.md")
  expect(signals).toHaveLength(1)
  expect(signals[0]?.aborted).toBe(true)
})

test("a streamed answer past the deadline ends with the same final frame", async () => {
  const { stream } = await open(hangUntilAborted)
  const { status, text } = await stream()
  expect(status).toBe(200)
  const final = text.split("\n\n").find((frame) => frame.includes("event: final"))
  if (final === undefined) throw new Error(text)
  expect(final).toContain("\"reason\":\"deadline_exceeded\"")
  expect(final).toContain("\"partial\":true")
})

test("a model that finishes in time is unaffected", async () => {
  const { ask } = await open(async () => ({ kind: "generated", answer: "It ships on Friday [c1]." }))
  const { status, body } = await ask()
  expect(status).toBe(200)
  expect(body).toMatchObject({ status: "answered" })
  expect(body["reason"]).toBeUndefined()
})

test("configuration: default 20 s, off, and out-of-range values fail at startup", () => {
  expect(answerDeadlineMs({})).toBe(DEFAULT_ANSWER_DEADLINE_MS)
  expect(answerDeadlineMs({ MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS: "off" })).toBeUndefined()
  expect(answerDeadlineMs({ MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS: "30000" })).toBe(30_000)
  expect(() => answerDeadlineMs({ MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS: "999" })).toThrow(/1000 to 600000/u)
  expect(() => answerDeadlineMs({ MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS: "soon" })).toThrow(/MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS/u)
})
