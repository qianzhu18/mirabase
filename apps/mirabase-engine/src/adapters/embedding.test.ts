import { afterEach, describe, expect, test, vi } from "vitest"

import { EMBED_DIM } from "../db/db.js"
import { ProviderRateLimitError } from "../processing-contracts.js"
import type { Embedder } from "./embedding.js"
import {
  DASHSCOPE_EMBED_MODEL,
  DASHSCOPE_SINGAPORE_BASE_URL,
  UNCONFIGURED_EMBEDDER_MODEL,
  createDashscopeEmbedder,
  createEmbedderFromEnv,
  createHashEmbedder,
  createOpenAIEmbedder,
} from "./embedding.js"

// Two silent embedding failures: a hung upstream leaves `fetch` waiting forever while the job holds its lease in
// processing; and one request with hundreds of chunks overloads a local inference server or exceeds a cloud batch
// limit.

afterEach(() => {
  vi.unstubAllGlobals()
})

function vectorsFor(count: number): number[][] {
  return Array.from({ length: count }, () => new Array<number>(EMBED_DIM).fill(0.1))
}

function texts(count: number): string[] {
  return Array.from({ length: count }, (_value, index) => `chunk ${index}`)
}

test("local (OpenAI-compatible) embedding is batched too", async () => {
  const batchSizes: number[] = []
  const fetchMock = vi.fn((_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] }
    batchSizes.push(body.input.length)
    return Promise.resolve(
      Response.json({ data: body.input.map((_text, index) => ({ index, embedding: vectorsFor(1)[0] })) }),
    )
  })
  vi.stubGlobal("fetch", fetchMock)

  const vectors = await createOpenAIEmbedder("http://127.0.0.1:1234/v1").embed(texts(70), "document")

  expect(vectors).toHaveLength(70)
  expect(batchSizes).toEqual([64, 6])
})

test("dashscope calls the Singapore OpenAI-compatible endpoint with text-embedding-v4 at 1024 dimensions", async () => {
  let seenUrl = ""
  let seenAuth: string | null = null
  let seenBody: { model?: string; input?: string[]; dimensions?: number } = {}
  const fetchMock = vi.fn((url: unknown, init?: RequestInit) => {
    seenUrl = String(url)
    seenAuth = new Headers(init?.headers).get("authorization")
    seenBody = JSON.parse(String(init?.body)) as typeof seenBody
    return Promise.resolve(Response.json({ data: [{ index: 0, embedding: vectorsFor(1)[0] }] }))
  })
  vi.stubGlobal("fetch", fetchMock)

  const embedder = createDashscopeEmbedder("dashscope-test-key")
  await embedder.embed(["一条中英混合的 chunk"], "document")

  expect(seenUrl).toBe(`${DASHSCOPE_SINGAPORE_BASE_URL}/embeddings`)
  expect(seenAuth).toBe("Bearer dashscope-test-key")
  expect(seenBody.model).toBe(DASHSCOPE_EMBED_MODEL)
  expect(seenBody.dimensions).toBe(EMBED_DIM)
})

// The label is the identity of the vector space: `embeddings.model` and the `model_id` on vector index points store it,
// the read path filters by it and re-embedding uses it to detect stale vectors. Labelling a cloud provider "local"
// would make provenance wrong.
test("the dashscope model label carries the real provider name, not `local:`", () => {
  expect(createDashscopeEmbedder("dashscope-test-key").model).toBe(`dashscope:${DASHSCOPE_EMBED_MODEL}`)
})

// Negative control: the existing local label must not change, or every local deployment's vectors would be judged stale
// and re-embedded at startup.
test("the local (OpenAI-compatible) label stays `local:`", () => {
  expect(createOpenAIEmbedder("http://127.0.0.1:1234/v1", "bge-m3").model).toBe("local:bge-m3")
})

test("dashscope batches by its limit of 10 per request, not 64", async () => {
  const batchSizes: number[] = []
  const fetchMock = vi.fn((_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] }
    batchSizes.push(body.input.length)
    return Promise.resolve(
      Response.json({ data: body.input.map((_text, index) => ({ index, embedding: vectorsFor(1)[0] })) }),
    )
  })
  vi.stubGlobal("fetch", fetchMock)

  const vectors = await createDashscopeEmbedder("dashscope-test-key").embed(texts(25), "document")

  expect(vectors).toHaveLength(25)
  expect(batchSizes).toEqual([10, 10, 5])
})

// The hostname decides the region. The mainland and Singapore hosts differ by five characters, and a wrong host would
// send users' data to the wrong jurisdiction.
test("a dashscope endpoint on the mainland China host is rejected at startup", () => {
  expect(() =>
    createDashscopeEmbedder("dashscope-test-key", DASHSCOPE_EMBED_MODEL, "https://dashscope.aliyuncs.com/compatible-mode/v1"),
  ).toThrow("mainland China")
})

test.each([
  ["dashscope", () => createDashscopeEmbedder("key"), { data: [{ index: 0, embedding: vectorsFor(1)[0] }] }],
  ["local", () => createOpenAIEmbedder("http://127.0.0.1:1234/v1"), { data: [{ index: 0, embedding: vectorsFor(1)[0] }] }],
])("%s embedding requests have a timeout, so a hung upstream cannot keep a job in processing forever", async (_name, build, body) => {
  const signals: (AbortSignal | null | undefined)[] = []
  const fetchMock = vi.fn((_url: unknown, init?: RequestInit) => {
    signals.push(init?.signal)
    return Promise.resolve(Response.json(body))
  })
  vi.stubGlobal("fetch", fetchMock)

  await build().embed(["only chunk"], "document")

  expect(signals[0]).toBeInstanceOf(AbortSignal)
})

// Rate limits are classified by status code, not by matching error text, which breaks silently when the wording,
// language or provider changes. The job layer's minute-level backoff depends on this type.
function stubEmbedErrorResponse(status: number, headers: Record<string, string> = {}): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
          status,
          headers: { "content-type": "application/json", ...headers },
        }),
      ),
    ),
  )
}

class EmbeddingFixtureError extends Error {
  override readonly name = "EmbeddingFixtureError"
}

async function embedRejection(): Promise<unknown> {
  return createDashscopeEmbedder("key")
    .embed(["only chunk"], "document")
    .then(
      () => undefined,
      (error: unknown) => error,
    )
}

async function rateLimitRejection(): Promise<ProviderRateLimitError> {
  const error = await embedRejection()
  if (error instanceof ProviderRateLimitError) return error
  throw new EmbeddingFixtureError(`expected a rate limit error, got ${String(error)}`)
}

test("a dashscope 429 throws a typed rate-limit error and uses the upstream Retry-After seconds when present", async () => {
  stubEmbedErrorResponse(429, { "retry-after": "30" })

  expect((await rateLimitRejection()).retryAfterSeconds).toBe(30)
})

test("a dashscope 429 without headers does not guess the delay and leaves it to the job layer's default", async () => {
  // Upstreams usually send no recovery-time header.
  stubEmbedErrorResponse(429)

  expect((await rateLimitRejection()).retryAfterSeconds).toBeUndefined()
})

test("Retry-After on a dashscope 429 also accepts the HTTP-date form", async () => {
  // RFC 9110 allows both seconds and an HTTP-date.
  stubEmbedErrorResponse(429, { "retry-after": new Date(Date.now() + 90_000).toUTCString() })

  const seconds = (await rateLimitRejection()).retryAfterSeconds ?? 0
  expect(seconds).toBeGreaterThan(85)
  expect(seconds).toBeLessThanOrEqual(90)
})

test("a dashscope failure other than a rate limit stays an ordinary error without minute-level backoff", async () => {
  stubEmbedErrorResponse(500)

  const error = await embedRejection()

  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(ProviderRateLimitError)
})

test("a dashscope 429 with a non-JSON body is still recognized as a rate limit", async () => {
  // Gateways often return HTML; a bare `response.json()` would throw a SyntaxError and lose the status code and its
  // classification.
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response("<html>429 Too Many Requests</html>", {
          status: 429,
          headers: { "content-type": "text/html" },
        }),
      ),
    ),
  )

  expect(await embedRejection()).toBeInstanceOf(ProviderRateLimitError)
})

test("an unreadable body on a successful response reports the real failure, not `(200): unknown`", async () => {
  // JSON parse failures are swallowed only on error responses. A 200 with an unreadable body means the read was
  // interrupted (timeout, dropped connection); swallowing it would hide the hang that `EMBED_TIMEOUT_MS` exists to
  // diagnose.
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: () => Promise.reject(new Error("terminated")),
      }),
    ),
  )

  const error = await embedRejection()

  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("terminated")
  expect((error as Error).message).not.toContain("unknown")
})

test.each([
  ["dashscope", () => createDashscopeEmbedder("key")],
  ["local", () => createOpenAIEmbedder("http://127.0.0.1:1234/v1")],
] as const)("%s external cancellation aborts the provider request and keeps the original reason", async (_name, build) => {
  const controller = new AbortController()
  const reason = new Error("cancel embedding")
  let signal: AbortSignal | undefined
  const fetchMock = vi.fn((_url: unknown, init?: RequestInit) => {
    const requestSignal = init?.signal ?? undefined
    signal = requestSignal
    return new Promise<Response>((_resolve, reject) => {
      requestSignal?.addEventListener("abort", () => reject(requestSignal.reason), { once: true })
    })
  })
  vi.stubGlobal("fetch", fetchMock)

  const embedding = build().embed(["only chunk"], "document", controller.signal)
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
  controller.abort(reason)

  await expect(embedding).rejects.toBe(reason)
  expect(signal?.aborted).toBe(true)
})

test("hash embedder checks cancellation before doing work", async () => {
  const controller = new AbortController()
  const reason = new Error("cancel hash")
  controller.abort(reason)

  await expect(createHashEmbedder().embed(["cancelled"], "document", controller.signal)).rejects.toBe(reason)
})

// Cohere is retired for compliance, not merely deselected. There must be no branch that enables it when a key is
// present, and `MIRABASE_EMBEDDING=cohere` must not be treated as a typo: the operator gets a message that names the
// replacement.
describe("createEmbedderFromEnv: Cohere is retired", () => {
  test("an explicit MIRABASE_EMBEDDING=cohere is rejected at startup and points to the replacement", () => {
    const build = (): Embedder => createEmbedderFromEnv({ MIRABASE_EMBEDDING: "cohere", COHERE_API_KEY: "sk-anything" })
    expect(build).toThrow(/has been removed/)
    expect(build).toThrow(/dashscope/)
  })

  // Negative control: with only a leftover key present, auto must never choose Cohere because a key exists.
  test("auto with only COHERE_API_KEY falls to the unconfigured sentinel and does not enable Cohere", () => {
    const embedder = createEmbedderFromEnv({ COHERE_API_KEY: "sk-leftover" })
    expect(embedder.model).toBe(UNCONFIGURED_EMBEDDER_MODEL)
  })

  test("auto uses dashscope when DASHSCOPE_API_KEY is set", () => {
    expect(createEmbedderFromEnv({ DASHSCOPE_API_KEY: "dashscope-test-key" }).model).toBe(`dashscope:${DASHSCOPE_EMBED_MODEL}`)
  })

  test("MIRABASE_EMBEDDING=dashscope without a key is rejected at startup", () => {
    expect(() => createEmbedderFromEnv({ MIRABASE_EMBEDDING: "dashscope" })).toThrow(
      "MIRABASE_EMBEDDING=dashscope but DASHSCOPE_API_KEY is missing",
    )
  })

  test("DASHSCOPE_COMPAT_BASE_URL on the mainland China host is rejected at startup", () => {
    expect(() =>
      createEmbedderFromEnv({
        MIRABASE_EMBEDDING: "dashscope",
        DASHSCOPE_API_KEY: "dashscope-test-key",
        DASHSCOPE_COMPAT_BASE_URL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      }),
    ).toThrow("mainland China")
  })
})


test("the retired Ollama mode is no longer accepted and an old configuration cannot enable embedding", () => {
  const retired = { MIRABASE_OLLAMA_URL: "http://127.0.0.1:11434", MIRABASE_OLLAMA_EMBED_MODEL: "bge-m3" }
  expect(() => createEmbedderFromEnv({ ...retired, MIRABASE_EMBEDDING: "ollama" }))
    .toThrow("MIRABASE_EMBEDDING=ollama is not a known embedding provider; built in: auto, dashscope, local, openai, tei, hash")
  expect(createEmbedderFromEnv(retired).model).toBe(UNCONFIGURED_EMBEDDER_MODEL)
})
