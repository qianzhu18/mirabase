import { describe, expect, test } from "vitest"

import { firstLineTitle, normalizeDocumentText } from "../src/index.js"

describe("normalizeDocumentText", () => {
  test("a bare carriage return becomes a line feed", () => {
    expect(normalizeDocumentText("Shopping list\rmilk\r\reggs")).toBe("Shopping list\nmilk\n\neggs")
  })

  test("CRLF still folds into a single line feed", () => {
    expect(normalizeDocumentText("a\r\nb\r\n\r\nc")).toBe("a\nb\n\nc")
  })
})

describe("firstLineTitle", () => {
  test("YAML front matter never becomes the title; its declared title wins", () => {
    expect(firstLineTitle("---\ntitle: 读书笔记：系统设计\ntags: [reading]\n---\n\n# 别的标题\n\n正文")).toBe("读书笔记：系统设计")
    expect(firstLineTitle("---\ntitle: \"带引号的标题\"\n---\n正文")).toBe("带引号的标题")
  })

  test("front matter without a title falls through to the first body line", () => {
    expect(firstLineTitle("---\ntags: [reading]\n---\n\n# 第一章\n\n正文")).toBe("第一章")
  })

  test("a thematic break is not a title", () => {
    expect(firstLineTitle("---\n\n真正的第一行")).toBe("真正的第一行")
    expect(firstLineTitle("***\n\n# 标题")).toBe("标题")
  })

  test("CR-only line endings still yield the first line", () => {
    expect(firstLineTitle("Shopping list\rmilk\reggs")).toBe("Shopping list")
  })
})
