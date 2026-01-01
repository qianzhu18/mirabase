import { zipSync } from "fflate"
import { describe, expect, test } from "vitest"

import { withOnlySheet } from "./office-anydoc.js"
import { OFFICE_METADATA_PART_MAX_BYTES, extractXlsxText, officeCoreTitle, pptxSlideOrder } from "./office.js"
import { parseOfficeFile } from "./parsers.js"

// A metadata part made of repeated unclosed tags (`<dc:title>`, `<p:sldIdLst>`, `<sheets>`) made the former regexes
// quadratic. Metadata parts over 1 MiB are not read, and the parts that are read are scanned linearly.

const encoder = new TextEncoder()
const zip = (parts: Readonly<Record<string, string>>): Uint8Array =>
  zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, encoder.encode(xml)])), { level: 9 })

const docx = (coreXml: string): Uint8Array => zip({
  "[Content_Types].xml": "<Types/>",
  "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>正文第一段</w:t></w:r></w:p></w:body></w:document>",
  "docProps/core.xml": coreXml,
})

/** A poisoned part: `unit` repeated up to `bytes` bytes, never closed. */
const poison = (unit: string, bytes: number): string => unit.repeat(Math.floor(bytes / unit.length))

function timed<T>(run: () => T): { readonly value: T; readonly ms: number } {
  const started = performance.now()
  const value = run()
  return { value, ms: performance.now() - started }
}

describe("linear-time Office metadata parsing", () => {
  test("a 4 MiB core.xml is not read and the title falls back to the text", async () => {
    const bytes = docx(poison("<dc:title>", 4 * 1024 * 1024))
    expect(bytes.byteLength).toBeLessThan(64 * 1024)
    const title = timed(() => officeCoreTitle(bytes))
    expect(title.value).toBeUndefined()
    expect(title.ms).toBeLessThan(50)
    // The full parse path returns within seconds.
    const parsed = await parseOfficeFile({ filename: "poison.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes })
    expect(parsed.content).toContain("正文第一段")
  }, 30_000)

  test("a poisoned part within the limit is read with a linear scan", () => {
    const bytes = docx(poison("<dc:title>", OFFICE_METADATA_PART_MAX_BYTES - 16))
    const title = timed(() => officeCoreTitle(bytes))
    expect(title.value).toBeUndefined()
    expect(title.ms).toBeLessThan(50)
  })

  test("a normal title is read; a part over the limit is treated as absent", () => {
    expect(officeCoreTitle(docx('<cp:coreProperties><dc:title xml:lang="zh">季度  报告 &amp; 计划</dc:title></cp:coreProperties>'))).toBe("季度 报告 & 计划")
    const padded = `<cp:coreProperties><dc:title>大标题</dc:title>${" ".repeat(OFFICE_METADATA_PART_MAX_BYTES)}</cp:coreProperties>`
    expect(officeCoreTitle(docx(padded))).toBeUndefined()
  })

  test("presentation.xml order: a poisoned part does not stall, and one over the limit falls back to file name order", () => {
    const slides = ["ppt/slides/slide2.xml", "ppt/slides/slide1.xml"]
    const rels = '<Relationships><Relationship Id="r1" Target="slides/slide2.xml"/><Relationship Id="r2" Target="slides/slide1.xml"/></Relationships>'
    const ordered = '<p:presentation><p:sldIdLst><p:sldId r:id="r1"/><p:sldId r:id="r2"/></p:sldIdLst></p:presentation>'
    expect(pptxSlideOrder(slides, ordered, rels)).toEqual(["ppt/slides/slide2.xml", "ppt/slides/slide1.xml"])
    const scan = timed(() => pptxSlideOrder(slides, poison("<p:sldIdLst>", OFFICE_METADATA_PART_MAX_BYTES - 16), rels))
    expect(scan.value).toEqual(["ppt/slides/slide1.xml", "ppt/slides/slide2.xml"])
    expect(scan.ms).toBeLessThan(50)
    expect(pptxSlideOrder(slides, ordered + " ".repeat(OFFICE_METADATA_PART_MAX_BYTES), rels)).toEqual(["ppt/slides/slide1.xml", "ppt/slides/slide2.xml"])
  })

  test("workbook.xml: the sheet replacement is linear; sheet names over the limit fall back to positional names", () => {
    const replaced = timed(() => withOnlySheet(poison("<sheets>", 4 * 1024 * 1024), "<sheet/>"))
    expect(replaced.ms).toBeLessThan(50)
    expect(withOnlySheet('<workbook><sheets><sheet name="a"/><sheet name="b"/></sheets></workbook>', '<sheet name="$&"/>'))
      .toBe('<workbook><sheets><sheet name="$&"/></sheets></workbook>')
    const sheet = '<worksheet><sheetData><row><c t="inlineStr"><is><t>格子</t></is></c></row></sheetData></worksheet>'
    const workbook = (padding: string) => `<workbook><sheets><sheet name="销售" r:id="r1"/></sheets>${padding}</workbook>`
    const xlsx = (padding: string) => zip({
      "xl/workbook.xml": workbook(padding),
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/worksheets/sheet1.xml": sheet,
    })
    expect(extractXlsxText(xlsx(""))).toBe("# Sheet 销售\n格子")
    expect(extractXlsxText(xlsx(" ".repeat(OFFICE_METADATA_PART_MAX_BYTES)))).toBe("# Sheet 1\n格子")
  })
})
