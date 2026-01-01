import { describe, expect, test } from "vitest"

import {
  DEFAULT_ANSWER_CONTEXTS,
  DEFAULT_CANDIDATES_PER_BRANCH,
  DEFAULT_RERANK_POOL,
  DEFAULT_TOP_K,
  resolveAnswerContexts,
  resolveCandidatesPerBranch,
  resolveMaxChunksPerEntry,
  resolveRerankPool,
  resolveTopK,
} from "../src/domain/funnel.js"

// The four settings share resolveFunnelWidth, so every setting runs the same table: the typical mistake in a shared
// implementation is one setting wired to the wrong variable or default.

type Knob = {
  readonly name: string
  readonly variable: string
  readonly resolve: (env: Record<string, string | undefined>) => number
  readonly fallback: number
  readonly max: number
}

const KNOBS: readonly Knob[] = [
  {
    name: "candidates per branch",
    variable: "MIRABASE_CANDIDATES_PER_BRANCH",
    resolve: resolveCandidatesPerBranch,
    fallback: DEFAULT_CANDIDATES_PER_BRANCH,
    max: 200,
  },
  {
    name: "rerank pool",
    variable: "MIRABASE_RERANK_POOL",
    resolve: resolveRerankPool,
    fallback: DEFAULT_RERANK_POOL,
    max: 200,
  },
  // top_k and answer contexts cap at 50, not 200: the first matches RecallRetrievalSchema.top_k = max(50) in
  // contract.ts, the second spends prompt budget.
  { name: "top k", variable: "MIRABASE_TOP_K", resolve: resolveTopK, fallback: DEFAULT_TOP_K, max: 50 },
  {
    name: "answer contexts",
    variable: "MIRABASE_ANSWER_CONTEXTS",
    resolve: resolveAnswerContexts,
    fallback: DEFAULT_ANSWER_CONTEXTS,
    max: 50,
  },
]

describe.each(KNOBS)("$name", (knob) => {
  test("an unset variable returns the default", () => {
    expect(knob.resolve({})).toBe(knob.fallback)
  })

  test("a set value takes effect", () => {
    expect(knob.resolve({ [knob.variable]: "37" })).toBe(37)
  })

  test("boundary values within the cap take effect", () => {
    expect(knob.resolve({ [knob.variable]: String(knob.max) })).toBe(knob.max)
    expect(knob.resolve({ [knob.variable]: "1" })).toBe(1)
  })

  // Out-of-range values fall back to the default instead of clamping: clamping would read a typo (one zero too many) as
  // a request for the maximum.
  test.each([
    ["空串", ""],
    ["空白", "   "],
    ["非数字", "wide"],
    ["小数", "12.5"],
    ["带正号（String(parsed) !== raw）", "+12"],
    ["零", "0"],
    ["负数", "-5"],
    ["超上限", String(knob.max + 1)],
  ])("%s falls back to the default", (_label, raw) => {
    expect(knob.resolve({ [knob.variable]: raw })).toBe(knob.fallback)
  })

  test("surrounding whitespace is ignored", () => {
    expect(knob.resolve({ [knob.variable]: " 12 " })).toBe(12)
  })


})

// This setting falls back to the profile's plan value passed at run time, not to a module constant, so it has its own
// section.
describe("max chunks per entry", () => {
  test.each([
    ["knowledge", 2],
    ["memory", 1],
    ["experience", 1],
  ])("an unset variable falls back to the %s profile's plan value %i", (_profile, planned) => {
    expect(resolveMaxChunksPerEntry({}, planned)).toBe(planned)
  })

  test("a set value takes effect and overrides the plan value", () => {
    expect(resolveMaxChunksPerEntry({ MIRABASE_MAX_CHUNKS_PER_ENTRY: "4" }, 1)).toBe(4)
  })

  test.each([["非数字", "many"], ["零", "0"], ["负数", "-1"], ["超上限", "201"]])(
    "%s falls back to the plan value",
    (_label, raw) => {
      expect(resolveMaxChunksPerEntry({ MIRABASE_MAX_CHUNKS_PER_ENTRY: raw }, 1)).toBe(1)
    },
  )


})

describe("default behavior guarantee", () => {
  test("with all four settings unset, every value equals the hard-coded default", () => {
    expect([
      resolveCandidatesPerBranch({}),
      resolveRerankPool({}),
      resolveTopK({}),
      resolveAnswerContexts({}),
    ]).toEqual([24, 24, 8, 6])
  })

})
