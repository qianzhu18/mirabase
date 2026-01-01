import { describe, expect, test } from "vitest"
import { resolveRecallPolicy } from "../src/index.js"

test("knowledge defaults remain explicit and serializable", () => {
  expect(resolveRecallPolicy({}, {})).toEqual({
    version: "mirabase.retrieval-policy/1", profile: "knowledge",
    candidateBreadth: "configured", relevanceDecision: "reranker", evidenceUnit: "chunk",
    semanticProjection: "none", maxChunksPerEntry: 2,
    candidatesPerBranch: 24, factCandidatesPerBranch: 24, relationCandidatesPerBranch: 24,
    rerankPool: 24, topK: 8, rerankTopN: 24,
    rerankMinScore: 0.1, answerContexts: 6,
  })
})

describe.each([
  ["memory", "memory-facts"], ["experience", "learned-experience"],
] as const)("%s", (profile, projection) => {
  test("uses the pool, ignoring the knowledge-only floor and return overrides", () => {
    const policy = resolveRecallPolicy({ profile, topK: 5 }, {
      MIRABASE_RERANK_POOL: "32", MIRABASE_RERANK_RETURN: "1", MIRABASE_RERANK_MIN_SCORE: "0.9",
    })
    expect(policy).toMatchObject({
      profile, semanticProjection: projection, topK: 5, rerankTopN: 32,
      evidenceUnit: "entry", maxChunksPerEntry: 1, rerankMinScore: null,
    })
  })
})

test("explicit protocol default wins over deployment topK; omitted input uses deployment", () => {
  const env = { MIRABASE_TOP_K: "31" }
  expect(resolveRecallPolicy({ topK: 8 }, env).topK).toBe(8)
  expect(resolveRecallPolicy({}, env).topK).toBe(31)
})

test("source profiles are opt-in and don't change memory projection families", () => {
  expect(resolveRecallPolicy({ sourceProfiles: true }, {}).semanticProjection).toBe("knowledge-facts")
  expect(resolveRecallPolicy({ profile: "memory", sourceProfiles: true }, {}).semanticProjection).toBe("memory-facts")
})

test("an effective policy is a snapshot, excludes credentials, and preserves an explicit zero floor", () => {
  const env = { MIRABASE_RERANK_POOL: "30", MIRABASE_RERANK_RETURN: "pool", MIRABASE_RERANK_MIN_SCORE: "0", SECRET: "credential" }
  const policy = resolveRecallPolicy({}, env)
  env.MIRABASE_RERANK_POOL = "40"
  expect(policy.rerankPool).toBe(30)
  expect(policy.rerankTopN).toBe(30)
  expect(policy.rerankMinScore).toBe(0)
  expect(Object.isFrozen(policy)).toBe(true)
  expect(JSON.stringify(policy)).not.toContain("credential")
  expect(JSON.parse(JSON.stringify(policy))).toEqual(policy)
})

test.each([0, -1, 51, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid explicit topK %s", (topK) => {
  expect(() => resolveRecallPolicy({ topK }, {})).toThrow(RangeError)
})
