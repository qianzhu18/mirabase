import { describe, expect, test } from "vitest"

import { chunkSpans, chunkText } from "@mirabase/chunking"

function withoutWhitespace(value: string): string {
  return value.replace(/\s+/gu, "")
}

const paragraph = (index: number): string =>
  `第 ${index} 段。这是一段足够长的正文内容，用来把切块推到打包边界上，好让承前的重叠尾巴真的出现。`.repeat(3)

function document(paragraphs: number): string {
  return Array.from({ length: paragraphs }, (_unused, index) => paragraph(index + 1)).join("\n\n")
}

describe("chunkSpans", () => {
  test("the text sliced by each chunk's range equals the chunk text, ignoring whitespace", () => {
    const content = document(12)
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) {
      expect(withoutWhitespace(content.slice(span.start, span.end))).toBe(withoutWhitespace(span.text))
    }
  })

  test("ranges stay inside the text, are non-empty and never move backwards", () => {
    const content = document(12)
    const spans = chunkSpans(content)
    let previousStart = -1
    for (const span of spans) {
      expect(span.start).toBeGreaterThanOrEqual(0)
      expect(span.end).toBeGreaterThan(span.start)
      expect(span.end).toBeLessThanOrEqual(content.length)
      expect(span.start).toBeGreaterThanOrEqual(previousStart)
      previousStart = span.start
    }
  })

  test("ranges cover the overlap tail: the ranges of adjacent chunks intersect", () => {
    const content = document(12)
    const spans = chunkSpans(content)
    const overlapping = spans.filter((span, index) => index > 0 && span.start < (spans[index - 1]?.end ?? 0))
    expect(overlapping.length).toBeGreaterThan(0)
  })

  test("ranges are exact for slices of an oversized paragraph without blank lines or punctuation", () => {
    const content = "A".repeat(2_500)
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) {
      expect(content.slice(span.start, span.end)).toBe(span.text)
    }
  })

  test("ranges in CJK text are UTF-16 indices and never split a character", () => {
    const content = `${"引用必须能准确回到原文。".repeat(80)}\n\n${"第二段落。".repeat(80)}`
    for (const span of chunkSpans(content)) {
      expect(withoutWhitespace(content.slice(span.start, span.end))).toBe(withoutWhitespace(span.text))
    }
  })

  test("chunkText returns the same texts as chunkSpans", () => {
    const content = document(9)
    expect(chunkText(content)).toEqual(chunkSpans(content).map((span) => span.text))
  })
})
