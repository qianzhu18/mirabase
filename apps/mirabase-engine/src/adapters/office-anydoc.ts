import { toMarkdownBytes } from "@firecrawl/anydoc"
import { zipSync } from "fflate"

import {
  decodeXmlEntities,
  officeMetadataXml,
  PRESENTATION_PART,
  PRESENTATION_RELS_PART,
  pptxSlideOrder,
  readArchiveParts,
  type OfficeFormat,
} from "./office.js"
import { throughLast } from "../security/closed-spans.js"

// Main Office (OOXML) conversion path, using anydoc. anydoc is a local NAPI conversion and sends no bytes to any remote
// service; the firecrawl prefix in its package name is unrelated to the Firecrawl scrape API.
//
// anydoc rebuilds heading levels, GFM tables, lists and PPTX speaker notes, which the built-in extraction (office.ts)
// cannot. Its document model is flat, though: nothing says which slide or sheet a piece of text came from. Anchors are
// therefore synthesized here, by splitting the package rather than by inferring positions:
//
// - PPTX: one call per slide. Every other slide/notesSlide part is replaced with a valid empty part (not removed: rels
//   still reference them, and removal would cause a missing-part error), and each slide's Markdown is headed `# Slide
//   N`. Only one slide has content per call, so attribution is certain.
// - XLSX: one call per sheet in workbook.xml declaration order (not file name order; the two can differ). Other
//   worksheets are emptied, `<sheets>` keeps only the target sheet, and each sheet is headed `# Sheet <name>`.
// - DOCX: one call for the whole document, after `readArchiveParts` applies the pre-decompression zip bomb gate.
//   Reflowable text has no pages; the headings are the anchors.
//
// The ATX headings `# Slide N` and `# Sheet <name>` are picked up by `headingPath` in recall-evidence.ts as the
// `heading_path` of the heading locator, so no new anchor kind is needed.
//
// Failures: when anydoc rejects any slide, sheet or document (an Error carrying a ConvertErrorCode), the error
// propagates unchanged and parsers.ts decides between the built-in fallback and permanent failure. No partial document
// is ever produced.

const SLIDE_PART = /^ppt\/slides\/slide(\d+)\.xml$/
const NOTES_PART = /^ppt\/notesSlides\/[^/]+\.xml$/
const WORKSHEET_PART = /^xl\/worksheets\/[^/]+\.xml$/

const P_NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'

/** A valid empty part: full skeleton, no text run. */
const EMPTY_SLIDE_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + `<p:sld ${P_NS}><p:cSld><p:spTree>`
  + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  + "</p:spTree></p:cSld></p:sld>"
const EMPTY_NOTES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + `<p:notes ${P_NS}><p:cSld><p:spTree>`
  + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  + "</p:spTree></p:cSld></p:notes>"
const EMPTY_WORKSHEET_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8")

/**
 * Media parts are dropped when repacking: everything outside the target is emptied, and media would multiply memory to
 * O(parts × package size). anydoc handles a missing image part in a defined way (ImageSourceKind.unavailable, alt text
 * kept).
 */
function isMediaPart(name: string): boolean {
  return name.startsWith("ppt/media/") || name.startsWith("xl/media/") || name.startsWith("word/media/")
}

function repack(entries: ReadonlyMap<string, Uint8Array>, replace: ReadonlyMap<string, string>): Uint8Array {
  const out: Record<string, Uint8Array> = {}
  for (const [name, data] of entries) {
    if (isMediaPart(name)) continue
    const replacement = replace.get(name)
    out[name] = replacement === undefined ? data : encoder.encode(replacement)
  }
  return zipSync(out)
}

/**
 * Joins converted sections under their anchor headings. Sections with empty text are dropped: a synthetic anchor is not
 * retrievable content.
 */
function joinSections(sections: readonly { heading: string; markdown: string }[]): string {
  return sections
    .filter((section) => section.markdown.trim() !== "")
    .map((section) => `# ${section.heading}\n\n${section.markdown.trim()}`)
    .join("\n\n")
}

/**
 * Converts slide by slide. Slides are numbered in presentation order (sldIdLst in `presentation.xml`), the same order
 * `extractPptxText` uses through `pptxSlideOrder`; this list is the authority for slide count and order.
 */
async function convertPptx(bytes: Uint8Array, entries: ReadonlyMap<string, Uint8Array>): Promise<string> {
  const presentation = entries.get(PRESENTATION_PART)
  const presentationRels = entries.get(PRESENTATION_RELS_PART)
  const slideNames = pptxSlideOrder(
    [...entries.keys()].filter((name) => SLIDE_PART.test(name)),
    presentation === undefined ? undefined : decoder.decode(presentation),
    presentationRels === undefined ? undefined : decoder.decode(presentationRels),
  )
  if (slideNames.length === 0) {
    // No slides (or a non-standard layout): convert the package as is, without slide anchors.
    return (await toMarkdownBytes(bytes)).trim()
  }
  const sections: { heading: string; markdown: string }[] = []
  for (let index = 0; index < slideNames.length; index += 1) {
    const keep = slideNames[index]
    if (keep === undefined) continue
    // The notesSlide referenced by the target slide's own rels holds its speaker notes and is kept; the others are
    // emptied.
    const relsPart = entries.get(`ppt/slides/_rels/${keep.slice("ppt/slides/".length)}.rels`)
    const relsXml = relsPart === undefined ? "" : decoder.decode(relsPart)
    const keepNotes = new Set<string>()
    for (const match of relsXml.matchAll(/Target="\.\.\/(notesSlides\/[^"]+\.xml)"/g)) {
      keepNotes.add(`ppt/${match[1]}`)
    }
    const replace = new Map<string, string>()
    for (const name of entries.keys()) {
      if (SLIDE_PART.test(name) && name !== keep) replace.set(name, EMPTY_SLIDE_XML)
      else if (NOTES_PART.test(name) && !keepNotes.has(name)) replace.set(name, EMPTY_NOTES_XML)
    }
    sections.push({ heading: `Slide ${index + 1}`, markdown: await toMarkdownBytes(repack(entries, replace)) })
  }
  return joinSections(sections)
}

type SheetRef = { readonly tag: string; readonly name: string; readonly target: string }

/**
 * Lists sheets in workbook.xml declaration order, resolved through rels. Attribute order varies, so each attribute is
 * read separately.
 */
function workbookSheets(entries: ReadonlyMap<string, Uint8Array>): readonly SheetRef[] {
  const workbookPart = entries.get("xl/workbook.xml")
  const relsPart = entries.get("xl/_rels/workbook.xml.rels")
  if (workbookPart === undefined || relsPart === undefined) return []
  const workbookXml = officeMetadataXml(decoder.decode(workbookPart))
  if (workbookXml === undefined) return []
  const targets = new Map<string, string>()
  for (const relationship of throughLast(decoder.decode(relsPart), ">").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]*)"/.exec(relationship[0])?.[1]
    const target = /\bTarget="([^"]*)"/.exec(relationship[0])?.[1]
    if (id !== undefined && target !== undefined) targets.set(id, target)
  }
  const sheets: SheetRef[] = []
  // Match the whole `<sheet …>` first, then check that it is self-closing: `[^>]*\/>` backtracks to `>` from every
  // start on a long run of unclosed `<sheet`.
  for (const sheet of throughLast(workbookXml, ">").matchAll(/<sheet\b[^>]*>/g)) {
    if (!sheet[0].endsWith("/>")) continue
    const name = /\bname="([^"]*)"/.exec(sheet[0])?.[1]
    const relId = /\br:id="([^"]*)"/.exec(sheet[0])?.[1]
    if (name === undefined || relId === undefined) continue
    const target = targets.get(relId)
    if (target === undefined) continue
    // Target is usually relative to xl/ but may be an absolute path from the package root.
    const resolved = target.startsWith("/") ? target.slice(1) : `xl/${target}`
    if (!entries.has(resolved)) continue
    sheets.push({ tag: sheet[0], name: decodeXmlEntities(name), target: resolved })
  }
  return sheets
}

/**
 * Keeps a single sheet between the first `<sheets>` and the last `</sheets>` of the workbook, like the greedy
 * `/<sheets>[\s\S]*<\/sheets>/`. That regex is quadratic on a run of unclosed `<sheets>`; when the first opening tag
 * has no closing tag, no later one has either, so one `indexOf` plus one `lastIndexOf` gives the same result.
 */
export function withOnlySheet(workbookXml: string, sheetTag: string): string {
  const open = workbookXml.indexOf("<sheets>")
  const close = workbookXml.lastIndexOf("</sheets>")
  if (open < 0 || close < open + "<sheets>".length) return workbookXml
  return `${workbookXml.slice(0, open)}<sheets>${sheetTag}</sheets>${workbookXml.slice(close + "</sheets>".length)}`
}

async function convertXlsx(bytes: Uint8Array, entries: ReadonlyMap<string, Uint8Array>): Promise<string> {
  const sheets = workbookSheets(entries)
  const workbookPart = entries.get("xl/workbook.xml")
  if (sheets.length === 0 || workbookPart === undefined) {
    // No declared sheets can be parsed (non-standard package): convert as is, without sheet anchors.
    return (await toMarkdownBytes(bytes)).trim()
  }
  const workbookXml = decoder.decode(workbookPart)
  const sections: { heading: string; markdown: string }[] = []
  for (const sheet of sheets) {
    // Two safeguards: the workbook declares only the target sheet (anydoc enumerates by declaration) and the other
    // worksheets are emptied as well, in case enumeration ever goes by directory.
    const replace = new Map<string, string>()
    replace.set("xl/workbook.xml", withOnlySheet(workbookXml, sheet.tag))
    for (const name of entries.keys()) {
      if (WORKSHEET_PART.test(name) && name !== sheet.target) replace.set(name, EMPTY_WORKSHEET_XML)
    }
    sections.push({ heading: `Sheet ${sheet.name}`, markdown: await toMarkdownBytes(repack(entries, replace)) })
  }
  return joinSections(sections)
}

/**
 * Entry point of the anydoc main path. Returns structured Markdown, or throws the anydoc error unchanged so the caller
 * can fall back. An empty string is a valid result: a readable document with no text is NRC, not an error.
 */
export async function convertOfficeMarkdown(format: OfficeFormat, bytes: Uint8Array): Promise<string> {
  switch (format) {
    case "docx":
      // The single-call path must pass the same pre-decompression zip bomb gate as the pptx/xlsx split path
      // (`readArchiveParts`); anydoc's own resourceLimit does not trigger at around 100 MB of inflated data. The return
      // value is unused: anydoc still receives the original bytes.
      readArchiveParts(bytes, () => true)
      return (await toMarkdownBytes(bytes)).trim()
    case "pptx":
      return convertPptx(bytes, readArchiveParts(bytes, () => true))
    case "xlsx":
      return convertXlsx(bytes, readArchiveParts(bytes, () => true))
    default: {
      const unreachable: never = format
      throw new Error(`unsupported office format: ${String(unreachable)}`)
    }
  }
}
