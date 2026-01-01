import { describe, expect, test } from "vitest"

import { chunkSpans } from "@mirabase/chunking"
import { headingPath } from "../src/index.js"

const SECTIONS = [
  { title: "第一部分", marker: "甲" },
  { title: "第二部分", marker: "乙" },
  { title: "第三部分", marker: "丙" },
] as const

const body = (marker: string, times: number) => `${marker}段正文，讲的是这一部分自己的内容。`.repeat(times)

describe("headingPath", () => {
  test("a heading at the end of a chunk is not the chunk's section", () => {
    expect(headingPath(`## 第二部分\n\n${body("乙", 3)}\n\n## 第三部分`)).toEqual(["第二部分"])
  })

  test("a chunk that starts mid-section and ends with the next section's heading has no heading context", () => {
    expect(headingPath(`${body("乙", 3)}\n\n## 第三部分`)).toEqual([])
  })

  test("several trailing heading lines are all ignored", () => {
    expect(headingPath(`## 第二部分\n\n${body("乙", 3)}\n\n## 第三部分\n\n### 3.1 小节`)).toEqual(["第二部分"])
  })

  test("a heading followed by content is the chunk's section", () => {
    expect(headingPath(`# 文档\n\n## 第二部分\n\n${body("乙", 2)}`)).toEqual(["文档", "第二部分"])
  })

  test("a chunk spanning two sections takes the section it starts in, not the last one", () => {
    expect(headingPath(`# 手册\n\n## 第一部分\n\n${body("甲", 2)}\n\n## 第二部分\n\n${body("乙", 2)}`))
      .toEqual(["手册", "第一部分"])
  })

  test("a chunk starting mid-section has an empty path even when a later heading appears inside it", () => {
    expect(headingPath(`${body("乙", 2)}\n\n## 第三部分\n\n${body("丙", 2)}`)).toEqual([])
  })

  test("a chunk with only headings keeps them", () => {
    expect(headingPath("# 文档\n\n## 第一部分")).toEqual(["文档", "第一部分"])
  })

  test("when a chunk boundary falls right after a heading, every chunk's heading path points to the section of its content", () => {
    const content = SECTIONS.map(({ title, marker }, index) => `## ${title}\n\n${body(marker, index === 1 ? 24 : 15)}`).join("\n\n")
    const chunks = chunkSpans(content).map((chunk) => chunk.text)
    const endsWithHeading = chunks.filter((text) => /\n## [^\n]+$/u.test(text))
    // Precondition: some chunks do end with a heading; otherwise the assertions below test nothing.
    expect(endsWithHeading.length).toBeGreaterThanOrEqual(2)

    for (const text of chunks) {
      const leaf = headingPath(text).at(-1)
      if (leaf === undefined) continue
      const section = SECTIONS.find(({ title }) => title === leaf)
      expect(section, text).toBeDefined()
      expect(text, `${leaf} 的正文不在这一块里`).toContain(`${section?.marker}段正文`)
    }
    const partTwo = chunks.find((text) => text.includes("乙段正文") && text.endsWith("## 第三部分"))
    expect(partTwo).toBeDefined()
    expect(headingPath(partTwo ?? "")).toEqual(["第二部分"])
  })
})

describe("headingPath: fenced code blocks and closing #", () => {
  test("a # comment line inside a ``` fence is not a heading", () => {
    expect(headingPath("## 安装\n\n```bash\n# 先装依赖\nnpm i\n```\n\n然后运行它。")).toEqual(["安装"])
    expect(headingPath("# 数据清洗\n\n```python\n# step 1\nimport pandas as pd\n## helper\ndef f(): pass\n```\n\n正文说明。"))
      .toEqual(["数据清洗"])
  })

  test("the same holds for a ~~~ fence; fenced content counts as content", () => {
    expect(headingPath("## 配置\n\n~~~\n# comment\n~~~\n\n正文。")).toEqual(["配置"])
    expect(headingPath("## 配置\n\n~~~\n# comment\n~~~")).toEqual(["配置"])
  })

  test("a # attached to the end of a title is part of it; only a closing sequence separated by a space is removed", () => {
    expect(headingPath("# C#\n\n正文")).toEqual(["C#"])
    expect(headingPath("## F#\n\n正文")).toEqual(["F#"])
    expect(headingPath("## Issue #42\n\n正文")).toEqual(["Issue #42"])
    expect(headingPath("## 标题 ##\n\n正文")).toEqual(["标题"])
    expect(headingPath("## 第#\n\n正文")).toEqual(["第#"])
  })
})
