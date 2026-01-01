import { expect, test } from "vitest"

import { READ_OUTLINE_MAX_ITEMS, windowContent } from "./read-window.js"

test("a short text is returned whole without an outline", () => {
  // Given: content shorter than the window.
  const text = "# Title\n\nshort body"

  // When: the default window is requested.
  const { text: slice, window } = windowContent(text, 0, 16_000)

  // Then: nothing is cut and no paging hints are added.
  expect(slice).toBe(text)
  expect(window).toEqual({ offset: 0, returned_chars: text.length, total_chars: text.length, truncated: false })
})

test("a long text is cut at a line boundary and pages continue exactly where the last window ended", () => {
  // Given: 300 numbered lines, each 20 code points long.
  const lines = Array.from({ length: 300 }, (_, i) => `line ${String(i).padStart(4, "0")} ..........`)
  const text = lines.join("\n")

  // When: the text is read in 1,000-code-point windows until the end.
  const pages: string[] = []
  let offset: number | undefined = 0
  while (offset !== undefined) {
    const { text: slice, window } = windowContent(text, offset, 1_000)
    expect(window.returned_chars).toBeLessThanOrEqual(1_000)
    expect(window.total_chars).toBe(text.length)
    if (window.truncated) expect(slice.endsWith("\n")).toBe(true)
    pages.push(slice)
    offset = window.next_offset
  }

  // Then: concatenating the windows reproduces the text byte for byte.
  expect(pages.length).toBeGreaterThan(5)
  expect(pages.join("")).toBe(text)
})

test("offsets count Unicode code points and never split a surrogate pair", () => {
  // Given: emoji (two UTF-16 code units each) followed by CJK text.
  const text = "🧠".repeat(10) + "汉字".repeat(10)

  // When: a window of 5 code points starting at code point 8 is read.
  const { text: slice, window } = windowContent(text, 8, 5)

  // Then: it contains two whole emoji and three CJK characters.
  expect(slice).toBe("🧠🧠汉字汉")
  expect(window).toMatchObject({ offset: 8, returned_chars: 5, total_chars: 30, truncated: true, next_offset: 13 })
})

test("paged reads carry a Markdown outline whose offsets land on the heading lines", () => {
  // Given: a long document with two levels of headings.
  const body = "正文。".repeat(2_000)
  const text = ["# 手册", "", "## 第一部分", body, "## 第二部分：一致性", body, "### 小节", body].join("\n")

  // When: the first window is read.
  const { window } = windowContent(text, 0, 3_000)

  // Then: each outline offset, used as the next offset, starts exactly at that heading.
  expect(window.outline?.map((item) => item.title)).toEqual(["手册", "第一部分", "第二部分：一致性", "小节"])
  const second = window.outline?.find((item) => item.title.startsWith("第二部分"))
  expect(windowContent(text, second?.offset ?? -1, 20).text.startsWith("## 第二部分：一致性")).toBe(true)
})

test("an outline with too many headings keeps the shallow levels", () => {
  // Given: 10 top-level parts with 16 subsections each (170 headings).
  const text = Array.from({ length: 10 }, (_, p) =>
    [`## Part ${p + 1}`, ...Array.from({ length: 16 }, (_, s) => `### Part ${p + 1}.${s + 1}\n${"x".repeat(200)}`)].join("\n"),
  ).join("\n")

  // When: a paged read computes its outline.
  const { window } = windowContent(text, 0, 1_000)

  // Then: it stays within the cap and keeps all ten parts.
  expect(window.outline?.length).toBeLessThanOrEqual(READ_OUTLINE_MAX_ITEMS)
  expect(window.outline?.filter((item) => item.level === 2)).toHaveLength(10)
})

test("an offset past the end returns an empty final window", () => {
  const { text, window } = windowContent("abc", 10, 5)
  expect(text).toBe("")
  expect(window).toEqual({ offset: 3, returned_chars: 0, total_chars: 3, truncated: false, outline: [] })
})

test("the outline skips # comment lines inside ``` and ~~~ fences and keeps a title's own trailing #", () => {
  // Given: shell comments inside two kinds of fences, and headings that end in "#" (audit B-03h).
  const body = "正文。".repeat(3_000)
  const text = [
    "# 部署指南", "", "```bash", "# 安装依赖", "npm i", "# 启动服务", "```", "",
    "~~~", "## 这也不是标题", "~~~", "", "## C#", body, "## 标题 ##", body,
  ].join("\n")

  // When: a paged read computes its outline.
  const { window } = windowContent(text, 0, 1_000)

  // Then: only real headings are listed, with CommonMark closing sequences handled.
  expect(window.outline?.map((item) => item.title)).toEqual(["部署指南", "C#", "标题"])
})
