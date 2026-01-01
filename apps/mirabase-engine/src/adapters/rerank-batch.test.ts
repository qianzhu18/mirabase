import { createServer, type Server } from "node:http"

import { afterAll, beforeAll, beforeEach, expect, test } from "vitest"

import { createRerankerFromEnv } from "./rerank.js"

// TEI's `/rerank` accepts 32 items per request by default (`--max-client-batch-size`; more returns 413), while the
// `deep` tier's pool is 48 and a profile allows up to 100, so the HTTP reranker must send batches.

let server: Server
let base = ""
const requests: { readonly texts: number }[] = []

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8") })
    request.on("end", () => {
      const parsed = JSON.parse(body) as { readonly texts?: readonly string[]; readonly documents?: readonly string[] }
      const texts = parsed.texts ?? parsed.documents ?? []
      requests.push({ texts: texts.length })
      response.setHeader("content-type", "application/json")
      if (texts.length > 32) {
        response.statusCode = 413
        response.end(JSON.stringify({ error: "batch size 48 > maximum allowed batch size 32", error_type: "Validation" }))
        return
      }
      // Score by the number in the text, so the merged order is known: "doc 7" scores 0.07.
      const scored = texts.map((text, index) => ({ index, score: Number(text.slice(4)) / 100 }))
      response.end(JSON.stringify(parsed.texts === undefined
        ? { results: scored.map((row) => ({ index: row.index, relevance_score: row.score })) }
        : scored.toSorted((left, right) => right.score - left.score)))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  requests.length = 0
})

const candidates = (count: number) => Array.from({ length: count }, (_, index) => ({ index, text: `doc ${String(index)}` }))

test("TEI: a pool of 48 goes out in requests of at most 32 and comes back as one ranking", async () => {
  const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: `${base}/rerank` })
  const ranked = await reranker.rerank("q", candidates(48), 5)
  expect(ranked.map((row) => row.index)).toEqual([47, 46, 45, 44, 43])
  expect(requests.map((request) => request.texts)).toEqual([32, 16])
})

test("the batch is configurable, also for the fallback reranker; a wrong value fails startup", async () => {
  const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: `${base}/rerank`, MIRABASE_RERANK_BATCH_LIMIT: "10" })
  expect((await reranker.rerank("q", candidates(25), 25)).map((row) => row.index)).toEqual(candidates(25).map((row) => row.index).toReversed())
  expect(requests.map((request) => request.texts)).toEqual([10, 10, 5])
  expect(() => createRerankerFromEnv({ MIRABASE_RERANK: "tei", MIRABASE_RERANK_URL: `${base}/rerank`, MIRABASE_RERANK_BATCH_LIMIT: "0" })).toThrow(/MIRABASE_RERANK_BATCH_LIMIT/u)
  expect(() => createRerankerFromEnv({
    MIRABASE_RERANK: "openai", MIRABASE_RERANK_URL: `${base}/v1/rerank`,
    MIRABASE_RERANK_FALLBACK: "tei", MIRABASE_RERANK_FALLBACK_URL: `${base}/rerank`, MIRABASE_RERANK_FALLBACK_BATCH_LIMIT: "x",
  })).toThrow(/MIRABASE_RERANK_FALLBACK_BATCH_LIMIT/u)
})

test("the OpenAI-compatible protocol still sends the whole pool in one request unless a limit is set", async () => {
  const reranker = createRerankerFromEnv({ MIRABASE_RERANK: "openai", MIRABASE_RERANK_URL: `${base}/v1/rerank` })
  await reranker.rerank("q", candidates(20), 3)
  expect(requests.map((request) => request.texts)).toEqual([20])
})
