import { describe, expect, test } from "vitest"

import { chunkSpans, chunkText, isCitationReferenceText } from "@mirabase/chunking"

describe("internal citation sections of Q&A notes", () => {
  test("a citation section with only internal citation links is not chunked; text and source offsets are kept", () => {
    const before = "# 产品定位\n\nX-product 是个人上下文基础设施。"
    const references = "## 引用\n\n1. [产品提纲](mirabase-citation:eyJlbnRyeSI6InN5bnRoZXRpYyJ9)"
    const after = "## 后续判断\n\n继续收集能独立核验的一手资料。"
    const content = `${before}\n\n${references}\n\n${after}`
    const spans = chunkSpans(content)

    expect(spans.map((span) => span.text)).toEqual([before, after])
    for (const span of spans) expect(content.slice(span.start, span.end)).toBe(span.text)
  })

  test("numbered source headings and subheadings without blank lines are not indexed either", () => {
    const content = "正文结论。\n\n## 来源\n### 来源 1：[提纲](mirabase-citation:alpha)\n### 来源 2：[聚焦](mirabase-citation:beta)"
    expect(chunkText(content)).toEqual(["正文结论。"])
    expect(chunkText("## 来源 1：[提纲](mirabase-citation:alpha)")).toEqual([])
  })

  test("a citation section with real explanation or ordinary external links is kept as is", () => {
    for (const section of [
      "## 引用\n\n此处比较了两个独立文稿。\n[提纲](mirabase-citation:alpha)",
      "## 来源\n\n[官网](https://example.invalid/product)",
      "## 来源\n\n[提纲](mirabase-citation:alpha)\n[官网](https://example.invalid/product)",
    ]) expect(chunkText(section)).toEqual([section])
  })

  test("an example inside a fence is not a citation section to exclude", () => {
    const content = "引用格式示例：\n\n```md\n## 引用\n[提纲](mirabase-citation:alpha)\n```"
    expect(chunkText(content)).toEqual([content])
    const section = "## 引用\n\n```\n[提纲](mirabase-citation:alpha)\n```"
    expect(chunkText(section)).toEqual([section])
  })

  test("only internal citation sections are excluded, and overlap chunks of long text do not span the removed range", () => {
    const before = "这是一段可核验的产品定位正文。".repeat(100)
    const after = "这是后面的独立记录。".repeat(100)
    const content = `${before}\r\n\r\n## 引用\r\n\r\n- [提纲](mirabase-citation:alpha)\r\n\r\n## 后续\r\n\r\n${after}`
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(2)
    expect(spans.every((span) => !span.text.includes("mirabase-citation:"))).toBe(true)
    for (const span of spans) {
      expect(content.slice(span.start, span.end).replace(/\s/gu, "")).toBe(span.text.replace(/\s/gu, ""))
    }
    expect(spans.some((span) => span.text.includes("后面的独立记录"))).toBe(true)
  })
})

describe("long lines in user content", () => {
  test("a line with tens of thousands of unclosed `[` and a heading with tens of thousands of spaces run in linear time", () => {
    const started = performance.now()
    isCitationReferenceText(`${"[".repeat(60_000)}](mirabase-citation:x)`)
    isCitationReferenceText(`${"[a".repeat(30_000)}\n来源`)
    chunkSpans(`#${" ".repeat(60_000)} x\n\n## 引用\n\n[a](mirabase-citation:1)`)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test("internal links are recognized the same way as by the former regex", () => {
    // The former implementation, kept as the reference.
    const legacy = (text: string): boolean => {
      if (/^ {0,3}(?:`{3,}|~{3,})/mu.test(text)) return false
      let found = false
      const remainder = text.replace(/\[[^\]\r\n]*\]\([ \t]*<?mirabase-citation:[^\s)>]+>?[ \t]*\)/giu, () => { found = true; return "" })
        .replace(/<?mirabase-citation:[^\s<>)]*>?/giu, () => { found = true; return "" })
        .replace(/^ {0,3}(?:#{1,6}[ \t]+)?(?:引用|来源)(?:[ \t]*[0-9一二三四五六七八九十]+)?[ \t]*[:：]?[ \t]*/gmu, "")
      return found && /^[\s\p{P}\p{S}\p{N}]*$/u.test(remainder)
    }
    const pieces = ["[", "]", "(", ")", "a", "\n", " ", "mirabase-citation:1", "<", ">", "来源", "https://e.com"]
    let state = 5
    const next = (): number => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 2_147_483_648 }
    for (let round = 0; round < 5_000; round += 1) {
      let text = ""
      for (let index = Math.floor(next() * 12); index > 0; index -= 1) text += pieces[Math.floor(next() * pieces.length)]
      expect(isCitationReferenceText(text), JSON.stringify(text)).toBe(legacy(text))
    }
  })
})
