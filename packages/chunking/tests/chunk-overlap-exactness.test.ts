import { describe, expect, test } from "vitest"

import { chunkSpans, type ChunkSpan } from "@mirabase/chunking"

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u

const S = (index: number): string => `第${index}句话讲的是引用定位。`
const paragraph = (from: number, count: number, indent = ""): string =>
  indent + Array.from({ length: count }, (_unused, offset) => S(from + offset)).join("")

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    return state / 0x7fffffff
  }
}

function expectExact(content: string, span: ChunkSpan): void {
  expect(content.slice(span.start, span.start + 1), JSON.stringify(span.text.slice(0, 20))).toBe(span.text.slice(0, 1))
  expect(content.slice(span.end - 1, span.end)).toBe(span.text.slice(-1))
  expect(content.slice(span.start, span.end).replace(/\s+/gu, "")).toBe(span.text.replace(/\s+/gu, ""))
}

describe("overlap tail ranges are exact", () => {
  test("Chinese paragraphs with full-width indentation and extra blank lines: a chunk starts at the first character of its text", () => {
    const content = [paragraph(0, 45), paragraph(100, 1, "　　"), paragraph(200, 2, "　　"), paragraph(300, 45, "　　")]
      .join("\n\n")
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) expectExact(content, span)
  })

  test("property: across two thousand randomly indented and spaced Chinese documents no chunk start is widened", () => {
    const next = random(99)
    for (let iteration = 0; iteration < 2000; iteration += 1) {
      const sentence = (index: number): string => `${"字".repeat(6 + Math.floor(next() * 25))}${index}。`
      const paragraphs = Array.from({ length: 5 + Math.floor(next() * 30) }, () => {
        const count = 1 + Math.floor(next() * (next() < 0.5 ? 3 : 25))
        return `　　${Array.from({ length: count }, (_unused, index) => sentence(index)).join("")}`
      })
      const separators = paragraphs.map(() => (next() < 0.5 ? "\n\n\n" : "\n\n"))
      const content = paragraphs.map((text, index) => (index === 0 ? text : `${separators[index]}${text}`)).join("").trim()
      for (const span of chunkSpans(content)) expectExact(content, span)
    }
  })

  test("the chunk after an oversized paragraph still overlaps the previous one", () => {
    const content = `${paragraph(0, 60)}\n\n${paragraph(100, 5)}\n\n${paragraph(200, 5)}`
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    expect(spans[1]?.start ?? 0).toBeLessThan(spans[0]?.end ?? 0)
    for (const span of spans) expectExact(content, span)
  })

  test("a middle chunk is never fully covered by its two neighbors", () => {
    const content = `${paragraph(0, 10)}\n\n${paragraph(100, 75)}\n\n${paragraph(300, 5)}`
    const spans = chunkSpans(content)
    for (let index = 1; index + 1 < spans.length; index += 1) {
      const [before, middle, after] = [spans[index - 1], spans[index], spans[index + 1]]
      if (before === undefined || middle === undefined || after === undefined) continue
      const covered = before.end >= after.start && middle.start >= before.start && middle.end <= after.end
      expect(covered, `第 ${index} 块被邻块完全覆盖`).toBe(false)
    }
  })

  test("a short paragraph carried entirely by the next chunk's tail is not emitted alone", () => {
    const content = `${paragraph(0, 10)}\n\n${paragraph(10, 40)}\n\n短段落写在这里。\n\n${paragraph(100, 38)}`
    const spans = chunkSpans(content)
    for (let index = 1; index + 1 < spans.length; index += 1) {
      const [before, middle, after] = [spans[index - 1], spans[index], spans[index + 1]]
      if (before === undefined || middle === undefined || after === undefined) continue
      expect(middle.start >= before.start && middle.end <= after.end && before.end >= after.start).toBe(false)
    }
  })
})

describe("a heading is not emitted as its own chunk", () => {
  test("a heading followed by text longer than the packing target joins the chunk of that text", () => {
    const content = `# 标题\n\n${"第一段很长的正文内容。".repeat(70)}`
    const spans = chunkSpans(content)
    expect(spans[0]?.text.startsWith("# 标题\n\n第一段")).toBe(true)
    for (const span of spans) expect(/^#{1,6} [^\n]+$/u.test(span.text.trim())).toBe(false)
  })

  test("when a section heading ends a chunk, the next chunk's overlap tail starts at the heading line", () => {
    const body = (tag: string, count: number): string => Array.from({ length: count }, (_u, index) => `${tag}第${index}句的正文内容。`).join("")
    const content = `## 第一部分\n\n${body("甲", 38)}\n\n## 第二部分\n\n${body("乙", 30)}`
    const spans = chunkSpans(content)
    const next = spans.find((span) => span.text.includes("乙第0句"))
    expect(next?.text.startsWith("## 第二部分")).toBe(true)
  })
})

describe("fenced code blocks", () => {
  test("after an oversized code block is split, later chunks do not start on a fenced # comment line", () => {
    const code = Array.from({ length: 60 }, (_u, index) => (index % 5 === 0 ? `# step ${index}: 配置第 ${index} 项` : `export VAR_${index}=value_${index}_xxxxxxxx`)).join("\n")
    const content = `## 部署指南\n\n下面是完整脚本。\n\n\`\`\`bash\n${code}\n\`\`\`\n\n部署完成后检查日志。`
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans.slice(1)) expect(span.text.startsWith("#")).toBe(false)
    for (const span of spans) expectExact(content, span)
  })
})

describe("break points", () => {
  test("a hard cut never splits a surrogate pair", () => {
    for (const content of ["𝐀".repeat(1000), "😀".repeat(1000), `a${"\u0301".repeat(2000)}`, `前言。${"𝐀".repeat(1500)}`]) {
      for (const span of chunkSpans(content)) {
        expect(LONE_SURROGATE.test(span.text)).toBe(false)
        expectExact(content, span)
      }
    }
  })

  test("a long paragraph with only full-width semicolons breaks after a semicolon", () => {
    const content = Array.from({ length: 60 }, (_unused, index) => `第${index}项条款约定甲方应当按期支付款项；`).join("")
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    expect(spans[0]?.text.endsWith("；")).toBe(true)
  })

  test("a long paragraph with only ellipses breaks after an ellipsis", () => {
    const content = Array.from({ length: 100 }, (_unused, index) => `第${index}次想起那件事……`).join("")
    expect(chunkSpans(content)[0]?.text.endsWith("……")).toBe(true)
  })

  test("a closing quote after a period stays with its sentence", () => {
    const content = Array.from({ length: 120 }, (_unused, index) => `他说：“第${index}句。”`).join("")
    const spans = chunkSpans(content)
    expect(spans[0]?.text.endsWith("。”")).toBe(true)
    expect(spans[1]?.text.startsWith("”")).toBe(false)
  })

  test("an overlap tail does not start inside a URL", () => {
    const url = "https://docs.example.com/guides/retrieval/chunking/overlap-window-semantics?lang=zh"
    const content = `${"这是一段说明文字。".repeat(55)}参考链接 ${url}\n\n${"后续段落内容很长。".repeat(60)}`
    const spans = chunkSpans(content)
    for (const span of spans.slice(1)) {
      const firstToken = span.text.split(/\s/u)[0] ?? ""
      if (url.includes(firstToken)) expect(firstToken).toBe(url)
    }
  })

  test("a hard cut does not land inside a URL", () => {
    const url = `https://example.com/${"a".repeat(120)}`
    const content = `${"字".repeat(820)} ${url} ${"字".repeat(600)}`
    for (const span of chunkSpans(content)) {
      for (const token of span.text.split(/\s+/u)) {
        if (token !== "" && url.includes(token)) expect(token).toBe(url)
      }
    }
  })

  test("a lone carriage return is a line break: paragraphs split on it and chunk text has none", () => {
    const text = "第一段内容，写得足够长一些。".repeat(10)
    const content = [text, text, text, text, text].join("\r\r")
    const spans = chunkSpans(content)
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) {
      expect(span.text.includes("\r")).toBe(false)
      expectExact(content, span)
    }
  })
})
