import { describe, expect, test } from "vitest"
import { resolveRerankReturn } from "../src/domain/funnel.js"

describe("resolveRerankReturn", () => {
  test("without the setting the whole pool is returned so diversify can pick from the full reranked list", () => {
    // Every pool size: the default does not depend on top_k and equals the pool size, so top_n never exceeds the
    // documents sent.
    for (let poolSize = 0; poolSize <= 24; poolSize += 1) {
      expect(resolveRerankReturn({}, poolSize), `poolSize=${poolSize}`).toBe(poolSize)
      expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "" }, poolSize)).toBe(poolSize)
      expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "   " }, poolSize)).toBe(poolSize)
    }
  })

  test("an invalid value falls back to the default (whole pool)", () => {
    for (const raw of ["abc", "0", "-3", "2.5", "NaN", "Infinity", "8x", "1e2", " "]) {
      expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: raw }, 24), raw).toBe(24)
    }
  })

  test("the pool / all keywords equal the default, ignoring case and whitespace", () => {
    for (const raw of ["pool", "POOL", " pool ", "all", "All"]) {
      expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: raw }, 24), raw).toBe(24)
    }
    expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "pool" }, 3)).toBe(3)
  })

  test("an explicit integer applies, is clamped to the pool size and may narrow the return", () => {
    expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "16" }, 24)).toBe(16)
    expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "40" }, 24)).toBe(24)
    expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "8" }, 24)).toBe(8)
    expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "3" }, 24)).toBe(3)
    expect(resolveRerankReturn({ MIRABASE_RERANK_RETURN: "16" }, 5)).toBe(5)
  })
})
