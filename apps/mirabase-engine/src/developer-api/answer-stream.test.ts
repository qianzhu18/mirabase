import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { AnswerContext, AnswerResult } from "../adapters/llm.js"
import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { ABSTAIN_ANSWER, DEVELOPER_ABSTAIN_SENTINEL } from "../recall/abstain.js"
import { captureLogs } from "../observability/logger.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"

// `POST /v2/retrieval/answer` with `stream: true`: real routes, a real key and a real database; the model is a stub
// that emits scripted pieces. Interleavings during generation are fixed with promise gates: the stub stops at the gate
// after a piece, the test deletes the evidence, then releases it. No sleeps.

const ANSWER = "/v2/retrieval/answer"
// Answer concurrency is limited to one slot: if a slot is not released, the next question queues for 10 seconds and
// gets a 429.
const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0", MIRABASE_DEVELOPER_ANSWER_CONCURRENCY: "1" }
const QUESTION = { question: "蓝莓协议什么时候发布？", tier: "fast" }

type Script = (contexts: readonly AnswerContext[], onDelta: ((chunk: string) => void) | undefined, signal: AbortSignal | undefined, draft: string | undefined) => Promise<AnswerResult>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let script: Script
let modelCalls: number

const label = (contexts: readonly AnswerContext[]): string =>
  (contexts.find((context) => context.text.includes("蓝莓协议")) ?? contexts[0])?.label ?? "c9"

/** Emits the given pieces and returns the whole text. */
async function speak(parts: readonly string[], onDelta: ((chunk: string) => void) | undefined): Promise<AnswerResult> {
  for (const part of parts) onDelta?.(part)
  return { kind: "generated", answer: parts.join("") }
}

beforeEach(async () => {
  modelCalls = 0
  script = async (contexts, onDelta) => speak(["蓝莓协议", "定在周五发布", ` [${label(contexts)}]`, "。"], onDelta)
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    answerer: {
      async generateAnswer(_question, contexts, onDelta, _history, _page, signal, options) {
        modelCalls += 1
        return script(contexts, onDelta, signal, options?.repairDraft)
      },
    },
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  files = fileClient(app, () => admin.token)
  await files.write("/notes/plan.md", "蓝莓协议定在周五发布，负责人是小林。\n")
  await processUntilIdle(fixture.engine)
}, 120_000)

afterEach(async () => { await fixture.close() })

type Frame = { readonly id: string; readonly event: string; readonly data: Json }

function ask(body: Json, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(ANSWER, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) }))
}

/** Parses SSE: blank lines separate frames, and lines starting with `:` are comments (heartbeats), not events. */
function parseFrames(text: string): readonly Frame[] {
  return text.split("\n\n").filter((block) => block.trim() !== "" && !block.split("\n").every((line) => line.startsWith(":"))).map((block) => {
    const id = /^id: (.+)$/mu.exec(block)?.[1] ?? ""
    const event = /^event: (.+)$/mu.exec(block)?.[1] ?? ""
    const data = /^data: (.+)$/mu.exec(block)?.[1] ?? "null"
    return { id, event, data: JSON.parse(data) as Json }
  })
}

async function frames(response: Response): Promise<readonly Frame[]> {
  return parseFrames(await response.text())
}

/** Frames after `start`: most cases only care about the text and the final frame. */
const afterStart = (all: readonly Frame[]): readonly Frame[] => all.filter((frame) => frame.event !== "start")

const deltas = (all: readonly Frame[]): string => all.filter((frame) => frame.event === "delta").map((frame) => String(frame.data["text"])).join("")

describe("streamed answers", () => {
  test("the deltas concatenate to the answer and the final frame has the same shape as the non-streamed response", async () => {
    const response = await ask({ ...QUESTION, stream: true })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8")
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform")
    const all = await frames(response)
    const final = all.at(-1)
    expect(final?.event).toBe("final")
    expect(all.filter((frame) => frame.event !== "delta").map((frame) => frame.event)).toEqual(["start", "final"])
    // The start frame precedes any text: its request id, pack id and evidence count match the final frame. Event ids
    // are consecutive from 1.
    expect(all[0]).toMatchObject({ event: "start", data: { request_id: expect.any(String), pack_id: final?.data["pack_id"], evidence_count: final?.data["evidence_count"], partial: final?.data["partial"] } })
    expect(all[0]?.data["evidence"]).toBeUndefined()
    expect(all.map((frame) => frame.id)).toEqual(all.map((_, index) => String(index + 1)))
    expect(all.filter((frame) => frame.event === "delta").length).toBeGreaterThan(0)
    expect(final?.data).toMatchObject({ status: "answered", evidence_count: expect.any(Number), pack_id: expect.any(String), route: expect.any(Object) })
    expect(deltas(all)).toBe(final?.data["answer"])
    expect((final?.data["citations"] as readonly Json[])[0]).toMatchObject({ path: "/notes/plan.md" })

    // The same question without streaming has the same set of fields.
    const plain = await (await ask(QUESTION)).json() as Json
    expect(Object.keys(final?.data ?? {}).sort()).toEqual(Object.keys(plain).sort())
    expect(plain["answer"]).toBe(final?.data["answer"])
  })

  test("a stream that completes normally leaves no error log", async () => {
    const logs = captureLogs()
    try {
      const all = await frames(await ask({ ...QUESTION, stream: true }))
      expect(all.at(-1)?.event).toBe("final")
      // The closing callback runs after the stream closes: yield to the event loop before reading the log.
      await new Promise((resolve) => setImmediate(resolve))
      await new Promise((resolve) => setImmediate(resolve))
      const errors = logs.lines().filter((line) => line["level"] === "error" || line["event"] === "developer_answer.stream_failed_unexpectedly")
      expect(errors).toEqual([])
    } finally {
      logs.restore()
    }
  })

  test("without stream or with stream: false the response is a single JSON body", async () => {
    for (const body of [QUESTION, { ...QUESTION, stream: false }]) {
      const response = await ask(body)
      expect(response.headers.get("content-type")).toContain("application/json")
      expect(await response.json()).toMatchObject({ status: "answered" })
    }
  })

  test("invented citation labels never appear in the stream", async () => {
    script = async (contexts, onDelta) => speak(["周五发布 [c", "99]", `，见 [${label(contexts)}]。`], onDelta)
    const all = await frames(await ask({ ...QUESTION, stream: true }))
    expect(deltas(all)).not.toContain("c99")
    expect(deltas(all)).toBe(all.at(-1)?.data["answer"])
  })

  test("an answer that is only the abstain sentence streams no text and the final frame is abstained", async () => {
    script = async (_contexts, onDelta) => speak([ABSTAIN_ANSWER.slice(0, 4), ABSTAIN_ANSWER.slice(4)], onDelta)
    const all = afterStart(await frames(await ask({ ...QUESTION, stream: true })))
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ event: "final", data: { status: "abstained", reason: "model_abstained", answer: "" } })
  })

  test("the developer abstain token, streamed in pieces, streams no text either", async () => {
    script = async (_contexts, onDelta) => speak([DEVELOPER_ABSTAIN_SENTINEL.slice(0, 3), DEVELOPER_ABSTAIN_SENTINEL.slice(3)], onDelta)
    const all = afterStart(await frames(await ask({ ...QUESTION, stream: true })))
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ event: "final", data: { status: "abstained", reason: "model_abstained", answer: "" } })
  })

  test("without evidence the model is not called and the only frame is final", async () => {
    const all = await frames(await ask({ question: "完全无关的火星天气", tier: "fast", stream: true }))
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({ event: "start", data: { evidence_count: 0 } })
    expect(all[1]).toMatchObject({ event: "final", data: { status: "abstained", reason: "no_evidence" } })
    expect(modelCalls).toBe(0)
  })

  test("when the zero-citation repair replaces the text, the final frame is authoritative", async () => {
    script = async (contexts, onDelta, _signal, draft) => draft === undefined
      ? speak(["周五", "发布。"], onDelta)
      : { kind: "generated", answer: `蓝莓协议周五发布 [${label(contexts)}]。` }
    const all = await frames(await ask({ ...QUESTION, stream: true }))
    const final = all.at(-1)
    expect(final).toMatchObject({ event: "final", data: { status: "answered" } })
    expect(String(final?.data["answer"])).toContain("蓝莓协议周五发布")
    expect(modelCalls).toBe(2)
    // The streamed text can only be a prefix of the first draft, nothing outside the repaired text.
    expect("周五发布。".startsWith(deltas(all))).toBe(true)
    // When text was streamed and then replaced, a `replace` frame precedes the final frame so the client need not
    // compare. Without streamed text there is no such frame.
    const names = all.map((frame) => frame.event)
    expect(names.includes("replace")).toBe(deltas(all) !== "")
    if (names.includes("replace")) expect(names.at(-2)).toBe("replace")
  })

  test("a model failure yields one error frame with the same envelope as an HTTP error", async () => {
    script = async () => ({ kind: "failed", reason: "upstream" })
    const raw = await frames(await ask({ ...QUESTION, stream: true }))
    const all = afterStart(raw)
    expect(all).toHaveLength(1)
    expect(all[0]?.event).toBe("error")
    expect(all[0]?.data["error"]).toMatchObject({ code: "model_failed", type: "server", status: 502, retryable: true, request_id: raw[0]?.data["request_id"] })
  })

  test("evidence deleted mid-generation: no further text is sent and the final frame is 409 evidence_changed", async () => {
    let release!: () => void
    const paused = new Promise<void>((resolve) => { release = resolve })
    let reached!: () => void
    const midway = new Promise<void>((resolve) => { reached = resolve })
    script = async (contexts, onDelta, signal) => {
      onDelta?.("蓝莓协议")
      reached()
      await paused
      // The gate cancels the model when the evidence changes; like the real model, the stub throws when cancelled.
      signal?.throwIfAborted()
      onDelta?.("的负责人是小林，这是删除之后才生成的私密内容")
      return { kind: "generated", answer: `蓝莓协议的负责人是小林，这是删除之后才生成的私密内容 [${label(contexts)}]。` }
    }
    const pending = ask({ ...QUESTION, stream: true })
    await midway
    expect((await files.remove("/notes/plan.md")).status).toBeLessThan(300)
    release()
    const all = await frames(await pending)
    expect(all.at(-1)?.event).toBe("error")
    expect(all.at(-1)?.data["error"]).toMatchObject({ code: "evidence_changed", status: 409 })
    expect(deltas(all)).not.toContain("私密内容")
  })

  test("include evidence: the start frame carries the evidence list without text, identical to the final frame", async () => {
    const all = await frames(await ask({ ...QUESTION, stream: true, include: ["evidence"] }))
    const evidence = all[0]?.data["evidence"] as readonly Json[]
    expect(all[0]?.event).toBe("start")
    expect(evidence.length).toBeGreaterThan(0)
    expect(evidence[0]).toMatchObject({ citation_id: expect.any(String), entry_id: expect.any(String), path: "/notes/plan.md" })
    expect(evidence[0]?.["text"]).toBeUndefined()
    expect(all.at(-1)?.data["evidence"]).toEqual(evidence)
  })

  test("the caller disconnects mid-read: the model is cancelled, the slot is released and the next question works", async () => {
    let reached!: () => void
    const midway = new Promise<void>((resolve) => { reached = resolve })
    let aborted!: (reason: unknown) => void
    const cancelled = new Promise<unknown>((resolve) => { aborted = resolve })
    script = async (_contexts, onDelta, signal) => {
      onDelta?.("蓝莓协议定在周五发布，")
      reached()
      // The real model stops on the signal and throws; the stub waits for the signal and then throws, so the case times
      // out if the signal never arrives.
      await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }) })
      aborted(signal?.reason)
      throw new DOMException("aborted", "AbortError")
    }
    const response = await ask({ ...QUESTION, stream: true })
    const reader = response.body?.getReader()
    await midway
    await reader?.read()
    await reader?.cancel("client went away")
    await cancelled
    // There is only one slot: if it were not released this question would get a 429 after 10 seconds.
    script = async (contexts, onDelta) => speak([`周五 [${label(contexts)}]。`], onDelta)
    const next = await ask(QUESTION)
    expect(next.status).toBe(200)
    expect(await next.json()).toMatchObject({ status: "answered" })
  })

  test("the request is cancelled while the stream is open: the model is cancelled and the slot released as well", async () => {
    let reached!: () => void
    const midway = new Promise<void>((resolve) => { reached = resolve })
    let sawAbort = false
    script = async (_contexts, onDelta, signal) => {
      onDelta?.("蓝莓协议")
      reached()
      await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }) })
      sawAbort = true
      throw new DOMException("aborted", "AbortError")
    }
    const client = new AbortController()
    const response = await Promise.resolve(app.request(ANSWER, {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ ...QUESTION, stream: true }), signal: client.signal,
    }))
    await midway
    client.abort()
    // The stream ends by itself: reading to the end neither throws nor hangs, and no final frame follows the
    // cancellation.
    const rest = await response.text().catch(() => "")
    expect(parseFrames(rest).some((frame) => frame.event === "final")).toBe(false)
    expect(sawAbort).toBe(true)
    script = async (contexts, onDelta) => speak([`周五 [${label(contexts)}]。`], onDelta)
    expect((await ask(QUESTION)).status).toBe(200)
  })

  test("the model fails midway with the caller still connected: the last frame is error, the streamed text is void and the slot is released", async () => {
    script = async (_contexts, onDelta) => {
      onDelta?.("蓝莓协议定在周五发布，")
      throw new DOMException("upstream reset", "AbortError")
    }
    const all = await frames(await ask({ ...QUESTION, stream: true }))
    expect(all.at(-1)?.event).toBe("error")
    expect(all.at(-1)?.data["error"]).toMatchObject({ code: "internal_error", type: "server", status: 500, retryable: true, request_id: expect.any(String) })
    expect(all.filter((frame) => frame.event === "final")).toHaveLength(0)
    script = async (contexts, onDelta) => speak([`周五 [${label(contexts)}]。`], onDelta)
    expect((await ask(QUESTION)).status).toBe(200)
  })

  test("errors before the stream opens are ordinary HTTP responses", async () => {
    const invalid = await ask({ stream: true })
    expect(invalid.status).toBe(422)
    expect(invalid.headers.get("content-type")).toContain("application/json")
    const typed = await ask({ ...QUESTION, stream: "yes" })
    expect(typed.status).toBe(422)
  })
})
