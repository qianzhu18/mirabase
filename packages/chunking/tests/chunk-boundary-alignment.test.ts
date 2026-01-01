import { describe, expect, test } from "vitest"

import { chunkText } from "@mirabase/chunking"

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
] as const

function englishParagraph(repeats: number): string {
  const phrase = EN_WORDS.join(" ")
  return Array.from({ length: repeats }, () => phrase).join(" ")
}

function chineseSentence(index: number): string {
  return `第${String(index).padStart(3, "0")}句讲的是召回质量与切窗对齐的问题。`
}

function assertWholeEnglishWords(chunk: string): void {
  const tokens = chunk.split(/\s+/).filter((token) => token !== "")
  for (const token of tokens) {
    expect(EN_WORDS).toContain(token)
  }
}

describe("chunk boundary alignment", () => {
  test("English: an overlap tail does not start mid-word", () => {
    const content = `${englishParagraph(6)}\n\n${englishParagraph(6)}\n\n${englishParagraph(6)}`
    const chunks = chunkText(content)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      assertWholeEnglishWords(chunk)
    }
  })

  test("English: splitting an oversized paragraph without blank lines never cuts a word", () => {
    const content = englishParagraph(40)
    const chunks = chunkText(content)
    expect(chunks.length).toBeGreaterThan(2)
    for (const chunk of chunks) {
      assertWholeEnglishWords(chunk)
    }
  })

  test("Chinese: an overlap tail aligns to a sentence start", () => {
    const paragraphs: string[] = []
    let sentence = 0
    for (let paragraph = 0; paragraph < 4; paragraph += 1) {
      const sentences: string[] = []
      for (let index = 0; index < 25; index += 1) {
        sentences.push(chineseSentence(sentence))
        sentence += 1
      }
      paragraphs.push(sentences.join(""))
    }
    const chunks = chunkText(paragraphs.join("\n\n"))
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      for (const line of chunk.split("\n").filter((piece) => piece.trim() !== "")) {
        expect(line).toMatch(/^第\d{3}句/)
      }
    }
  })

  test("degenerate input: a character stream without any boundary is still fully chunked", () => {
    const solid = "x".repeat(3000)
    const chunks = chunkText(solid)
    expect(chunks.join("").length).toBeGreaterThanOrEqual(3000 - 900)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(900)
    }
  })

  test("paragraph packing and empty-paragraph filtering are unchanged", () => {
    expect(chunkText("短段落。\n\n\n\n另一段。")).toEqual(["短段落。\n\n另一段。"])
    expect(chunkText("   \n\n  ")).toEqual([])
  })
})
