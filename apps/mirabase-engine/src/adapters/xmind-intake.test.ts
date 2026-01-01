import { readFileSync } from "node:fs"
import { zipSync } from "fflate"
import { expect, test } from "vitest"
import { isSupportedUpload, parseTextFile } from "./parsers.js"
import { PermanentProcessingError } from "@mirabase/document-parsing"
import { chunkSpans } from "@mirabase/chunking"
import { xmindHeadingPaths } from "./xmind.js"

const file = (name: string, bytes: Uint8Array) => ({ filename: "计划.xmind", mime: name, bytes })
const expected = "# 画布一\n\n## 项目\n\n### [开发](https://example.com/)（标签：重点、技术）\n\n  备注第一行\n\n  - 子任务\n\n### 游离主题\n\n- 想法\n\n### 联系\n\n- 开发 → 想法：相关\n\n# 画布二\n\n## 第二中心"
test.each(["json", "xml"])("XMind %s preserves canvases, hierarchy, notes, labels, links and relationships", (format) => {
  const bytes = zipSync({ [`content.${format}`]: readFileSync(new URL(`./fixtures/mindmap.${format}`, import.meta.url)) })
  const parsed = parseTextFile(file("application/vnd.xmind.workbook", bytes))
  expect(parsed.content).toBe(expected)
  expect(parsed.format).toBe("markdown")
})
test.each(["application/vnd.xmind.workbook", "application/x-xmind", "application/zip", "application/octet-stream"])("XMind accepts %s with extension", (mime) => {
  expect(isSupportedUpload("计划.xmind", mime)).toBe(true)
})
test("XMind retains branches deeper than twelve levels", () => {
  let topic: object = { title: "深处" }
  for (let depth = 15; depth > 0; depth--) topic = { title: `层${depth}`, children: { attached: [topic] } }
  const bytes = zipSync({ "content.json": Buffer.from(JSON.stringify([{ title: "画布", rootTopic: topic }])) })
  expect(parseTextFile(file("application/zip", bytes)).content).toContain(`${"  ".repeat(14)}- 深处`)
})
test.each([Buffer.from("broken"), zipSync({ "content.json": Buffer.from("{}") }), zipSync({ "unknown": Buffer.from("no") })])("unreadable XMind is a clear permanent failure", (bytes) => {
  expect(() => parseTextFile(file("application/zip", bytes))).toThrow(PermanentProcessingError)
  expect(() => parseTextFile(file("application/zip", bytes))).toThrow("the mind map file cannot be read")
})
test("XMind uses the archive expansion gate before inflating", () => {
  const bytes = zipSync({ "content.json": Buffer.from("[]") })
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < bytes.length - 28; i++) {
    if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 65 * 1024 * 1024, true)
  }
  expect(() => parseTextFile(file("application/zip", bytes))).toThrow("exceeds the limit")
})

test("every long branch chunk retains its canvas, center and branch heading path", () => {
  const content = `# 画布\n\n## 中心\n\n### 分支\n\n${"  - 很长的子任务。\n".repeat(160)}`
  const spans = chunkSpans(content)
  expect(spans.length).toBeGreaterThan(1)
  expect(xmindHeadingPaths(content, spans)).toEqual(spans.map(() => ["画布", "中心", "分支"]))
})
