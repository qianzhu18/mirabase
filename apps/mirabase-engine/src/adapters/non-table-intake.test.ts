import { zipSync } from "fflate"
import { expect, test } from "vitest"
import { chunkSpans } from "@mirabase/chunking"
import { chunkLocatorSets, locatorsFor } from "@mirabase/evidence"
import { parseOfficeFile, parseTextFile } from "./parsers.js"

test.each([
  { filename: "same.docx", parts: { "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>" }, content: "正文", end: 6, headings: [] },
  { filename: "same.pptx", parts: { "ppt/slides/slide1.xml": "<p:sld><a:t>正文</a:t></p:sld>" }, content: "# Slide 1\n正文", end: 16, headings: ["Slide 1"] },
  { filename: "same.txt", parts: null, content: "正文\n第二段", end: 16, headings: [] },
])("$filename keeps the pre-intake text, chunk and locator snapshot", async ({ filename, parts, content, end, headings }) => {
  const bytes = parts === null ? Buffer.from(content) : zipSync(Object.fromEntries(Object.entries(parts).map(([key,value]) => [key,Buffer.from(value!)])))
  const file = { filename, mime: "", bytes }
  const parsed = parts === null ? parseTextFile(file) : await parseOfficeFile(file)
  expect(parsed.content).toBe(content)
  const spans = chunkSpans(parsed.content)
  expect(spans).toEqual([{ text: content, start: 0, end: content.length }])
  const locations = chunkLocatorSets(parsed.content, spans, parsed.meta)[0]!.locations
  expect(locations).toEqual([{ type: "text-offset", start: 0, end }])
  expect(locatorsFor({ text: spans[0]!.text, chunk_id: "unchanged" }, new Set(["heading"]), locations)).toEqual([{ type: "heading", heading_path: headings, block_id: "unchanged", text_range: { start: 0, end } }])
})
