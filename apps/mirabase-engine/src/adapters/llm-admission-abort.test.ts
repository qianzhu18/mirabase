import { afterEach, expect, test, vi } from "vitest"

import { unconfirmedUsage, type ProviderCall, type ProviderCallEstimate, type ProviderCallRecorder } from "../observability/provider-calls.js"
import { raceWithAbort } from "./abort.js"
import { createAnswerProviderFromEnv } from "./llm.js"

// When the caller's signal aborts while the reservation is queued (client disconnect, caller deadline), no request is
// sent, the reservation settles as not sent, and no unhandled rejection remains; `server-runtime` treats an unhandled
// rejection as fatal.

afterEach(() => {
  vi.unstubAllGlobals()
})

const DASHSCOPE = { LLM_BASE_URL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", LLM_API_KEY: "k", LLM_MODEL: "qwen-flash" }

function slowLedger(admitDelayMs: number): ProviderCallRecorder & { estimates: ProviderCallEstimate[]; calls: ProviderCall[]; released: (readonly ProviderCall[])[] } {
  const state = { estimates: [] as ProviderCallEstimate[], calls: [] as ProviderCall[], released: [] as (readonly ProviderCall[])[] }
  return {
    ...state,
    record: (call) => { state.calls.push(call) },
    admit: async (estimate) => {
      state.estimates.push(await estimate())
      await new Promise((resolve) => setTimeout(resolve, admitDelayMs))
      return { release: (recorded) => { state.released.push(recorded) } }
    },
  }
}

async function collectUnhandled(run: () => Promise<void>, settleMs: number): Promise<readonly unknown[]> {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on("unhandledRejection", onUnhandled)
  try {
    await run()
    await new Promise((resolve) => setTimeout(resolve, settleMs))
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
  return unhandled
}

test("answer: a client disconnect while the reservation is queued sends no request, bills nothing and leaves no unhandled rejection", async () => {
  const fetchSpy = vi.fn(() => new Promise<Response>(() => undefined))
  vi.stubGlobal("fetch", fetchSpy)
  const recorder = slowLedger(300)
  const answerer = createAnswerProviderFromEnv(DASHSCOPE, { recorder })
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error("client went away")), 50)
  const unhandled = await collectUnhandled(async () => {
    await expect(answerer.generateAnswer("q", [], undefined, undefined, undefined, controller.signal)).rejects.toThrow("client went away")
  }, 200)
  expect(unhandled).toEqual([])
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(recorder.calls).toEqual([])
  expect(recorder.released).toHaveLength(1)
  const estimate = recorder.estimates[0]
  expect(estimate === undefined ? "missing" : unconfirmedUsage(estimate, recorder.released[0] ?? [])).toBeUndefined()
})

test("raceWithAbort throws at once on an aborted signal, and the abandoned promise rejecting later is not an unhandled rejection", async () => {
  const controller = new AbortController()
  controller.abort(new Error("already"))
  const unhandled = await collectUnhandled(async () => {
    const late = new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error("late")), 20) })
    await expect(raceWithAbort(late, controller.signal)).rejects.toThrow("already")
  }, 60)
  expect(unhandled).toEqual([])
})
