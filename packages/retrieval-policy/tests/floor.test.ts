import { describe, expect, test } from "vitest"
import { DEFAULT_RERANK_MIN_SCORE, resolveRerankMinScore } from "../src/domain/funnel.js"

describe("resolveRerankMinScore", () => {
  test("off and none disable the floor; other values behave as before", () => {
    expect(DEFAULT_RERANK_MIN_SCORE).toBe(0.1)
    // Callers that set no variable must read 0.1.
    expect(resolveRerankMinScore({})).toBe(0.1)
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "" })).toBe(0.1)
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "0.05" })).toBe(0.05)
    // 0 is a valid threshold and must not be swallowed into 0.1 by something like `parsed || DEFAULT`.
    expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: "0" })).toBe(0)
    // An invalid value falls back to the default, never to no floor.
    for (const raw of ["abc", "-1", "2", "NaN"]) {
      expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: raw }), raw).toBe(0.1)
    }
    for (const raw of ["off", "OFF", " off ", "none", "None"]) {
      expect(resolveRerankMinScore({ MIRABASE_RERANK_MIN_SCORE: raw }), raw).toBeUndefined()
    }
  })
})
