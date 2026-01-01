import { zipSync } from "fflate"
import { expect, test } from "vitest"

import { convertOfficeMarkdown } from "./office-anydoc.js"
import { extractDocxText, extractPptxText, OfficeArchiveError } from "./office.js"
import { parseOfficeFile } from "./parsers.js"
import { chunkText } from "@mirabase/chunking"
import { headingPath } from "@mirabase/evidence"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"

/**
 * Tests for the anydoc main path. Fixtures are real OOXML packages built in place, with the full structure markers
 * ([Content_Types].xml, _rels, named styles, table grid). Without named styles anydoc conservatively leaves headings
 * unpromoted, because the document has no structure.
 */

const encoder = new TextEncoder()

function ooxml(parts: Readonly<Record<string, string>>): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, xml] of Object.entries(parts)) entries[name] = encoder.encode(xml)
  return zipSync(entries)
}

// ------------------------------------------------------------------ DOCX fixture

function structuredDocx(): Uint8Array {
  return ooxml({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
      + "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + "</Relationships>",
    "word/_rels/document.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + "</Relationships>",
    // Named styles decide the heading level: Word maps Heading1/2 to outline levels.
    "word/styles.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>'
      + '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>'
      + "</w:styles>",
    "word/document.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + "<w:body>"
      + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>租约续期评估报告</w:t></w:r></w:p>'
      + "<w:p><w:r><w:t>本报告评估解析器表现差异。</w:t></w:r></w:p>"
      + '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>二、数据表格</w:t></w:r></w:p>'
      + "<w:tbl>"
      + "<w:tr><w:tc><w:p><w:r><w:t>季度</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>营收</w:t></w:r></w:p></w:tc></w:tr>"
      + "<w:tr><w:tc><w:p><w:r><w:t>Q1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>128.5</w:t></w:r></w:p></w:tc></w:tr>"
      + "</w:tbl>"
      + "</w:body></w:document>",
  })
}

// ------------------------------------------------------------------ PPTX fixture

const P_NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'

function slideXml(title: string, body: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:sld ${P_NS}><p:cSld><p:spTree>`
    + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/>'
    + `<p:txBody><a:bodyPr/><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>`
    + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>'
    + `<p:txBody><a:bodyPr/><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp>`
    + "</p:spTree></p:cSld></p:sld>"
  )
}

function notesXml(text: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:notes ${P_NS}><p:cSld><p:spTree>`
    + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes 1"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>'
    + `<p:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`
    + "</p:spTree></p:cSld></p:notes>"
  )
}

/** Three slides, with speaker notes on slide 2. The zip deliberately lists slide3 before slide2. */
function structuredPptx(bodies?: readonly [string, string, string]): Uint8Array {
  const [b1, b2, b3] = bodies ?? ["汇报人：施工卡 201", "页级归属是最大门槛", "维持现行永久失败路径"]
  return ooxml({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
      + '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
      + '<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
      + '<Override PartName="/ppt/slides/slide3.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
      + '<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>'
      + "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
      + "</Relationships>",
    "ppt/presentation.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<p:presentation ${P_NS}><p:sldIdLst>`
      + '<p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/><p:sldId id="258" r:id="rId4"/>'
      + "</p:sldIdLst></p:presentation>",
    "ppt/_rels/presentation.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
      + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>'
      + '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>'
      + "</Relationships>",
    "ppt/slides/slide1.xml": slideXml("评估文档：anydoc 替代方案", b1),
    "ppt/slides/slide3.xml": slideXml("旧格式覆盖", b3),
    "ppt/slides/slide2.xml": slideXml("锚点可行性", b2),
    "ppt/slides/_rels/slide2.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>'
      + "</Relationships>",
    "ppt/notesSlides/notesSlide1.xml": notesXml("讲者备注：务必给出明确判定。"),
  })
}

// ------------------------------------------------------------------ XLSX fixture

/**
 * Declaration order and file order are deliberately scrambled: the workbook declares "汇总" first, pointing at
 * sheet2.xml, and "明细" second, pointing at sheet1.xml. Sheets must be resolved by declaration order and rels, not by
 * file name.
 */
function scrambledXlsx(): Uint8Array {
  return ooxml({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + "</Relationships>",
    "xl/workbook.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheets><sheet name="汇总" sheetId="1" r:id="rId1"/><sheet name="明细" sheetId="2" r:id="rId2"/></sheets>'
      + "</workbook>",
    "xl/_rels/workbook.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + "</Relationships>",
    "xl/worksheets/sheet1.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
      + '<row r="1"><c r="A1" t="inlineStr"><is><t>科目</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row>'
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>房租</t></is></c><c r="B2"><v>12000</v></c></row>'
      + "</sheetData></worksheet>",
    "xl/worksheets/sheet2.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
      + '<row r="1"><c r="A1" t="inlineStr"><is><t>季度</t></is></c><c r="B1" t="inlineStr"><is><t>营收</t></is></c></row>'
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>Q1</t></is></c><c r="B2"><v>128.5</v></c></row>'
      + "</sheetData></worksheet>",
  })
}

test("DOCX: the anydoc path keeps heading levels and the table grid", async () => {
  const bytes = structuredDocx()
  const markdown = await convertOfficeMarkdown("docx", bytes)
  // H1/H2 come from the named styles.
  expect(markdown).toContain("# 租约续期评估报告")
  expect(markdown).toContain("## 二、数据表格")
  // The table is a GFM grid with its own header separator row, not flattened rows.
  expect(markdown).toContain("| 季度 | 营收 |")
  expect(markdown).toContain("| --- | --- |")
  expect(markdown).toContain("| Q1 | 128.5 |")
  // Control: the built-in extraction yields flat text with no structure for the same input.
  const flat = extractDocxText(bytes)
  expect(flat).not.toContain("#")
  expect(flat).not.toContain("|")
  expect(flat).toContain("季度")
})

test("PPTX: each slide is converted separately under a # Slide N anchor", async () => {
  const markdown = await convertOfficeMarkdown("pptx", structuredPptx())
  const s1 = markdown.indexOf("# Slide 1")
  const s2 = markdown.indexOf("# Slide 2")
  const s3 = markdown.indexOf("# Slide 3")
  expect(s1).toBeGreaterThanOrEqual(0)
  expect(s2).toBeGreaterThan(s1)
  expect(s3).toBeGreaterThan(s2)
  // Slide 2's text falls between # Slide 2 and # Slide 3. The zip lists slide3 before slide2; attribution follows the
  // declared slide order, not the zip entry order.
  const body2 = markdown.indexOf("页级归属是最大门槛")
  expect(body2).toBeGreaterThan(s2)
  expect(body2).toBeLessThan(s3)
  // Headings inside a slide stay one level below the slide anchor.
  expect(markdown).toContain("## 锚点可行性")
})

test("PPTX: speaker notes are extracted and attributed to their slide", async () => {
  const bytes = structuredPptx()
  const markdown = await convertOfficeMarkdown("pptx", bytes)
  const note = markdown.indexOf("讲者备注：务必给出明确判定。")
  expect(note).toBeGreaterThan(markdown.indexOf("# Slide 2"))
  expect(note).toBeLessThan(markdown.indexOf("# Slide 3"))
  // The built-in extraction reads only ppt/slides/slideN.xml and never notesSlides.
  expect(extractPptxText(bytes)).not.toContain("讲者备注")
})

test("XLSX: sheet anchors follow declaration order even when rels are scrambled", async () => {
  const markdown = await convertOfficeMarkdown("xlsx", scrambledXlsx())
  const summary = markdown.indexOf("# Sheet 汇总")
  const detail = markdown.indexOf("# Sheet 明细")
  expect(summary).toBeGreaterThanOrEqual(0)
  expect(detail).toBeGreaterThan(summary)
  // "汇总" points at sheet2.xml: sheets are resolved through workbook and rels, not by file name.
  const q1 = markdown.indexOf("| Q1 | 128.5 |")
  expect(q1).toBeGreaterThan(summary)
  expect(q1).toBeLessThan(detail)
  expect(markdown.indexOf("| 房租 | 12000 |")).toBeGreaterThan(detail)
  expect(markdown).toContain("| --- | --- |")
})

test("locator end to end: headingPath of an office chunk leads back to the slide anchor", async () => {
  // Single chunk: the whole deck is in one chunk, and the heading path is that of the slide where the chunk starts.
  const parsed = await parseOfficeFile({ bytes: structuredPptx(), filename: "deck.pptx", mime: "" })
  expect(parsed.format).toBe("markdown")
  const chunks = chunkText(parsed.content)
  expect(chunks.length).toBeGreaterThan(0)
  const only = chunks.at(-1) ?? ""
  expect(headingPath(only)[0]).toBe("Slide 1")

  // Multiple chunks: with longer text the deck is split, and the chunk holding slide 2's text has a heading path
  // starting at "Slide 2", so a citation can point to the slide.
  const longBodies: [string, string, string] = [
    "第一页正文。".repeat(90),
    "页级归属是最大门槛。".repeat(60),
    "第三页正文。".repeat(90),
  ]
  const long = await parseOfficeFile({ bytes: structuredPptx(longBodies), filename: "long.pptx", mime: "" })
  const longChunks = chunkText(long.content)
  expect(longChunks.length).toBeGreaterThan(1)
  const withBody2 = longChunks.filter((chunk) => chunk.includes("页级归属是最大门槛"))
  expect(withBody2.length).toBeGreaterThan(0)
  expect(withBody2.some((chunk) => headingPath(chunk)[0] === "Slide 2")).toBe(true)
})

test("locator end to end: XLSX sheet anchors also go through headingPath", async () => {
  const parsed = await parseOfficeFile({ bytes: scrambledXlsx(), filename: "book.xlsx", mime: "" })
  expect(parsed.format).toBe("markdown")
  const chunks = chunkText(parsed.content)
  // Both sheets fall in one chunk: the path is the sheet where the chunk starts, the first in workbook order, whose
  // rels deliberately point at sheet2.xml.
  const only = chunks.at(-1) ?? ""
  expect(headingPath(only)).toEqual(["Sheet 汇总"])
})

test("a package anydoc cannot read falls back to the built-in extraction and records the fallback", async () => {
  // The minimal package has no usable [Content_Types].xml, so anydoc's format detection rejects it; the built-in
  // extraction only needs word/document.xml and still yields text.
  const minimal = ooxml({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": '<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>季度计划</w:t></w:r></w:p></w:body></w:document>',
  })
  const parsed = await parseOfficeFile({ bytes: minimal, filename: "plan.docx", mime: "" })
  expect(parsed.content).toBe("季度计划")
  expect(parsed.format).toBe("text")
  expect(parsed.meta?.["office_parser"]).toBe("builtin")
  expect(Array.isArray(parsed.meta?.["downgrades"])).toBe(true)
})

test("a successful anydoc conversion records office_parser=anydoc and stores the text as markdown", async () => {
  const parsed = await parseOfficeFile({ bytes: structuredDocx(), filename: "report.docx", mime: "" })
  expect(parsed.format).toBe("markdown")
  expect(parsed.meta?.["office_parser"]).toBe("anydoc")
  expect(parsed.meta?.["office_format"]).toBe("docx")
  expect(parsed.content).toContain("# 租约续期评估报告")
})

test("slides without any text end as NRC, with no synthetic anchors as retrievable content", async () => {
  const emptySlide =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:sld ${P_NS}><p:cSld><p:spTree>`
    + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
    + "</p:spTree></p:cSld></p:sld>"
  const bytes = ooxml({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
      + '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
      + "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
      + "</Relationships>",
    "ppt/presentation.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<p:presentation ${P_NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>'
      + "</Relationships>",
    "ppt/slides/slide1.xml": emptySlide,
  })
  const parsed = await parseOfficeFile({ bytes, filename: "pics.pptx", mime: "" })
  expect(parsed.noRecallableContent).toBeTruthy()
  expect(parsed.meta?.["outcome"]).toBe("no_recallable_content")
})

/**
 * A valid OOXML structure with one highly compressed part: document.xml inflates to about 70 MB (over the 64 MB
 * per-part limit in office.ts) from a few KB. anydoc would convert it successfully, and its own resourceLimit does not
 * trigger at this size, so the gate must run before anydoc and throw OfficeArchiveError.
 */
function bombDocx(): Uint8Array {
  const huge = "A".repeat(70 * 1024 * 1024)
  return ooxml({
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + "</Relationships>",
    "word/document.xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + `<w:body><w:p><w:r><w:t>${huge}</w:t></w:r></w:p></w:body></w:document>`,
  })
}

test("DOCX main path: an oversized package is rejected with OfficeArchiveError before anydoc runs", async () => {
  await expect(convertOfficeMarkdown("docx", bombDocx())).rejects.toThrow(OfficeArchiveError)
})

test("a zip bomb DOCX ends as PermanentProcessingError, not as successful markdown", async () => {
  await expect(parseOfficeFile({ bytes: bombDocx(), filename: "bomb.docx", mime: "" })).rejects.toThrow(
    PermanentProcessingError,
  )
})

test("performance smoke: a small document of each format converts within a loose limit", async () => {
  const cases: readonly ["docx" | "pptx" | "xlsx", Uint8Array][] = [
    ["docx", structuredDocx()],
    ["pptx", structuredPptx()],
    ["xlsx", scrambledXlsx()],
  ]
  for (const [format, bytes] of cases) {
    const startedAt = performance.now()
    await convertOfficeMarkdown(format, bytes)
    const elapsedMs = performance.now() - startedAt
    // The threshold is deliberately loose: it only guards against an order-of-magnitude regression, such as unpacking
    // becoming quadratic.
    expect(elapsedMs).toBeLessThan(3_000)
  }
})
