import { describe, expect, test } from "vitest"

import { EngineError } from "../../engine-error.js"
import { createDeveloperAnswerEventStream, type DeveloperAnswerEventWriter } from "./developer-answer-sse.js"
import type { DeveloperAnswerResponse } from "./developer-retrieval-contract.js"

// Wire format of the stream only: event ids, comment lines, a single final frame, behavior after cancel. No engine or
// database; route behavior is covered in `developer-api/answer-stream.test.ts`.

const FINAL: DeveloperAnswerResponse = {
  status: "answered", answer: "周五 [c1]。", citations: [], evidence_count: 1, pack_id: "trc_1", partial: false,
  route: { purpose: "answer", tier: "fast", rules_fired: [], sources: [] } as unknown as DeveloperAnswerResponse["route"],
}

function open(run: (writer: DeveloperAnswerEventWriter, signal: AbortSignal) => Promise<void>, heartbeatMs?: number) {
  const request = new AbortController()
  let settled = 0
  const stream = createDeveloperAnswerEventStream({
    requestSignal: request.signal, requestId: "req_1", run, onSettled: () => { settled += 1 },
    ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
  })
  return { stream, request, settled: () => settled }
}

const text = (stream: ReadableStream<Uint8Array>): Promise<string> => new Response(stream).text()

describe("answer stream wire format", () => {
  test("starts with a comment line, then start, delta and final with consecutive ids, and ends after the final frame", async () => {
    const { stream, settled } = open(async (writer) => {
      writer.start({ pack_id: "trc_1", evidence_count: 1, partial: false })
      writer.start({ pack_id: "again", evidence_count: 9, partial: true })
      writer.delta("周五")
      writer.delta("")
      writer.delta(" [c1]。")
      writer.final(FINAL)
      writer.delta("终帧之后不再写")
      writer.error(new EngineError("model_failed", 502, "late"))
    })
    expect(await text(stream)).toBe([
      ": stream open\n\n",
      "id: 1\nevent: start\ndata: {\"request_id\":\"req_1\",\"pack_id\":\"trc_1\",\"evidence_count\":1,\"partial\":false}\n\n",
      "id: 2\nevent: delta\ndata: {\"text\":\"周五\"}\n\n",
      "id: 3\nevent: delta\ndata: {\"text\":\" [c1]。\"}\n\n",
      `id: 4\nevent: final\ndata: ${JSON.stringify(FINAL)}\n\n`,
    ].join(""))
    expect(settled()).toBe(1)
  })

  test("sends a replace frame before final only when the streamed text differs from the final answer", async () => {
    const replaced = await text(open(async (writer) => {
      writer.delta("第一稿")
      writer.final(FINAL)
    }).stream)
    expect(replaced).toContain("id: 2\nevent: replace\ndata: {}\n\nid: 3\nevent: final\n")
    const silent = await text(open(async (writer) => { writer.final({ ...FINAL, status: "abstained", answer: "" }) }).stream)
    expect(silent).not.toContain("event: replace")
  })

  test("an error frame is terminal, uses the HTTP error envelope with its category, and omits details for unknown errors", async () => {
    const known = await text(open(async () => { throw new EngineError("evidence_changed", 409, "Evidence changed during generation.") }).stream)
    expect(JSON.parse(/^data: (.+)$/mu.exec(known)?.[1] ?? "null")).toEqual({
      error: {
        code: "evidence_changed", type: "conflict", status: 409, message: "Evidence changed during generation.", retryable: false, request_id: "req_1",
        remediation: expect.objectContaining({ action: expect.any(String) }),
      },
    })
    const unknown = await text(open(async () => { throw new Error("pg: connection reset at /var/secret") }).stream)
    expect(unknown).not.toContain("secret")
    expect(unknown).toContain("\"code\":\"internal_error\"")
    const silent = await text(open(async () => undefined).stream)
    expect(silent).toContain("event: error")
  })

  test("idle heartbeats are comments without an id, do not consume event ids, and stop after the final frame", async () => {
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const { stream } = open(async (writer) => {
      writer.start({ pack_id: "trc_1", evidence_count: 1, partial: false })
      await gate
      writer.final(FINAL)
    }, 5)
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    while (!seen.includes(": ping\n\n")) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value)
    }
    expect(seen).toContain(": ping\n\n")
    finish()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      seen += decoder.decode(value)
    }
    expect(seen).toContain("id: 2\nevent: final\n")
    expect(seen.endsWith(`data: ${JSON.stringify(FINAL)}\n\n`)).toBe(true)
  })

  test("caller cancel aborts the run signal, releases the slot once after the run settles, and writes no more frames", async () => {
    let signalSeen: AbortSignal | undefined
    let finish!: () => void
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const { stream, settled } = open(async (writer, signal) => {
      signalSeen = signal
      writer.delta("第一段")
      await gate
      writer.delta("取消之后")
      writer.final(FINAL)
    })
    const reader = stream.getReader()
    await reader.read()
    await reader.read()
    await reader.cancel("gone")
    expect(signalSeen?.aborted).toBe(true)
    expect(settled()).toBe(0)
    finish()
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled()).toBe(1)
  })

  test("request signal abort takes the same path, including an abort before the stream opens", async () => {
    const { stream, request, settled } = open(async (_writer, signal) => {
      await new Promise<void>((resolve) => { signal.addEventListener("abort", () => resolve(), { once: true }) })
      throw new DOMException("aborted", "AbortError")
    })
    request.abort()
    const body = await text(stream)
    expect(body).toBe(": stream open\n\n")
    expect(settled()).toBe(1)
  })
})
