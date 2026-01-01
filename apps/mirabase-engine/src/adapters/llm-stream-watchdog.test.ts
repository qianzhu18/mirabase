import { afterEach, expect, test, vi } from "vitest"

import { createFactExtractorFromEnv } from "./llm.js"

// Settle guarantee of `streamChatOnce`: however the transport fails, an attempt returns a visible failure in bounded
// time. Combined abort signals can lose their timeout on some Node versions (nodejs/node#57736), and undici has had
// body streams that never settle. A pending promise with no other live handle lets node exit normally without even an
// uncaughtException. An orphaned promise must become a retryable failure, not a silent hang or exit.

const LOCAL_ONLY = { LLM_BASE_URL: "http://127.0.0.1:4020/v1", LLM_MODEL: "ornith-1.0-9b" }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test("orphaned stream: a body that does not settle after abort is failed within the grace period instead of hanging silently", async () => {
  vi.useFakeTimers()
  // A body that never yields bytes and ignores abort, equivalent to a transport-level orphan. The stubbed fetch ignores
  // the signal, so nothing settles after the idle abort; only the watchdog rescues it.
  const fetchMock = vi.fn(async () => {
    const body = new ReadableStream<Uint8Array>({ pull: () => new Promise<never>(() => {}) })
    return new Response(body, { status: 200 })
  })
  vi.stubGlobal("fetch", fetchMock)

  const extraction = createFactExtractorFromEnv(LOCAL_ONLY).extractFacts("prompt")
  // 3 rounds × (120 s idle + 15 s grace) + two backoffs (0.5 s + 2 s).
  await vi.advanceTimersByTimeAsync(3 * (120_000 + 15_000) + 3_000)
  const result = await extraction

  // Each round was accepted by the provider and produced nothing: three billed calls with 0 characters each.
  expect(result).toEqual({
    kind: "failed",
    reason: expect.stringContaining("treating it as stuck"),
    calls: [{ completionChars: 0 }, { completionChars: 0 }, { completionChars: 0 }],
  })
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

test("idle rescue: when the transport honors abort, 120 seconds without bytes ends as an idle abort and the watchdog stays out", async () => {
  vi.useFakeTimers()
  // A stream that returns headers but never yields bytes. Unlike the orphaned stream it honors abort and ends with the
  // `signal.reason` error, which is the normal idle rescue path.
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    init?.signal?.addEventListener(
      "abort",
      () => streamController?.error(init.signal?.reason ?? new Error("aborted")),
      { once: true },
    )
    return new Response(body, { status: 200 })
  })
  vi.stubGlobal("fetch", fetchMock)

  const extraction = createFactExtractorFromEnv(LOCAL_ONLY).extractFacts("prompt")
  await vi.advanceTimersByTimeAsync(3 * 120_000 + 3_000 + 1_000)
  const result = await extraction

  // Each round was accepted by the provider and produced nothing: three billed calls with 0 characters each.
  expect(result).toEqual({
    kind: "failed",
    reason: expect.stringContaining("upstream sent nothing"),
    calls: [{ completionChars: 0 }, { completionChars: 0 }, { completionChars: 0 }],
  })
  expect(fetchMock).toHaveBeenCalledTimes(3)
})
