import { afterEach, describe, expect, test, vi } from "vitest"

import type { ProviderCall, ProviderCallRecorder } from "../observability/provider-calls.js"

import {
  DASHSCOPE_RERANK_BASE_URL,
  DASHSCOPE_RERANK_MODEL,
  createDashscopeReranker,
  createFailoverReranker,
  JINA_RERANK_MODEL,
  JINA_RERANK_URL,
  createJinaReranker,
  createNoopReranker,
  createRerankerFromEnv,
} from "./rerank.js"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const CANDIDATES = [
  { index: 10, text: "New makeup trends focus on bold colors" },
  { index: 20, text: "Organic skincare for sensitive skin with aloe vera" },
  { index: 30, text: "Holographic highlighter and neon eyeliner looks" },
  { index: 40, text: "Chamomile cleanser for sensitive skin" },
] as const

function readBody(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>
}

test("jina rerank calls the official /v1/rerank shape and maps returned positions back to each candidate's own index", async () => {
  let seenUrl = ""
  let seenAuth: string | null = null
  let seenBody: Record<string, unknown> = {}
  const fetchMock = vi.fn((url: unknown, init?: RequestInit) => {
    seenUrl = String(url)
    seenAuth = new Headers(init?.headers).get("authorization")
    seenBody = readBody(init)
    return Promise.resolve(
      Response.json({
        results: [
          { index: 1, relevance_score: 0.91 },
          { index: 3, relevance_score: 0.8 },
          { index: 0, relevance_score: 0.11 },
        ],
      }),
    )
  })
  vi.stubGlobal("fetch", fetchMock)

  const ranked = await createJinaReranker("jina-test-key").rerank("organic sensitive skin", CANDIDATES, 4)

  expect(seenUrl).toBe(JINA_RERANK_URL)
  expect(seenAuth).toBe("Bearer jina-test-key")
  expect(seenBody).toEqual({
    model: JINA_RERANK_MODEL,
    query: "organic sensitive skin",
    top_n: 4,
    documents: CANDIDATES.map((candidate) => candidate.text),
    return_documents: false,
    return_embeddings: false,
    max_tokens_per_doc: 2048,
  })
  expect(ranked.map((item) => item.index)).toEqual([20, 40, 10])
  // Every score must come back: `selectAuthorizedRecallHits` decides from the presence of scores whether rerank was
  // applied, and without them the RRF fusion score would pose as relevance.
  expect(ranked.map((item) => item.score)).toEqual([0.91, 0.8, 0.11])
})

// Jina's error body uses `detail`, not OpenAI's `error.message`. Reading the wrong field hides fixable causes such as
// an exhausted balance behind "(402): unknown".
test("a failed jina rerank puts the upstream detail in the error message", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ detail: "insufficient balance" }, { status: 402 }))),
  )

  await expect(createJinaReranker("jina-test-key").rerank("q", CANDIDATES, 2)).rejects.toThrow(
    "jina rerank failed (402): insufficient balance",
  )
})

test("jina rerank throws on an out-of-range index instead of silently dropping candidates", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ results: [{ index: 99, relevance_score: 0.5 }] }))),
  )

  await expect(createJinaReranker("jina-test-key").rerank("q", CANDIDATES, 2)).rejects.toThrow("out-of-range index")
})

test("jina rerank forwards cancellation and preserves the original reason", async () => {
  const controller = new AbortController()
  const reason = new Error("cancel rerank")
  let signal: AbortSignal | undefined
  const fetchMock = vi.fn((_url: unknown, init?: RequestInit) => {
    const requestSignal = init?.signal ?? undefined
    signal = requestSignal
    return new Promise<Response>((_resolve, reject) => {
      requestSignal?.addEventListener("abort", () => reject(requestSignal.reason), { once: true })
    })
  })
  vi.stubGlobal("fetch", fetchMock)

  const rerank = createJinaReranker("key").rerank("q", [{ index: 0, text: "candidate" }], 1, controller.signal)
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
  controller.abort(reason)

  await expect(rerank).rejects.toBe(reason)
  expect(signal?.aborted).toBe(true)
})

test("noop rerank checks cancellation before slicing candidates", async () => {
  const controller = new AbortController()
  const reason = new Error("cancel noop rerank")
  controller.abort(reason)

  await expect(createNoopReranker().rerank("q", [{ index: 0, text: "candidate" }], 1, controller.signal)).rejects.toBe(reason)
})

describe("createRerankerFromEnv", () => {
  test("MIRABASE_RERANK=jina uses Jina, and the model label carries the real provider and model name", () => {
    const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "jina-test-key" })
    expect(reranker.model).toBe(`jina:${JINA_RERANK_MODEL}`)
  })

  test("MIRABASE_RERANK=jina without a key fails at startup", () => {
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "jina" })).toThrow(
      "MIRABASE_RERANK=jina but JINA_API_KEY is missing",
    )
  })

  test("MIRABASE_RERANK_MODEL changes the model, and the default stays the pinned one", () => {
    const reranker = createRerankerFromEnv({
      MIRABASE_RERANK: "jina",
      JINA_API_KEY: "jina-test-key",
      MIRABASE_RERANK_MODEL: "jina-reranker-v2-base-multilingual",
    })
    expect(reranker.model).toBe("jina:jina-reranker-v2-base-multilingual")
  })

  test("auto uses Jina when JINA_API_KEY is present", () => {
    expect(createRerankerFromEnv({ JINA_API_KEY: "jina-test-key" }).model).toBe(`jina:${JINA_RERANK_MODEL}`)
  })

  test("auto with nothing configured is a noop", () => {
    expect(createRerankerFromEnv({}).model).toBe("none")
  })

  test("MIRABASE_RERANK=none turns rerank off", () => {
    expect(createRerankerFromEnv({ MIRABASE_RERANK: "none" }).model).toBe("none")
  })

  // Cohere is retired. This must throw rather than fall back to noop: silently losing rerank hands the whole abstain
  // decision to the answer model (see recall-funnel.ts).
  test("MIRABASE_RERANK=cohere fails at startup instead of silently falling back to noop", () => {
    const build = (): unknown => createRerankerFromEnv({ MIRABASE_RERANK: "cohere", COHERE_API_KEY: "sk-anything" })
    expect(build).toThrow(/has been removed/)
    expect(build).toThrow(/jina/)
  })

  // Negative control: a leftover Cohere key alone must never make auto call Cohere.
  test("auto with only COHERE_API_KEY falls to noop and does not enable Cohere", () => {
    expect(createRerankerFromEnv({ COHERE_API_KEY: "sk-leftover" }).model).toBe("none")
  })

  // An existing deployment may pin MIRABASE_RERANK_MODEL to a Cohere model such as rerank-multilingual-v3.0. Passing it
  // to Jina would give a 4xx on every query, and since rerank failures are caught, rerank would fail silently. So it
  // must be rejected at startup.
  test.each(["rerank-multilingual-v3.0", "rerank-v3.5"])(
    "an existing MIRABASE_RERANK_MODEL=%s fails at startup and is not passed to Jina",
    (staleModel) => {
      expect(() =>
        createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "jina-test-key", MIRABASE_RERANK_MODEL: staleModel }),
      ).toThrow(/is a removed Cohere model/)
    },
  )
})

describe("fallback reranker", () => {
  test("DashScope rerank calls the native interface shape and maps positions back to each candidate's own index", async () => {
    let seenUrl = ""
    let seenBody: Record<string, unknown> = {}
    vi.stubGlobal("fetch", vi.fn((url: unknown, init?: RequestInit) => {
      seenUrl = String(url)
      seenBody = readBody(init)
      return Promise.resolve(Response.json({ output: { results: [{ index: 3, relevance_score: 0.7 }, { index: 1, relevance_score: 0.6 }] }, usage: { total_tokens: 9 } }))
    }))
    const ranked = await createDashscopeReranker("dk").rerank("sensitive skin", CANDIDATES, 2)
    expect(seenUrl).toBe(`${DASHSCOPE_RERANK_BASE_URL}/api/v1/services/rerank/text-rerank/text-rerank`)
    expect(seenBody).toEqual({
      model: DASHSCOPE_RERANK_MODEL,
      input: { query: "sensitive skin", documents: CANDIDATES.map((candidate) => candidate.text) },
      parameters: { top_n: 2, return_documents: false },
    })
    expect(ranked).toEqual([{ index: 40, score: 0.7 }, { index: 20, score: 0.6 }])
  })

  test("DashScope rerank accepts a DASHSCOPE_NATIVE_BASE_URL ending in /api/v1 without duplicating /api/v1", async () => {
    const seen: string[] = []
    vi.stubGlobal("fetch", vi.fn((url: unknown) => {
      seen.push(String(url))
      return Promise.resolve(Response.json({ output: { results: [{ index: 0, relevance_score: 0.5 }] } }))
    }))
    await createDashscopeReranker("dk", DASHSCOPE_RERANK_MODEL, "https://ws-1.ap-southeast-1.maas.aliyuncs.com/api/v1").rerank("q", CANDIDATES, 1)
    await createDashscopeReranker("dk", DASHSCOPE_RERANK_MODEL, "https://ws-1.ap-southeast-1.maas.aliyuncs.com/").rerank("q", CANDIDATES, 1)
    expect(seen).toEqual([
      "https://ws-1.ap-southeast-1.maas.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank",
      "https://ws-1.ap-southeast-1.maas.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank",
    ])
  })

  test("a failed DashScope rerank throws instead of returning unscored results", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ code: "Throttling", message: "slow down" }, { status: 429 }))))
    await expect(createDashscopeReranker("dk").rerank("q", CANDIDATES, 2)).rejects.toThrow("dashscope rerank failed (429): slow down")
  })

  const scored = (model: string, score: number) => ({
    model,
    rerank: vi.fn((_query: string, candidates: readonly { index: number }[]) => Promise.resolve(candidates.map((candidate) => ({ index: candidate.index, score })))),
  })

  test("the fallback is untouched while the primary reranker works", async () => {
    const primary = scored("a", 0.9)
    const fallback = scored("b", 0.1)
    const onFailover = vi.fn()
    const reranker = createFailoverReranker(primary, fallback, { onFailover })
    expect((await reranker.rerank("q", CANDIDATES, 4))[0]?.score).toBe(0.9)
    expect(fallback.rerank).not.toHaveBeenCalled()
    expect(onFailover).not.toHaveBeenCalled()
    expect(reranker.model).toBe("a+b")
  })

  test("an error from the primary reranker switches to the fallback", async () => {
    const primary = { model: "a", rerank: vi.fn(() => Promise.reject(new Error("503"))) }
    const fallback = scored("b", 0.4)
    const onFailover = vi.fn()
    const ranked = await createFailoverReranker(primary, fallback, { onFailover }).rerank("q", CANDIDATES, 4)
    expect(ranked.map((item) => item.score)).toEqual([0.4, 0.4, 0.4, 0.4])
    expect(onFailover).toHaveBeenCalledWith("error")
  })

  test("a primary reranker that exceeds the time limit is cancelled and the fallback is used", async () => {
    let primaryAborted = false
    const primary = {
      model: "a",
      rerank: (_q: string, _c: unknown, _n: number, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => { primaryAborted = true; reject(new Error("aborted")) })
      }),
    }
    const fallback = scored("b", 0.4)
    const onFailover = vi.fn()
    const ranked = await createFailoverReranker(primary, fallback, { afterMs: 20, onFailover }).rerank("q", CANDIDATES, 4)
    expect(ranked).toHaveLength(4)
    expect(primaryAborted).toBe(true)
    expect(onFailover).toHaveBeenCalledWith("slow")
  })

  test("a caller cancellation is not a primary reranker error and does not switch", async () => {
    const controller = new AbortController()
    const primary = {
      model: "a",
      rerank: (_q: string, _c: unknown, _n: number, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")))
      }),
    }
    const fallback = scored("b", 0.4)
    const pending = createFailoverReranker(primary, fallback).rerank("q", CANDIDATES, 4, controller.signal)
    controller.abort()
    await expect(pending).rejects.toThrow()
    expect(fallback.rerank).not.toHaveBeenCalled()
  })

  test("environment: no fallback by default; with one set there are two models", () => {
    expect(createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "j" }).model).toBe(`jina:${JINA_RERANK_MODEL}`)
    expect(createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "j", MIRABASE_RERANK_FALLBACK: "dashscope", DASHSCOPE_API_KEY: "d" }).model)
      .toBe(`jina:${JINA_RERANK_MODEL}+dashscope:${DASHSCOPE_RERANK_MODEL}`)
    expect(createRerankerFromEnv({ MIRABASE_RERANK: "dashscope", DASHSCOPE_API_KEY: "d" }).model).toBe(`dashscope:${DASHSCOPE_RERANK_MODEL}`)
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "j", MIRABASE_RERANK_FALLBACK: "dashscope" })).toThrow("DASHSCOPE_API_KEY is missing")
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "j", MIRABASE_RERANK_FALLBACK: "jina" })).toThrow("is the same model as the primary reranker")
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "j", MIRABASE_RERANK_FALLBACK: "dashscope", DASHSCOPE_API_KEY: "d", MIRABASE_RERANK_FAILOVER_AFTER_MS: "5" })).toThrow("is invalid")
  })
})

describe("switching to the fallback reranker records usage for both providers", () => {
  test("a primary request abandoned for slowness after it was sent is recorded as an estimated line, and the fallback is recorded normally", async () => {
    const rows: ProviderCall[] = []
    const recorder: ProviderCallRecorder = { record: (row) => { rows.push(row) } }
    vi.stubGlobal("fetch", vi.fn((url: unknown, init?: RequestInit) => {
      if (String(url) === JINA_RERANK_URL) {
        // Never responds until abandoned.
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
      }
      return Promise.resolve(Response.json({ output: { results: [{ index: 0, relevance_score: 0.5 }] }, usage: { total_tokens: 9 } }))
    }))
    const reranker = createFailoverReranker(
      createJinaReranker("jk", JINA_RERANK_MODEL, { recorder }),
      createDashscopeReranker("dk", DASHSCOPE_RERANK_MODEL, DASHSCOPE_RERANK_BASE_URL, { recorder }),
      { afterMs: 20 },
    )
    expect(await reranker.rerank("q", CANDIDATES, 1)).toEqual([{ index: 10, score: 0.5 }])
    const jina = rows.find((row) => row.provider === "jina")
    expect(jina).toMatchObject({ estimated: true, outcome: "error" })
    expect(jina?.totalTokens).toBeGreaterThan(0)
    expect(rows.find((row) => row.provider === "dashscope")).toMatchObject({ totalTokens: 9, estimated: false, outcome: "ok" })
  })

  test("a request that fails before it is sent (unresolvable address) records no usage", async () => {
    const rows: ProviderCall[] = []
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("fetch failed"))))
    await expect(createJinaReranker("jk", JINA_RERANK_MODEL, { recorder: { record: (row) => { rows.push(row) } } }).rerank("q", CANDIDATES, 1)).rejects.toThrow()
    expect(rows.map((row) => row.totalTokens)).toEqual([undefined])
  })
})
