import { zipSync } from "fflate"
import { expect, test } from "vitest"

import {
  OfficeArchiveError,
  classifyOffice,
  extractDocxText,
  extractPptxText,
  extractXlsxText,
} from "./office.js"
import { classifyFile, parseOfficeFile } from "./parsers.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"

/**
 * DOCX / PPTX / XLSX text extraction.
 *
 * Fixtures are real OOXML packages built in place (a zip with the XML parts), not binary files, so a reviewer can see
 * what each one contains.
 */

const encoder = new TextEncoder()

function ooxml(parts: Readonly<Record<string, string>>): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const [name, xml] of Object.entries(parts)) entries[name] = encoder.encode(xml)
  return zipSync(entries)
}

function docx(bodyXml: string): Uint8Array {
  return ooxml({
    "[Content_Types].xml": "<Types/>",
    "word/document.xml": `<?xml version="1.0"?><w:document><w:body>${bodyXml}</w:body></w:document>`,
  })
}

// ------------------------------------------------------------------ DOCX

test("DOCX reads text per paragraph and joins runs split by styling", () => {
  // Word splits one sentence into several <w:t> by style; they are still one paragraph.
  const bytes = docx(
    "<w:p><w:r><w:t>租约</w:t></w:r><w:r><w:t>续期</w:t></w:r></w:p>"
    + '<w:p><w:r><w:t xml:space="preserve">第二段</w:t></w:r></w:p>',
  )
  expect(extractDocxText(bytes)).toBe("租约续期\n第二段")
})

test("DOCX does not treat w:tab or w:tbl as w:t", () => {
  const bytes = docx("<w:p><w:r><w:tab/><w:t>正文</w:t></w:r></w:p>")
  expect(extractDocxText(bytes)).toBe("正文")
})

test("DOCX decodes XML entities, with &amp; last", () => {
  const bytes = docx("<w:p><w:r><w:t>a &amp;lt; b &lt; c &#65;</w:t></w:r></w:p>")
  // `&amp;lt;` must decode to the literal `&lt;`, not `<`.
  expect(extractDocxText(bytes)).toBe("a &lt; b < c A")
})

// ------------------------------------------------------------------ PPTX

test("PPTX without a presentation list orders by part number, not zip entry or lexicographic order; headings give the position in the presentation", () => {
  const slide = (text: string): string => `<?xml version="1.0"?><p:sld><a:t>${text}</a:t></p:sld>`
  // Lexicographically slide10 sorts before slide2.
  const bytes = ooxml({
    "ppt/slides/slide1.xml": slide("研发 &amp; 合规"),
    "ppt/slides/slide10.xml": slide("第十页"),
    "ppt/slides/slide2.xml": slide("第二页"),
  })
  expect(extractPptxText(bytes)).toBe(
    "# Slide 1\n研发 & 合规\n\n# Slide 2\n第二页\n\n# Slide 3\n第十页",
  )
})

// In a reordered presentation the part file numbers only reflect creation order; the presentation order is in sldIdLst
// of presentation.xml, resolved through rels.
test("PPTX follows the presentation order in presentation.xml, not part file numbers", () => {
  const slide = (text: string): string => `<?xml version="1.0"?><p:sld><a:t>${text}</a:t></p:sld>`
  const bytes = ooxml({
    "ppt/presentation.xml":
      '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId1"/>'
      + '<p:sldId id="258" r:id="rId2"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":
      '<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/>'
      + '<Relationship Id="rId2" Target="slides/slide2.xml"/><Relationship Id="rId3" Target="slides/slide3.xml"/></Relationships>',
    "ppt/slides/slide1.xml": slide("PART1"),
    "ppt/slides/slide2.xml": slide("PART2"),
    "ppt/slides/slide3.xml": slide("PART3"),
  })
  expect(extractPptxText(bytes)).toBe("# Slide 1\nPART3\n\n# Slide 2\nPART1\n\n# Slide 3\nPART2")
})

// ------------------------------------------------------------------ XLSX

test("XLSX assigns sheets by workbook declaration order and relationship target, keeping real sheet names and decoding XML entities", () => {
  const bytes = ooxml({
    "xl/workbook.xml":
      '<workbook><sheets><sheet r:id="rIdSummary" name="研发 &amp; 汇总"/>'
      + "<sheet name='明细' r:id='rIdDetail'/></sheets></workbook>",
    "xl/_rels/workbook.xml.rels":
      '<Relationships><Relationship Target="worksheets/sheet1.xml" Id="rIdDetail"/>'
      + '<Relationship Id="rIdSummary" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    "xl/sharedStrings.xml":
      "<sst><si><t>季度 &amp; 营收</t></si><si><r><t>多</t></r><r><t>段</t></r></si>"
      + "<si><t>未引用秘密</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      "<worksheet><sheetData>"
      + '<row><c t="inlineStr"><is><t>内联 &lt;备注&gt;</t></is></c></row>'
      + "<row><c><f>SUM(A1:A9)</f><v>42</v></c></row>"
      + "</sheetData></worksheet>",
    "xl/worksheets/sheet2.xml":
      '<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row></sheetData></worksheet>',
  })
  expect(extractXlsxText(bytes)).toBe(
    "# Sheet 研发 & 汇总\n季度 & 营收\n多段\n\n# Sheet 明细\n内联 <备注>",
  )
})

test("XLSX falls back to worksheet order when metadata is missing or partly damaged, without flattening shared strings globally", () => {
  const bytes = ooxml({
    "xl/sharedStrings.xml": "<sst><si><t>被引用</t></si><si><t>未引用</t></si></sst>",
    "xl/worksheets/sheet10.xml":
      '<worksheet><sheetData><row><c t="s"><v>oops</v></c><c t="inlineStr"><is><t>第十表</t></is></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml":
      '<worksheet><sheetData><row><c t="s"><v>0</v></c></row></sheetData></worksheet>',
  })
  const text = extractXlsxText(bytes)
  expect(text).toBe("# Sheet 2\n被引用\n\n# Sheet 10\n第十表")
  expect(text).not.toContain("未引用")
  expect(text).not.toContain("oops")
})

test("XLSX sharedStrings are per document and do not leak into the next parse", () => {
  const first = ooxml({
    "xl/sharedStrings.xml": "<sst><si><t>只属于甲</t></si></sst>",
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><c t="s"><v>0</v></c></sheetData></worksheet>',
  })
  const second = ooxml({
    "xl/worksheets/sheet1.xml":
      '<worksheet><sheetData><c t="s"><v>0</v></c><c t="inlineStr"><is><t>只属于乙</t></is></c></sheetData></worksheet>',
  })
  expect(extractXlsxText(first)).toContain("只属于甲")
  expect(extractXlsxText(second)).toBe("# Sheet 1\n只属于乙")
  expect(extractXlsxText(second)).not.toContain("只属于甲")
})

test("XLSX skips formula source and cached numeric values", () => {
  const bytes = ooxml({
    "xl/worksheets/sheet1.xml":
      "<worksheet><sheetData><row><c><f>SUM(A1:A9)</f><v>42</v></c></row></sheetData></worksheet>",
  })
  const text = extractXlsxText(bytes)
  // Formula source is noise for embeddings, and cached values are numbers of no use to retrieval.
  expect(text).not.toContain("SUM")
  expect(text).not.toContain("42")
})

test("recognizes only OOXML, not .doc/.ppt/.xls", () => {
  expect(classifyOffice("a.docx", "")).toBe("docx")
  expect(classifyOffice("a.PPTX", "")).toBe("pptx")
  expect(classifyOffice("noext", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"))
    .toBe("xlsx")
  expect(classifyOffice("legacy.doc", "application/msword")).toBeUndefined()
  expect(classifyOffice("legacy.xls", "application/vnd.ms-excel")).toBeUndefined()
})

test("office is classified before the text fallback", () => {
  expect(classifyFile("plan.docx", "")).toBe("office")
  expect(classifyFile("deck.pptx", "")).toBe("office")
  expect(classifyFile("book.xlsx", "")).toBe("office")
  // Legacy Office goes to the conversion entry point; binary content must not reach the plain-text fallback.
  expect(classifyFile("legacy.doc", "application/msword")).toBe("office")
})

test("an unreadable archive is a permanent failure, not NRC", async () => {
  // OLE magic: encrypted Office documents and legacy .doc/.xls start with this header, not zip. The result is failed
  // only when both the anydoc path and the built-in fallback cannot read it; NRC would hide an input error as
  // "processed, but empty".
  const notAZip = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  await expect(parseOfficeFile({ bytes: notAZip, filename: "secret.docx", mime: "" }))
    .rejects.toThrow(PermanentProcessingError)
})

test("an empty extraction ends as NRC: an image-only presentation is valid input", async () => {
  const bytes = ooxml({ "ppt/slides/slide1.xml": "<p:sld></p:sld>" })
  const parsed = await parseOfficeFile({ bytes, filename: "pics.pptx", mime: "" })
  expect(parsed.noRecallableContent).toBeTruthy()
  expect(parsed.meta?.["outcome"]).toBe("no_recallable_content")
})

test("a normal document yields text and a format trace through the built-in fallback", async () => {
  const parsed = await parseOfficeFile({
    bytes: docx("<w:p><w:r><w:t>季度计划</w:t></w:r></w:p>"),
    filename: "plan.docx",
    mime: "",
  })
  expect(parsed.content).toBe("季度计划")
  expect(parsed.noRecallableContent).toBeUndefined()
  expect(parsed.meta?.["office_format"]).toBe("docx")
})

// ------------------------------------------------------------------ zip bomb

test("the size limit applies to the original size before decompression", () => {
  // One highly compressed large part: far over the per-part limit when inflated, tiny when compressed.
  const huge = "A".repeat(70 * 1024 * 1024)
  const bytes = ooxml({ "word/document.xml": huge })
  // The dedicated error type shows that the limit rejected it, not an out-of-memory failure during decompression.
  expect(() => extractDocxText(bytes)).toThrow(OfficeArchiveError)
})
