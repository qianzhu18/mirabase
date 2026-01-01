import { describe, expect, test } from "vitest"

import { makeSnippet } from "./search.js"

// Pins snippet boundaries of instant search: with ellipses removed, English has no partial words, Chinese starts and
// ends on sentence boundaries, and the matched token is always in the snippet.
//
// `search-rewrite-equivalence.test.ts` pins the SQL rewrite; snippet boundaries are pinned here.

const EN_WORDS = [
  "remarkable",
  "serendipity",
  "brought",
  "young",
  "people",
  "together",
  "during",
  "unforgettable",
  "summer",
  "expeditions",
  "wonderland",
] as const

function englishStream(repeats: number): string {
  // Word lengths vary on purpose so a fixed ±60 offset lands inside a word.
  const phrase =
    "remarkable serendipity brought young people together during unforgettable summer expeditions"
  return Array.from({ length: repeats }, () => phrase).join(" ")
}

// Sentence length is fixed and not aligned with ±60, so a blind cut lands inside a sentence. Filler sentences do not
// contain "边", so the first token of the query "边界吸附" matches only the planted sentence.
function chineseStream(from: number, to: number): string {
  return Array.from(
    { length: to - from },
    (_, index) => `第${String(from + index).padStart(3, "0")}句讲的是召回质量与切窗对齐的问题。`,
  ).join("")
}

describe("instant search snippet boundaries", () => {
  test("English: the snippet does not cut words at either end", () => {
    // Given: the matched word is in the middle of a long text and both ends of the ±60 window fall inside words.
    const text = `${englishStream(3)} wonderland ${englishStream(3)}`

    // When
    const snippet = makeSnippet(text, "wonderland")

    // Then: the match is in the snippet and, with ellipses removed, every token is a whole word.
    expect(snippet).toContain("wonderland")
    const tokens = snippet
      .replaceAll("…", " ")
      .split(/\s+/)
      .filter((token) => token !== "")
    for (const token of tokens) {
      expect(EN_WORDS).toContain(token)
    }
  })

  test("Chinese: the snippet aligns to sentence boundaries at both ends", () => {
    // Given: the only matching sentence sits between filler sentences of equal length.
    const text = `${chineseStream(0, 10)}第900句专门讨论边界吸附与切窗取舍。${chineseStream(10, 20)}`

    // When
    const snippet = makeSnippet(text, "边界吸附")

    // Then: the match is in the snippet and both ends fall on sentence boundaries.
    expect(snippet).toContain("边界吸附")
    const body = snippet.replaceAll("…", "")
    expect(body).toMatch(/^第\d{3}句/)
    expect(body).toMatch(/。$/)
  })
})
