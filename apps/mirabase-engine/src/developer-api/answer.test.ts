import { afterEach, beforeEach, describe, expect, test } from "vitest"

import type { AnswerContext, AnswerProviderOptions, AnswerResult } from "../adapters/llm.js"
import { createMemoryObjectStore } from "../object-store/index.js"
import { processUntilIdle } from "../ingest.js"
import { textParsers } from "../ingest/distill-test-support.js"
import { ABSTAIN_ANSWER, DEVELOPER_ABSTAIN_SENTINEL } from "../recall/abstain.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import { FILE_ENV, fileClient, type FileClient, type Json } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// `POST /v2/retrieval/answer`: real routes, a real key and a real database; the model is a stub that answers from a
// script and records the evidence it receives. Interleavings during generation are fixed with promise gates: the stub
// stops at the gate, the test deletes evidence or revokes the key, then releases it. No sleeps.

const ANSWER = "/v2/retrieval/answer"
const EMPTY_SPACE = "col-answer-empty"
const ENV = { ...FILE_ENV, MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0" }

type Call = { readonly question: string; readonly contexts: readonly AnswerContext[]; readonly options: AnswerProviderOptions | undefined }
type Script = (call: Call, index: number) => Promise<AnswerResult>

let fixture: ApiKeyFixture
let app: ApiKeyFixture["app"]
let admin: SeededApiKey
let files: FileClient
let calls: Call[]
let script: Script

function cite(call: Call, prefix = "蓝莓协议定在周五"): AnswerResult {
  // Cites the evidence that contains the queried term: the route also adds recent changes, and their position is not
  // under test here.
  const relevant = call.contexts.find((context) => context.text.includes("蓝莓协议")) ?? call.contexts[0]
  return { kind: "generated", answer: `${prefix} [${relevant?.label ?? "c9"}]。` }
}

async function open(options: { readonly noop?: true } = {}): Promise<void> {
  calls = []
  script = async (call) => cite(call)
  fixture = await createApiKeyFixture({
    objectStore: createMemoryObjectStore(), engineEnv: ENV, searchIndex: new FakeSearchIndex(),
    entryCentroidIndex: new FakeEntryCentroidIndex(), parsers: textParsers(),
    ...(options.noop === true ? {} : {
      answerer: {
        async generateAnswer(question, contexts, _onDelta, _history, _page, _signal, providerOptions) {
          const call = { question, contexts, options: providerOptions }
          calls.push(call)
          return script(call, calls.length - 1)
        },
      },
    }),
  })
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  await fixture.admin.query(
    "INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ($1, 'tenant-acme', 'empty', 'principal-alice')", [EMPTY_SPACE],
  )
  admin = await fixture.seedKey({ principalId: "principal-alice" })
  app = fixture.appWithEnv(ENV)
  files = fileClient(app, () => admin.token)
  await files.write("/notes/plan.md", "蓝莓协议定在周五发布，负责人是小林。\n")
  await files.write("/notes/other.md", "无关的周报内容。\n")
  await processUntilIdle(fixture.engine)
}

beforeEach(async () => { await open() }, 120_000)
afterEach(async () => { await fixture.close() })

function ask(body: Json, token = admin.token): Promise<Response> {
  return Promise.resolve(app.request(ANSWER, { method: "POST", headers: keyHeaders(token), body: JSON.stringify(body) }))
}

const QUESTION = { question: "蓝莓协议什么时候发布？", tier: "fast" }

type AnswerBody = {
  readonly status: string
  readonly answer: string
  readonly reason?: string
  readonly citations: readonly Json[]
  readonly evidence_count: number
  readonly pack_id: string
  readonly partial: boolean
  readonly route: Json
}

async function traceRows(): Promise<readonly { readonly id: string; readonly answer: string | null }[]> {
  return (await fixture.admin.query<{ id: string; answer: string | null }>(
    "SELECT id, answer FROM recall_traces WHERE retrieval ->> 'answer' = 'true'",
  )).rows
}

async function answerEvents(): Promise<number> {
  return Number((await fixture.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM access_events WHERE action = 'retrieval.answer'")).rows[0]?.n)
}

describe("answering", () => {
  test("the answer carries citations and lists only cited evidence; the trace records the answer and pack_id can be reported back", async () => {
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body).toMatchObject({ status: "answered", partial: expect.any(Boolean) })
    expect(body.answer).toContain("蓝莓协议定在周五")
    expect(body.citations).toEqual([expect.objectContaining({ space_id: TREE_SPACE, path: "/notes/plan.md" })])
    expect(body.answer).toContain(`[${String(body.citations[0]?.["citation_id"])}]`)
    expect(String(body.citations[0]?.["text"])).toContain("蓝莓协议")
    expect(body.evidence_count).toBe(calls[0]?.contexts.length)
    expect(body.route).toMatchObject({ tier: "fast" })
    // The model receives only the title, the text and this round's citation labels; the citation mode is fixed to
    // labeled.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.question).toBe("蓝莓协议什么时候发布？")
    expect(calls[0]?.options).toMatchObject({ citationMode: "labeled" })
    expect(calls[0]?.options?.repairDraft).toBeUndefined()
    expect(await traceRows()).toEqual([{ id: body.pack_id, answer: body.answer }])
    expect(await answerEvents()).toBe(1)
    const feedback = await app.request(`/v2/retrieval/context/${body.pack_id}/feedback`, {
      method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ used_citation_ids: [body.citations[0]?.["citation_id"]] }),
    })
    expect(feedback.status).toBe(204)
  })

  test("without evidence the model is not called: abstained/no_evidence, and the trace is still written", async () => {
    const body = await ok<AnswerBody>(await ask({ ...QUESTION, space_ids: [EMPTY_SPACE] }))
    expect(body).toMatchObject({ status: "abstained", answer: "", reason: "no_evidence", citations: [], evidence_count: 0 })
    expect(calls).toEqual([])
    expect((await traceRows()).map((row) => row.id)).toEqual([body.pack_id])
  })

  test("the model abstains: abstained/model_abstained and no answer is written", async () => {
    script = async () => ({ kind: "generated", answer: ABSTAIN_ANSWER })
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body).toMatchObject({ status: "abstained", answer: "", reason: "model_abstained", citations: [] })
    expect(await traceRows()).toEqual([{ id: body.pack_id, answer: null }])
  })

  test("zero citations are repaired once: the second call carries the draft, and the reply with labels added is the answer", async () => {
    script = async (call, index) => index === 0 ? { kind: "generated", answer: "周五发布。" } : cite(call)
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body.status).toBe("answered")
    expect(calls).toHaveLength(2)
    expect(calls[1]?.options?.repairDraft).toBe("周五发布。")
  })

  test("still zero citations after the repair: abstained/insufficient_evidence after exactly two model calls", async () => {
    script = async () => ({ kind: "generated", answer: "周五发布。" })
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body).toMatchObject({ status: "abstained", reason: "insufficient_evidence", answer: "" })
    expect(calls).toHaveLength(2)
  })

  test("the repair call fails: the uncited draft is not returned as an answer; 502 model_failed, retryable, trace deleted (K2)", async () => {
    script = async (_call, index) => index === 0 ? { kind: "generated", answer: "周五发布。" } : { kind: "failed", reason: "upstream exploded" }
    const response = await ask(QUESTION)
    expect(await failureOf(response)).toMatchObject({ status: 502, code: "model_failed", action: "retry_later" })
    expect(calls).toHaveLength(2)
    expect(await traceRows()).toEqual([])
  })

  test("without history, a model reply asking what the question is gets one zero-citation repair", async () => {
    // The model sometimes replies to a complete question by asking for the question; that must not pass as a clarifying
    // question.
    script = async (call, index) => index === 0 ? { kind: "generated", answer: "当前未提供具体问题。请告诉我你想查询哪部分内容？" } : cite(call)
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body.status).toBe("answered")
    expect(body.citations).not.toHaveLength(0)
    expect(calls).toHaveLength(2)
  })

  test("with history, a short clarifying question is returned as is, without repair", async () => {
    script = async () => ({ kind: "generated", answer: "你指的是哪个协议？" })
    const body = await ok<AnswerBody>(await ask({
      question: "那个什么时候发布？", tier: "fast",
      // The history names the topic, and only a search query that includes it finds evidence: answers do not take
      // recent changes by default, so without relevant evidence the model is not called.
      history: [{ role: "user", content: "蓝莓协议和另一个协议都要发布。" }, { role: "assistant", content: "好的。" }],
    }))
    expect(body).toMatchObject({ status: "answered", answer: "你指的是哪个协议？" })
    expect(calls).toHaveLength(1)
  })

  test("invented citation labels are removed and stay out of citations", async () => {
    script = async () => ({ kind: "generated", answer: "周五 [c1] 发布 [c99] [3]。" })
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body.answer).not.toContain("c99")
    expect(body.answer).not.toContain("[3]")
    expect(body.citations.map((citation) => citation["citation_id"])).toEqual(["c1"])
  })

  test("history is accepted and a follow-up is searched together with the previous turn; output_language affects generation only", async () => {
    const body = await ok<AnswerBody>(await ask({
      question: "那负责人是谁？", tier: "fast", output_language: "en",
      history: [{ role: "user", content: "蓝莓协议什么时候发布？" }, { role: "assistant", content: "周五 [c1]。" }],
    }))
    expect(body.status).toBe("answered")
    expect(calls[0]?.options).toMatchObject({ outputLanguage: "en" })
    expect(calls[0]?.contexts.some((context) => context.text.includes("蓝莓协议"))).toBe(true)
  })

  test("the \"today\" given to the model follows the request's reference time and time zone; citations carry the content's time", async () => {
    const body = await ok<AnswerBody>(await ask({
      question: "蓝莓协议什么时候发布？", tier: "fast", reference_time: "2026-01-05T01:00:00Z", timezone: "America/Los_Angeles",
    }))
    expect(body.status).toBe("answered")
    // 01:00Z is still the previous day in Los Angeles.
    expect(calls[0]?.options?.requestInfo).toMatchObject({ timeZone: "America/Los_Angeles" })
    expect(calls[0]?.options?.requestInfo?.today).toContain("2026-01-04")
    expect(typeof body.citations[0]?.["modified_at"]).toBe("string")
    // The defaults are the current time and the deployment's time zone.
    await ok<AnswerBody>(await ask({ question: "蓝莓协议什么时候发布？", tier: "fast" }))
    expect(calls.at(-1)?.options?.requestInfo).toMatchObject({ timeZone: "UTC" })
  })
})

describe("rejections", () => {
  test("a model failure is a retryable 502 model_failed and the trace is deleted", async () => {
    script = async () => ({ kind: "failed", reason: "upstream exploded" })
    const response = await ask(QUESTION)
    expect(await failureOf(response)).toMatchObject({ status: 502, code: "model_failed", action: "retry_later" })
    expect(await traceRows()).toEqual([])
  })

  test("without knowledge:answer the response is 403 and neither the model nor retrieval is touched", async () => {
    const reader = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    expect((await failureOf(await ask(QUESTION, reader.token))).status).toBe(403)
    expect(calls).toEqual([])
    expect(await traceRows()).toEqual([])
  })

  test("a key narrowed to another Space: invisible evidence never reaches the model, and naming an invisible Space is 404", async () => {
    const bound = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [EMPTY_SPACE] })
    const body = await ok<AnswerBody>(await ask(QUESTION, bound.token))
    expect(body).toMatchObject({ status: "abstained", reason: "no_evidence" })
    expect(calls).toEqual([])
    expect((await failureOf(await ask({ ...QUESTION, space_ids: [TREE_SPACE] }, bound.token))).status).toBe(404)
  })

  test("body validation: the question is required and history is at most 10 turns", async () => {
    expect((await failureOf(await ask({ tier: "fast" }))).status).toBe(422)
    const turns = Array.from({ length: 11 }, () => ({ role: "user", content: "x" }))
    expect((await failureOf(await ask({ ...QUESTION, history: turns }))).status).toBe(422)
  })
})

describe("interleavings during generation (promise gates)", () => {
  type Gate = { readonly entered: Promise<void>; readonly release: () => void }

  /**
   * The stub stops at the gate on entering the model; when `entered` resolves it holds the evidence and has not
   * returned an answer.
   */
  function gateScript(): Gate {
    let enter = (): void => undefined
    let release = (): void => undefined
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const held = new Promise<void>((resolve) => { release = resolve })
    script = async (call) => {
      enter()
      await held
      return cite(call)
    }
    return { entered, release }
  }

  test("evidence deleted during generation: 409 evidence_changed and the trace is deleted", async () => {
    const gate = gateScript()
    const pending = ask(QUESTION)
    await gate.entered
    expect((await files.remove("/notes/plan.md")).status).toBe(200)
    gate.release()
    expect(await failureOf(await pending)).toMatchObject({ status: 409, code: "evidence_changed", action: "retry_request" })
    expect(await traceRows()).toEqual([])
  })

  test("the key is revoked during generation: 401 and the answer never leaves the process", async () => {
    const caller = await fixture.seedKey({ principalId: "principal-alice" })
    const gate = gateScript()
    const pending = ask(QUESTION, caller.token)
    await gate.entered
    const revoked = await app.request(`/v2/api-keys/${caller.id}`, { method: "DELETE", headers: keyHeaders(admin.token) })
    expect(revoked.status, await revoked.clone().text()).toBeLessThan(300)
    gate.release()
    const response = await pending
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain("周五")
    expect(await traceRows()).toEqual([])
  })

  test("nothing changes before the gate is released: the answer is returned normally (control)", async () => {
    const gate = gateScript()
    const pending = ask(QUESTION)
    await gate.entered
    gate.release()
    expect((await ok<AnswerBody>(await pending)).status).toBe("answered")
  })
})

describe("no model configured", () => {
  beforeEach(async () => {
    await fixture.close()
    await open({ noop: true })
  }, 120_000)

  test("the null implementation is a non-retryable 503 answer_not_configured: no retrieval, no trace, no answer recorded", async () => {
    const response = await ask(QUESTION)
    // A missing model is not fixed by retrying: the envelope says not retryable, and the next step is to run a model on
    // the context pack.
    expect(((await response.clone().json()) as { error: { retryable: boolean } }).error.retryable).toBe(false)
    expect(await failureOf(response)).toMatchObject({ status: 503, code: "answer_not_configured", action: "use_context_with_your_model" })
    expect(await traceRows()).toEqual([])
    expect(await answerEvents()).toBe(0)
  })
})

describe("developer-neutral answers (2026-11-29: the developer API has nothing to do with the App)", () => {
  test("the abstain token alone is an abstain; a partial answer comes back without it", async () => {
    script = async () => ({ kind: "generated", answer: DEVELOPER_ABSTAIN_SENTINEL })
    const abstained = await ok<AnswerBody>(await ask(QUESTION))
    expect(abstained).toMatchObject({ status: "abstained", answer: "", reason: "model_abstained", citations: [] })
    script = async (call) => {
      const label = call.contexts.find((context) => context.text.includes("蓝莓协议"))?.label ?? "c1"
      return { kind: "generated", answer: `The release is on Friday [${label}]. Who approves it is not covered.\n\n${DEVELOPER_ABSTAIN_SENTINEL}` }
    }
    const partial = await ok<AnswerBody>(await ask(QUESTION))
    expect(partial.status).toBe("answered")
    expect(partial.answer).not.toContain("NO_ANSWER")
    expect(partial.answer).toMatch(/^The release is on Friday \[c\d+\]\. Who approves it is not covered\.$/u)
  })

  test("the App sentence a model may still print is stripped from a partial answer too", async () => {
    script = async (call) => {
      const label = call.contexts.find((context) => context.text.includes("蓝莓协议"))?.label ?? "c1"
      return { kind: "generated", answer: `The release is on Friday [${label}]. ${ABSTAIN_ANSWER}` }
    }
    const body = await ok<AnswerBody>(await ask(QUESTION))
    expect(body.status).toBe("answered")
    expect(body.answer).not.toMatch(/[一-鿿]/u)
  })

  test("MIRABASE_DEVELOPER_ANSWER_PROMPT=shared no longer brings the App prompt back", async () => {
    app = fixture.appWithEnv({ ...ENV, MIRABASE_DEVELOPER_ANSWER_PROMPT: "shared" })
    await ok<AnswerBody>(await ask(QUESTION))
    expect(calls.at(-1)?.options).toMatchObject({ promptProfile: "developer" })
  })
})
