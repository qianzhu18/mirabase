import { chunkSpans } from "@mirabase/chunking"
import { expect, test } from "vitest"

import { CONTENT_MAX_CHARS } from "../contract.js"
import { MAX_INDEX_CHUNKS } from "./stage-index.js"

// Text accepted at the entry point (up to CONTENT_MAX_CHARS) must not fail permanently at index because of its chunk
// count. Worst case: each paragraph is slightly longer than half of TARGET (about 260 characters), so no two fit in one
// chunk and each becomes its own chunk plus overlap.
function paragraphs(totalChars: number, paragraphLength: number): string {
  const sentence = "这是一段用于测量切块数量的正文，句子之间有标点。"
  const body = sentence.repeat(Math.ceil(paragraphLength / sentence.length) + 1).slice(0, paragraphLength)
  const out: string[] = []
  let length = 0
  for (let index = 0; length + paragraphLength + 2 <= totalChars; index += 1) {
    out.push(`${index}${body}`.slice(0, paragraphLength))
    length += paragraphLength + 2
  }
  return out.join("\n\n")
}

test.each([120, 200, 260, 264, 300, 400, 601, 900])(
  "text of %i-character paragraphs up to the input limit yields at most MAX_INDEX_CHUNKS chunks",
  (paragraphLength) => {
    const text = paragraphs(CONTENT_MAX_CHARS, paragraphLength)
    expect(text.length).toBeLessThanOrEqual(CONTENT_MAX_CHARS)
    expect(chunkSpans(text).length).toBeLessThanOrEqual(MAX_INDEX_CHUNKS)
  },
)
