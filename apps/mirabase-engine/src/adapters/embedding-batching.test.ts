import { afterEach, expect, test, vi } from "vitest"

import { EMBED_DIM } from "../db/db.js"
import { createOpenAIEmbedder } from "./embedding.js"

// Two hard properties of batched embedding: (1) vectors return strictly in input order, since a misalignment raises no
// error and silently pairs each chunk with another's vector; (2) concurrency stays low, since sending all batches at
// once hits provider rate limits, and a 429 costs far more than the wall-clock time saved.

const TEXT_COUNT = 200
// Batch limit of `createOpenAIEmbedder`.
const OPENAI_BATCH_LIMIT = 64
// 200 texts = 4 batches, enough to observe both concurrency and order.
const EXPECTED_BATCHES = 4
const MAX_EXPECTED_CONCURRENCY = 3
// The failure case needs far more batches than the concurrency, to tell "stopped sending" from "there were only that
// many batches".
const FAILURE_TEXT_COUNT = OPENAI_BATCH_LIMIT * 10

type EmbedRequest = {
  readonly dimensions: number
  readonly input: readonly string[]
}

// Encodes the text's index as the position of a unit basis vector: after `normalize()` only that component is non-zero,
// so the source text of a vector can be recovered exactly.
function basisVector(index: number): number[] {
  const vector = new Array<number>(EMBED_DIM).fill(0)
  vector[index] = 1
  return vector
}

function indexOfBasis(vector: readonly number[]): number {
  return vector.findIndex((value) => value > 0.5)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("batched embedding has bounded concurrency and preserves order", async () => {
  // Given: a fake provider that records peak concurrency; every batch waits across the event loop.
  let inFlight = 0
  let peakInFlight = 0
  let batches = 0
  const embedder = createOpenAIEmbedder("http://embed.invalid/v1", "test-embed")
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    inFlight += 1
    batches += 1
    peakInFlight = Math.max(peakInFlight, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 5))
    inFlight -= 1
    const request = JSON.parse(init.body) as EmbedRequest
    expect(request.dimensions).toBe(EMBED_DIM)
    return {
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          data: request.input.map((text, offset) => ({
            index: offset,
            embedding: basisVector(Number(text)),
          })),
        }),
    }
  })

  // When: 200 texts are embedded at once, each containing its own index.
  const texts = Array.from({ length: TEXT_COUNT }, (_, index) => String(index))
  const vectors = await embedder.embed(texts, "document")

  // Then: batches were made, ran concurrently within the limit, and text i got vector i.
  expect(batches).toBe(EXPECTED_BATCHES)
  expect(peakInFlight).toBeGreaterThan(1)
  expect(peakInFlight).toBeLessThanOrEqual(MAX_EXPECTED_CONCURRENCY)
  expect(vectors).toHaveLength(TEXT_COUNT)
  expect(vectors.map((vector) => indexOfBasis(vector))).toEqual(
    Array.from({ length: TEXT_COUNT }, (_, index) => index),
  )
})

test("one failed batch fails the whole call and no new requests are sent upstream", async () => {
  // Given: the first request fails immediately and the rest are slow, so the error appears while most batches are
  // unsent.
  let dispatched = 0
  const embedder = createOpenAIEmbedder("http://embed.invalid/v1", "test-embed")
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const attempt = dispatched
    dispatched += 1
    if (attempt === 0) {
      return { ok: false, status: 500, json: () => Promise.resolve({ error: { message: "boom" } }) }
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    const request = JSON.parse(init.body) as EmbedRequest
    return {
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({
          data: request.input.map((text, offset) => ({ index: offset, embedding: basisVector(Number(text)) })),
        }),
    }
  })

  // When/Then: the error is thrown unchanged (no partial vectors), and no new requests are sent after the failure; only
  // those already in flight.
  const texts = Array.from({ length: FAILURE_TEXT_COUNT }, (_, index) => String(index))
  await expect(embedder.embed(texts, "document")).rejects.toThrow("local embed failed (500)")
  expect(FAILURE_TEXT_COUNT / OPENAI_BATCH_LIMIT).toBeGreaterThan(MAX_EXPECTED_CONCURRENCY)
  expect(dispatched).toBeLessThanOrEqual(MAX_EXPECTED_CONCURRENCY)
})
