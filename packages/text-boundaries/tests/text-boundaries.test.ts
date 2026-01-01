import { describe, expect, test } from "vitest"

import { excerpt, snapEnd, snapStart } from "@mirabase/text-boundaries"

// Excerpt windows must not split words or sentences. Retrieval excerpts such as `"ung people. It made me..."` ("young"
// cut
// in half) were seen before. This pins the behaviour of the shared windowing helper: cut points only fall on word
// boundaries, and on sentence boundaries when possible.

const EN_WORDS = ["remarkable", "serendipity", "of", "young", "people", "gathered"] as const

function englishStream(repeats: number): string {
  // Word lengths deliberately vary (2/5/6/8/11), so any fixed offset is likely to land inside a word.
  const phrase = "remarkable serendipity of young people gathered"
  return Array.from({ length: repeats }, () => phrase).join(" ")
}

function chineseStream(repeats: number): string {
  // Sentence length is fixed (18 characters including the full stop) and unrelated to the window length, so a fixed
  // offset
  // always lands inside a sentence.
  const sentences = Array.from(
    { length: repeats },
    (_, index) => `第${String(index).padStart(3, "0")}句讲的是召回质量的边界问题。`,
  )
  return sentences.join("")
}

function assertWholeEnglishWords(text: string): void {
  const tokens = text
    .replaceAll("…", " ")
    .split(/\s+/)
    .filter((token) => token !== "")
  for (const token of tokens) {
    expect(EN_WORDS).toContain(token)
  }
}

describe("excerpt word and sentence boundaries", () => {
  test("English: truncation never splits a word for any maxLength", () => {
    const text = englishStream(12)
    for (let maxLength = 250; maxLength <= 300; maxLength += 1) {
      const cut = excerpt(text, maxLength)
      expect(cut.endsWith("…")).toBe(true)
      expect(cut.length).toBeLessThanOrEqual(maxLength + 1)
      assertWholeEnglishWords(cut)
    }
  })

  test("Chinese: truncation prefers a sentence boundary", () => {
    const text = chineseStream(30)
    for (let maxLength = 250; maxLength <= 300; maxLength += 1) {
      const cut = excerpt(text, maxLength)
      expect(cut.endsWith("。…")).toBe(true)
    }
  })

  test("text within the limit is returned unchanged", () => {
    expect(excerpt("短文本。", 280)).toBe("短文本。")
    expect(excerpt("line1\nline2", 280)).toBe("line1 line2")
  })

  test("short title windows (40) also align to word boundaries", () => {
    const cut = excerpt(englishStream(3), 40)
    expect(cut.endsWith("…")).toBe(true)
    assertWholeEnglishWords(cut)
  })

  test("falls back to a hard cut when no boundary is available, without looping or overrunning", () => {
    const solid = "a".repeat(400)
    const cut = excerpt(solid, 280)
    expect(cut).toBe(`${"a".repeat(280)}…`)
  })
})

describe("snapStart / snapEnd", () => {
  test("snapStart snaps forward to a sentence start", () => {
    const text = "第一句结束了。第二句从这里开始。"
    // The search starts at the character `束`; a sentence start (after `。`) lies within the slack.
    const snapped = snapStart(text, 4, 10)
    expect(text.slice(snapped)).toBe("第二句从这里开始。")
  })

  test("snapStart falls back to a word boundary without a sentence boundary (English)", () => {
    const text = "unbelievable serendipity continues without punctuation forever"
    const snapped = snapStart(text, 3, 15)
    expect(text.slice(snapped)).toMatch(/^\s?serendipity/)
  })

  test("snapEnd snaps backward without splitting a word", () => {
    const text = "remarkable serendipity of young people"
    // 25 lands inside "young" and must move back to a word boundary.
    const snapped = snapEnd(text, 27, 15)
    const head = text.slice(0, snapped).trimEnd()
    expect(["remarkable serendipity of", "remarkable serendipity of young"]).toContain(head)
  })

  test("returns the index unchanged when no boundary is found within slack", () => {
    const solid = "b".repeat(100)
    expect(snapStart(solid, 50, 10)).toBe(50)
    expect(snapEnd(solid, 50, 10)).toBe(50)
  })
})
