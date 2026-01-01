import { describe, expect, test } from "vitest"

import { chunkSpans } from "@mirabase/chunking"
import { chunkLocatorColumns, codePointToUtf8Offset, utf8ToCodePointOffset } from "../src/index.js"

describe("UTF-8 bytes ↔ code points", () => {
  const text = "A😀B中"

  test("a byte offset converts to a code point offset", () => {
    expect([0, 1, 5, 6, 9].map((offset) => utf8ToCodePointOffset(text, offset))).toEqual([0, 1, 2, 3, 4])
  })

  test("a byte offset inside a character or out of range has no code point", () => {
    expect(utf8ToCodePointOffset(text, 2)).toBeUndefined()
    expect(utf8ToCodePointOffset(text, 7)).toBeUndefined()
    expect(utf8ToCodePointOffset(text, 10)).toBeUndefined()
    expect(utf8ToCodePointOffset(text, -1)).toBeUndefined()
  })

  test("a code point offset converts to a byte offset, the inverse of the above", () => {
    expect([0, 1, 2, 3, 4].map((offset) => codePointToUtf8Offset(text, offset))).toEqual([0, 1, 5, 6, 9])
    expect(codePointToUtf8Offset(text, 5)).toBeUndefined()
  })

  test("a chunk's byte range from retrieval, converted to code points, slices exactly that chunk from the text", () => {
    const content = Array.from({ length: 40 }, (_unused, index) => `第${index}段：中文引用定位😀需要准确回到原文位置。`).join("\n\n")
    const spans = chunkSpans(content)
    const columns = chunkLocatorColumns(content, spans, {})
    const points = Array.from(content)
    for (const [index, column] of columns.entries()) {
      const start = utf8ToCodePointOffset(content, column.charStart)
      const end = utf8ToCodePointOffset(content, column.charEnd)
      expect(start).toBeDefined()
      expect(end).toBeDefined()
      const sliced = points.slice(start, end).join("")
      expect(sliced.replace(/\s+/gu, "")).toBe((spans[index]?.text ?? "").replace(/\s+/gu, ""))
    }
  })
})
