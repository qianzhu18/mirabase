import { createHash } from "node:crypto"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest"

import { createEmbedderFromEnv, createHashEmbedder, embedderDimensions } from "../embedding.js"
import { createAnswerProviderFromEnv, createEventClassifierFromEnv, createFactExtractorFromEnv } from "../llm.js"
import { endpointsFromEnv } from "../llm-protocol.js"
import { createNoopReranker, createRerankerFromEnv } from "../rerank.js"
import { createWebSearchProviderFromEnv } from "../../recall/websearch.js"
import {
  checkAnswerProvider,
  checkEmbeddingProvider,
  checkJsonChatProvider,
  checkRerankProvider,
  checkWebSearchProvider,
  type ConformanceReport,
} from "./conformance.js"
import { assertPluginsAllowed, loadProviderPlugins, registerProviderPlugin, type MirabaseProviderPlugin } from "./plugins.js"
import { HOSTED_SERVICE_ENV } from "../../hosted-seam/service-env.js"
import { providerRegistries } from "./ports.js"

// Conformance tests run against every built-in implementation. The upstream is a local stub service (a node:http
// server) that answers in each provider's wire protocol; no real request is sent. Its semantics are crude: embeddings
// hash words and rerank scores by words shared with the query, so "the relevant one ranks first" still holds.

type Recorded = { readonly path: string; readonly body: Record<string, unknown>; readonly authorization: string | undefined }
const requests: Recorded[] = []
let server: Server
let base = ""

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9一-鿿]+/u).filter((word) => word !== "")
}

function vectorOf(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0)
  for (const word of words(text)) {
    const digest = createHash("sha1").update(word).digest()
    const index = digest.readUInt32BE(0) % dimensions
    vector[index] = (vector[index] ?? 0) + 1
  }
  if (!vector.some((value) => value !== 0)) vector[0] = 1
  const norm = Math.hypot(...vector)
  return vector.map((value) => value / norm)
}

function overlap(query: string, text: string): number {
  const asked = new Set(words(query))
  const shared = words(text).filter((word) => asked.has(word)).length
  return shared / (shared + 1)
}

function sse(response: ServerResponse, text: string): void {
  response.writeHead(200, { "content-type": "text/event-stream" })
  response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`)
  response.end("data: [DONE]\n\n")
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>
  const path = request.url ?? ""
  requests.push({ path, body, authorization: request.headers.authorization })
  const json = (value: unknown): void => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(value))
  }
  if (path === "/v1/embeddings") {
    const dimensions = typeof body["dimensions"] === "number" ? body["dimensions"] : 16
    json({ data: (body["input"] as string[]).map((text, index) => ({ index, embedding: vectorOf(text, dimensions) })) })
  } else if (path === "/embed") {
    json((body["inputs"] as string[]).map((text) => vectorOf(text, 16)))
  } else if (path === "/v1/rerank" || path === "/jina/rerank") {
    const query = body["query"] as string
    const ranked = (body["documents"] as string[]).map((text, index) => ({ index, relevance_score: overlap(query, text) }))
      .sort((left, right) => right.relevance_score - left.relevance_score).slice(0, body["top_n"] as number)
    json({ results: ranked, usage: { total_tokens: 12 } })
  } else if (path === "/rerank") {
    const query = body["query"] as string
    json((body["texts"] as string[]).map((text, index) => ({ index, score: overlap(query, text) })))
  } else if (path === "/api/v1/services/rerank/text-rerank/text-rerank") {
    const input = body["input"] as { query: string; documents: string[] }
    const top = (body["parameters"] as { top_n: number }).top_n
    json({ output: { results: input.documents.map((text, index) => ({ index, relevance_score: overlap(input.query, text) }))
      .sort((left, right) => right.relevance_score - left.relevance_score).slice(0, top) } })
  } else if (path.endsWith("/chat/completions")) {
    const model = body["model"] as string
    sse(response, model.startsWith("answer") ? "The launch is on Friday 21 November [c1]." : "{\"ok\": true}")
  } else {
    response.writeHead(404).end()
  }
}

beforeAll(async () => {
  server = createServer((request, response) => { void handle(request, response) })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
})
afterAll(async () => { await new Promise((resolve) => server.close(resolve)) })
afterEach(() => {
  requests.length = 0
  for (const registry of Object.values(providerRegistries)) registry.clear()
})

function expectConformant(report: ConformanceReport): void {
  expect(report.checks.filter((check) => !check.ok), JSON.stringify(report.checks, null, 2)).toEqual([])
  expect(report.ok).toBe(true)
}

describe("built-in embedding implementations", () => {
  test("hash (offline): passes with 1024 dimensions and with the configured dimension", async () => {
    expectConformant(await checkEmbeddingProvider(createHashEmbedder()))
    expectConformant(await checkEmbeddingProvider(createEmbedderFromEnv({ MIRABASE_EMBEDDING: "hash", MIRABASE_EMBED_DIM: "64" })))
  })

  test("OpenAI-compatible (local / openai): the request body carries dimensions, set by MIRABASE_EMBED_DIM", async () => {
    const embedder = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "openai", MIRABASE_EMBED_URL: `${base}/v1`, MIRABASE_EMBED_MODEL: "bge", MIRABASE_EMBED_DIM: "32" })
    // Not 1024, so the dimension is part of the vector space's label.
    expect(embedder.model).toBe("openai:bge@32")
    expect(embedderDimensions(embedder)).toBe(32)
    expectConformant(await checkEmbeddingProvider(embedder))
    expect(requests.find((request) => request.path === "/v1/embeddings")?.body).toMatchObject({ model: "bge", dimensions: 32 })
  })

  test("with no optional variables set the local request body carries dimensions: 1024", async () => {
    const embedder = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "local", MIRABASE_EMBED_URL: `${base}/v1` })
    expect(embedder.model).toBe("local:local-embed")
    expect(embedder.dimensions).toBeUndefined()
    await embedder.embed(["a b"], "document")
    expect(requests[0]?.body).toEqual({ model: "local-embed", input: ["a b"], dimensions: 1024 })
  })

  test("MIRABASE_EMBED_SEND_DIMENSIONS=off: no dimensions in the body, and the dimension is still checked per vector", async () => {
    const embedder = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "local", MIRABASE_EMBED_URL: `${base}/v1`, MIRABASE_EMBED_DIM: "16", MIRABASE_EMBED_SEND_DIMENSIONS: "off" })
    expectConformant(await checkEmbeddingProvider(embedder))
    expect(requests.every((request) => !("dimensions" in request.body))).toBe(true)
    const wrong = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "local", MIRABASE_EMBED_URL: `${base}/v1`, MIRABASE_EMBED_DIM: "24", MIRABASE_EMBED_SEND_DIMENSIONS: "off" })
    await expect(wrong.embed(["a"], "document")).rejects.toThrow(/returns 16 dimensions.*24/u)
  })

  test("TEI native interface", async () => {
    const embedder = createEmbedderFromEnv({ MIRABASE_EMBEDDING: "tei", MIRABASE_EMBED_URL: base, MIRABASE_EMBED_DIM: "16" })
    expect(embedder.model).toBe("tei:tei@16")
    expectConformant(await checkEmbeddingProvider(embedder))
    expect(requests[0]?.body).toEqual({ inputs: expect.any(Array), normalize: true, truncate: true })
  })

  test("a wrong dimension fails at startup", () => {
    for (const value of ["0", "7", "4097", "1.5", "abc"]) {
      expect(() => createEmbedderFromEnv({ MIRABASE_EMBEDDING: "hash", MIRABASE_EMBED_DIM: value })).toThrow(/MIRABASE_EMBED_DIM/u)
    }
  })
})

describe("built-in rerank implementations", () => {
  test("Jina (configurable URL), DashScope, OpenAI-compatible and TEI pass; the no-op reranker passes as unscored", async () => {
    const jina = createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "test", MIRABASE_RERANK_URL: `${base}/jina/rerank` })
    expectConformant(await checkRerankProvider(jina, { expectRelevantFirst: true }))
    expect(requests.every((request) => request.path === "/jina/rerank" && request.authorization === "Bearer test")).toBe(true)
    const dashscope = createRerankerFromEnv({ MIRABASE_RERANK: "dashscope", DASHSCOPE_API_KEY: "test", DASHSCOPE_NATIVE_BASE_URL: `${base}/api/v1` })
    expectConformant(await checkRerankProvider(dashscope, { expectRelevantFirst: true }))
    const openai = createRerankerFromEnv({ MIRABASE_RERANK: "openai", MIRABASE_RERANK_URL: `${base}/v1/rerank`, MIRABASE_RERANK_MODEL: "bge-reranker" })
    expect(openai.model).toBe("openai:bge-reranker")
    expectConformant(await checkRerankProvider(openai, { expectRelevantFirst: true }))
    const tei = createRerankerFromEnv({ MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: `${base}/rerank` })
    expectConformant(await checkRerankProvider(tei, { expectRelevantFirst: true }))
    expectConformant(await checkRerankProvider(createNoopReranker(), { scored: false }))
  })

  test("Jina uses the default URL when MIRABASE_RERANK_URL is unset", async () => {
    const seen: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = ((url: string | URL) => {
      seen.push(String(url))
      return Promise.resolve(new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.5 }] })))
    }) as typeof fetch
    try {
      await createRerankerFromEnv({ MIRABASE_RERANK: "jina", JINA_API_KEY: "k" }).rerank("q", [{ index: 0, text: "a" }, { index: 1, text: "b" }], 1)
    } finally {
      globalThis.fetch = original
    }
    expect(seen).toEqual(["https://api.jina.ai/v1/rerank"])
  })

  test("self-hosted protocols need a URL; a malformed URL or one with credentials fails at startup; the fallback reranker can also be self-hosted", () => {
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "tei" })).toThrow("MIRABASE_RERANK=tei but MIRABASE_RERANK_URL is missing")
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "openai", MIRABASE_RERANK_URL: "ftp://x" })).toThrow(/http or https/u)
    expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "openai", MIRABASE_RERANK_URL: "https://u:p@x/rerank" })).toThrow(/credentials/u)
    const failover = createRerankerFromEnv({
      MIRABASE_RERANK: "jina", JINA_API_KEY: "k", MIRABASE_RERANK_FALLBACK: "tei", MIRABASE_RERANK_FALLBACK_URL: `${base}/rerank`,
    })
    expect(failover.model).toBe("jina:jina-reranker-v3.5+tei:tei")
  })
})

describe("generation models configured per purpose", () => {
  const shared = { LLM_BASE_URL: `${base}/shared`, LLM_MODEL: "shared-model" }

  test("with no per-purpose variables all three purposes use LLM_*", () => {
    for (const role of ["answer", "distill", "classify"] as const) {
      expect(endpointsFromEnv({ ...shared, LLM_BASE_URL: "http://x" }, role).map((endpoint) => endpoint.model)).toEqual(["shared-model"])
    }
  })

  test("an endpoint configured for answers is used for answers while distillation and classification keep LLM_*; conformance passes", async () => {
    const env = { LLM_BASE_URL: `${base}/shared`, LLM_MODEL: "json-shared", LLM_ANSWER_BASE_URL: `${base}/answer`, LLM_ANSWER_MODEL: "answer-fast" }
    expect(endpointsFromEnv(env, "answer").map((endpoint) => endpoint.model)).toEqual(["answer-fast"])
    expect(endpointsFromEnv(env, "distill").map((endpoint) => endpoint.model)).toEqual(["json-shared"])
    expectConformant(await checkAnswerProvider(createAnswerProviderFromEnv(env)))
    expectConformant(await checkJsonChatProvider(createFactExtractorFromEnv(env)))
    expectConformant(await checkJsonChatProvider(createEventClassifierFromEnv(env)))
    expect(requests.filter((request) => request.path === "/answer/chat/completions")).toHaveLength(1)
    expect(requests.filter((request) => request.path === "/shared/chat/completions").length).toBeGreaterThanOrEqual(2)
  })

  test("configuring only a fallback endpoint for a purpose is an error", () => {
    expect(() => endpointsFromEnv({ ...shared, LLM_DISTILL_FALLBACK_BASE_URL: "http://y", LLM_DISTILL_FALLBACK_MODEL: "m" }, "distill"))
      .toThrow(/LLM_DISTILL_FALLBACK_/u)
  })

  test("answers and classification without a model pass the checks as not_configured", async () => {
    expectConformant(await checkAnswerProvider(createAnswerProviderFromEnv({})))
    expectConformant(await checkJsonChatProvider(createEventClassifierFromEnv({})))
    expectConformant(await checkJsonChatProvider(createEventClassifierFromEnv({ ...shared, MIRABASE_LLM_CLASSIFY: "none" })))
  })
})

describe("plugins", () => {
  test("a plugin loaded from a file is selectable by name and passes conformance; an unknown name lists the available ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mirabase-plugin-"))
    try {
      const file = join(dir, "acme.mjs")
      await writeFile(file, `export default {
        name: "acme",
        register(api) {
          api.rerank.register("acme", ({ env }) => ({
            model: "acme:" + (env.ACME_MODEL ?? "v1"),
            async rerank(query, candidates, topN, signal) {
              signal?.throwIfAborted()
              return candidates.map((c) => ({ index: c.index, score: c.text.toLowerCase().includes("paris") ? 0.9 : 0.1 }))
                .sort((a, b) => b.score - a.score).slice(0, topN)
            },
          }))
          api.webSearch.register("acme-search", () => ({ async search() { return [{ title: "t", url: "https://example.test/", content: "c" }] } }))
        },
      }`)
      expect(await loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: file })).toEqual(["acme"])
      const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "acme", ACME_MODEL: "v2" })
      expect(reranker.model).toBe("acme:v2")
      expectConformant(await checkRerankProvider(reranker, { expectRelevantFirst: true }))
      expectConformant(await checkWebSearchProvider(createWebSearchProviderFromEnv({ MIRABASE_WEB_SEARCH: "acme-search" })))
      expect(() => createEmbedderFromEnv({ MIRABASE_EMBEDDING: "acme" })).toThrow(/not a known embedding provider.*no plugin providers/u)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("built-in names cannot be taken, a duplicate registration fails, the path must be absolute, the file must exist and the export must be valid", async () => {
    const plugin = (id: string): MirabaseProviderPlugin => ({ name: "p", register: (api) => api.rerank.register(id, () => createNoopReranker()) })
    expect(() => registerProviderPlugin(plugin("jina"))).toThrow(/built in/u)
    registerProviderPlugin(plugin("mine"))
    expect(() => registerProviderPlugin(plugin("mine"))).toThrow(/already registered by p/u)
    expect(() => registerProviderPlugin(plugin("Bad Name"))).toThrow(/invalid/u)
    await expect(loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: "relative.mjs" })).rejects.toThrow(/absolute/u)
    await expect(loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: "/nonexistent/plugin.mjs" })).rejects.toThrow(/not a file/u)
    const dir = await mkdtemp(join(tmpdir(), "mirabase-plugin-"))
    try {
      const file = join(dir, "empty.mjs")
      await writeFile(file, "export const nothing = 1\n")
      await expect(loadProviderPlugins({ MIRABASE_PROVIDER_PLUGINS: file })).rejects.toThrow(/must export a plugin object/u)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("the hosted service never loads a plugin: any hosted variable next to MIRABASE_PROVIDER_PLUGINS stops the start before the file is read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mirabase-plugin-"))
    try {
      const file = join(dir, "side-effect.mjs")
      const marker = join(dir, "ran")
      await writeFile(file, `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "x")\nexport default { name: "hosted-probe", register() {} }\n`)
      for (const name of HOSTED_SERVICE_ENV) {
        const env = { MIRABASE_PROVIDER_PLUGINS: file, [name]: name === "MIRABASE_CONSOLE_ORIGIN" ? "https://console.example.test" : "on" }
        expect(() => assertPluginsAllowed(env)).toThrow(new RegExp(`cannot be combined with ${name}`, "u"))
        await expect(loadProviderPlugins(env)).rejects.toThrow(/hosted multi-tenant service does not load them/u)
      }
      // The module was never evaluated: the refusal comes before `import()`.
      await expect(stat(marker)).rejects.toThrow(/ENOENT/u)
      // `off` and an empty value are "not hosted"; no plugin variable means there is nothing to refuse.
      expect(() => assertPluginsAllowed({ MIRABASE_PROVIDER_PLUGINS: file, MIRABASE_DEVELOPER_BILLING: "off", MIRABASE_MCP_OAUTH: " " })).not.toThrow()
      expect(() => assertPluginsAllowed({ MIRABASE_CONSOLE_ORIGIN: "https://console.example.test" })).not.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("nothing is loaded when MIRABASE_PROVIDER_PLUGINS is unset", async () => {
    expect(await loadProviderPlugins({})).toEqual([])
    expect(providerRegistries.rerank.ids()).toEqual([])
  })
})
