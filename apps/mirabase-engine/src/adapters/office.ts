import { crc32 } from "node:zlib"

import { unzipSync } from "fflate"
import { throughLast } from "../security/closed-spans.js"
import { firstXmlElementBody } from "../security/paired-elements.js"

// Text extraction for DOCX / PPTX / XLSX.
//
// All three formats are ZIP + OOXML, so this is one implementation: DOCX reads `<w:t>` from `word/document.xml`, PPTX
// reads `<a:t>` per slide, and XLSX resolves shared and inline strings per sheet in workbook declaration order through
// relationship targets.
//
// This is not the main path: conversion goes through anydoc (office-anydoc.ts), which keeps headings and tables. This
// file serves as (1) the fallback when anydoc fails, rejecting only packages over the decompression limits, and (2) the
// size-limited zip reader (`readArchiveParts`) and entity decoder for the anydoc split path.
//
// Limits apply before decompression. OOXML is an archive, so zip bombs are a real threat. fflate's `filter` receives
// `originalSize` before inflating, so the limit takes effect before memory is allocated.

/** Maximum inflated size of a single entry. XML parts of normal Office documents are far smaller. */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024
/** Maximum total inflated size of all entries read from one document. */
const MAX_TOTAL_BYTES = 128 * 1024 * 1024
/** Maximum number of entries read: PPTX has one XML per slide and XLSX one per sheet. */
const MAX_ENTRIES = 2048
/**
 * Size limit for parts read only for metadata (the title in `docProps/core.xml`, the presentation order in
 * `presentation.xml`, sheet names in `workbook.xml`). They are a few KB in normal documents, but compression lets a
 * tiny upload carry a multi-megabyte part. A part over the limit is treated as absent: the title falls back to the
 * first heading in the text, slide order to file name numbers, and sheet names to positional names. The scan itself is
 * linear; this limit is a second safeguard.
 */
export const OFFICE_METADATA_PART_MAX_BYTES = 1024 * 1024

/** Returns the text of a metadata part, or undefined when it exceeds `OFFICE_METADATA_PART_MAX_BYTES`. */
export function officeMetadataXml(xml: string | undefined): string | undefined {
  return xml === undefined || xml.length > OFFICE_METADATA_PART_MAX_BYTES ? undefined : xml
}

export class OfficeArchiveError extends Error {
  override readonly name = "OfficeArchiveError"
}

/** Selects parts; the second argument is the inflated size declared in the central directory, when present. */
type EntryMatcher = (name: string, originalSize: number | undefined) => boolean

/**
 * Inflates only the required parts (raw bytes), rejecting by size before decompression.
 *
 * `filter` both selects parts and enforces the size limits because it is the only hook fflate offers; inflating
 * everything first and filtering afterwards would give up the only defense.
 *
 * The split path in office-anydoc.ts reuses this: repacking per slide or sheet needs the raw bytes of all parts (media
 * is binary and cannot go through TextDecoder) and must pass the same decompression limits, or it would be a second
 * entry for zip bombs.
 */
type DeclaredEntry = { readonly crc: number; readonly size: number }

const EOCD_SIGNATURE = 0x06054b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const CENTRAL_SIGNATURE = 0x02014b50
const ZIP64_SIZE_SENTINEL = 0xffffffff

/**
 * The CRC-32 and inflated size declared for each part in the central directory. Names are decoded by the same rule as
 * fflate (general-purpose flag bit 11 means UTF-8, otherwise latin1 byte by byte) so both sides match.
 */
function declaredEntries(bytes: Uint8Array): ReadonlyMap<string, DeclaredEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = bytes.length - 22
  while (eocd >= 0 && view.getUint32(eocd, true) !== EOCD_SIGNATURE) {
    eocd -= 1
    if (bytes.length - eocd > 65_557) throw new OfficeArchiveError("OOXML package cannot be read: central directory not found")
  }
  if (eocd < 0) throw new OfficeArchiveError("OOXML package cannot be read: central directory not found")
  let count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  if (eocd >= 20 && view.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIGNATURE) {
    const zip64 = Number(view.getBigUint64(eocd - 12, true))
    if (zip64 + 56 <= bytes.length && view.getUint32(zip64, true) === ZIP64_EOCD_SIGNATURE) {
      count = Number(view.getBigUint64(zip64 + 32, true))
      offset = Number(view.getBigUint64(zip64 + 48, true))
    }
  }
  const entries = new Map<string, DeclaredEntry>()
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
      throw new OfficeArchiveError("OOXML package cannot be read: central directory is corrupt")
    }
    const flags = view.getUint16(offset + 8, true)
    const crc = view.getUint32(offset + 16, true)
    let size = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength)
    const name = (flags & 0x0800) !== 0
      ? new TextDecoder("utf-8").decode(nameBytes)
      : Buffer.from(nameBytes).toString("latin1")
    if (size === ZIP64_SIZE_SENTINEL) {
      // ZIP64 extra field (id 0x0001): the first 8 bytes are the inflated size.
      let extra = offset + 46 + nameLength
      const extraEnd = extra + extraLength
      while (extra + 4 <= extraEnd) {
        const id = view.getUint16(extra, true)
        const length = view.getUint16(extra + 2, true)
        if (id === 0x0001 && length >= 8) {
          size = Number(view.getBigUint64(extra + 4, true))
          break
        }
        extra += 4 + length
      }
    }
    entries.set(name, { crc, size })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

export function readArchiveParts(bytes: Uint8Array, matches: EntryMatcher): Map<string, Uint8Array> {
  let total = 0
  let count = 0
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(bytes, {
      filter: (file) => {
        if (!matches(file.name, file.originalSize)) return false
        if (file.originalSize !== undefined) {
          if (file.originalSize > MAX_ENTRY_BYTES) {
            throw new OfficeArchiveError(`OOXML part ${file.name} exceeds the limit after decompression`)
          }
          total += file.originalSize
          if (total > MAX_TOTAL_BYTES) {
            throw new OfficeArchiveError("OOXML total decompressed size exceeds the limit")
          }
        }
        count += 1
        if (count > MAX_ENTRIES) throw new OfficeArchiveError("OOXML part count exceeds the limit")
        return true
      },
    })
  } catch (error) {
    if (error instanceof OfficeArchiveError) throw error
    // fflate throws its own error type for a non-zip or damaged archive. Encrypted Office documents also end up here
    // (the outer layer is an OLE compound document, not a zip), so the message says "cannot be read" rather than "wrong
    // format".
    throw new OfficeArchiveError(`OOXML package cannot be read: ${error instanceof Error ? error.message : "unknown"}`)
  }
  // The gate above trusts the size declared in the headers: a package whose `word/document.xml` declares an inflated
  // size of 4096 would pass. fflate allocates by the declared size and silently truncates the real stream there, while
  // the DOCX path then hands the original bytes to anydoc, which inflates the real stream. So every inflated part is
  // reconciled against the central directory: length and CRC-32 must both match, otherwise the headers are forged (or
  // the package is damaged) and the whole package is rejected.
  const declared = declaredEntries(bytes)
  for (const [name, data] of Object.entries(files)) {
    const entry = declared.get(name)
    if (entry === undefined || data.byteLength !== entry.size || crc32(data) !== entry.crc) {
      throw new OfficeArchiveError(`OOXML part ${name} does not match the size or checksum declared in the package header; refusing to read it`)
    }
  }
  return new Map(Object.entries(files))
}

function readParts(bytes: Uint8Array, matches: EntryMatcher): Map<string, string> {
  const decoder = new TextDecoder("utf-8")
  const parts = new Map<string, string>()
  for (const [name, content] of readArchiveParts(bytes, matches)) parts.set(name, decoder.decode(content))
  return parts
}

/**
 * Collects all text inside a given tag.
 *
 * A scan instead of a DOM: OOXML text parts can be large and only the text nodes are needed. Namespace prefixes are
 * part of the tag name (`w:t` / `a:t`) because the OOXML specification fixes them.
 *
 * Attributes such as `xml:space="preserve"` do not affect the value: the opening tag ends at `>` and the text between
 * the tags is taken.
 */
function collectTagText(xml: string, tag: string): string[] {
  const out: string[] = []
  const open = `<${tag}`
  const close = `</${tag}>`
  let cursor = 0
  for (;;) {
    const start = xml.indexOf(open, cursor)
    if (start === -1) break
    const afterName = start + open.length
    const nameEnd = xml[afterName]
    // `<w:t` must not match `<w:tab` or `<w:tbl`: a real tag name is followed only by `>`, `/` or whitespace.
    if (nameEnd !== ">" && nameEnd !== "/" && nameEnd !== " " && nameEnd !== "\t" && nameEnd !== "\n" && nameEnd !== "\r") {
      cursor = afterName
      continue
    }
    const openEnd = xml.indexOf(">", start)
    if (openEnd === -1) break
    // A self-closing tag has no text.
    if (xml[openEnd - 1] === "/") {
      cursor = openEnd + 1
      continue
    }
    const end = xml.indexOf(close, openEnd)
    if (end === -1) break
    out.push(decodeXmlEntities(xml.slice(openEnd + 1, end)))
    cursor = end + close.length
  }
  return out
}

/** Reads an XML attribute value. OOXML normally uses double quotes, but XML also allows single quotes. */
function attributeValue(tag: string, name: string): string | undefined {
  const escaped = name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag)
  const raw = match?.[1] ?? match?.[2]
  return raw === undefined ? undefined : decodeXmlEntities(raw)
}

/** Returns the opening tag and body of each non-self-closing element of one kind, in document order. */
function collectElementBodies(xml: string, tag: string): readonly { readonly opening: string; readonly body: string }[] {
  const out: { opening: string; body: string }[] = []
  const open = `<${tag}`
  const close = `</${tag}>`
  let cursor = 0
  for (;;) {
    const start = xml.indexOf(open, cursor)
    if (start === -1) break
    const afterName = start + open.length
    const nameEnd = xml[afterName]
    if (nameEnd !== ">" && nameEnd !== "/" && nameEnd !== " " && nameEnd !== "\t" && nameEnd !== "\n" && nameEnd !== "\r") {
      cursor = afterName
      continue
    }
    const openEnd = xml.indexOf(">", start)
    if (openEnd === -1) break
    const opening = xml.slice(start, openEnd + 1)
    if (xml[openEnd - 1] === "/") {
      cursor = openEnd + 1
      continue
    }
    const end = xml.indexOf(close, openEnd + 1)
    if (end === -1) break
    out.push({ opening, body: xml.slice(openEnd + 1, end) })
    cursor = end + close.length
  }
  return out
}

/** Decodes the five predefined entities and numeric references, which is all OOXML uses. */
export function decodeXmlEntities(text: string): string {
  return text
    .replaceAll(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replaceAll(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    // `&amp;` must be decoded last: decoding it first would turn `&amp;lt;` into `<`.
    .replaceAll("&amp;", "&")
}

/**
 * Extracts DOCX text by paragraph: each `<w:p>` is a paragraph, and several `<w:t>` inside one are runs of the same
 * paragraph split by styling.
 */
export function extractDocxText(bytes: Uint8Array): string {
  const parts = readParts(bytes, (name) => name === "word/document.xml")
  const xml = parts.get("word/document.xml")
  if (xml === undefined) return ""
  return xml
    .split(/<w:p[\s>]/)
    .map((paragraph) => collectTagText(paragraph, "w:t").join(""))
    .filter((line) => line.trim() !== "")
    .join("\n")
}

/**
 * Extracts PPTX text slide by slide, in the order given by `pptxSlideOrder`. Zip entry order is never used: it is up to
 * the packer, and `slide10.xml` sorts before `slide2.xml` lexicographically.
 */
export function extractPptxText(bytes: Uint8Array): string {
  const parts = readParts(
    bytes,
    (name) => SLIDE_PART.test(name) || name === PRESENTATION_PART || name === PRESENTATION_RELS_PART,
  )
  const order = pptxSlideOrder(
    [...parts.keys()].filter((name) => SLIDE_PART.test(name)),
    parts.get(PRESENTATION_PART),
    parts.get(PRESENTATION_RELS_PART),
  )
  return order
    .map((name, index) => ({
      number: index + 1,
      text: collectTagText(parts.get(name) ?? "", "a:t").map((piece) => piece.trim()).filter((piece) => piece !== "").join("\n"),
    }))
    // Blank slides get no synthetic heading posing as retrievable content; later slides keep their real slide numbers.
    .filter((slide) => slide.text !== "")
    .map((slide) => `# Slide ${slide.number}\n${slide.text}`)
    .join("\n\n")
}

const SLIDE_PART = /^ppt\/slides\/slide(\d+)\.xml$/
export const PRESENTATION_PART = "ppt/presentation.xml"
export const PRESENTATION_RELS_PART = "ppt/_rels/presentation.xml.rels"

/**
 * Returns slides in presentation order: `<p:sldIdLst>` in `presentation.xml` points at the slide parts by r:id through
 * rels, and that is the order the user sees. Part file numbers only reflect creation order, so slide3.xml can be the
 * first slide of a reordered presentation. Parts missing from the list (damaged package) follow in file number order
 * and are not dropped.
 */
export function pptxSlideOrder(
  slideNames: readonly string[],
  presentationXml: string | undefined,
  relsXml: string | undefined,
): readonly string[] {
  const byNumber = [...slideNames].sort(
    (left, right) => Number(SLIDE_PART.exec(left)?.[1] ?? 0) - Number(SLIDE_PART.exec(right)?.[1] ?? 0),
  )
  if (presentationXml === undefined || relsXml === undefined) return byNumber
  const targets = new Map<string, string>()
  for (const relationship of throughLast(relsXml, ">").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attributeValue(relationship[0], "Id")
    const target = attributeValue(relationship[0], "Target")
    if (id === undefined || target === undefined) continue
    targets.set(id, target.startsWith("/") ? target.slice(1) : `ppt/${target.replace(/^\.\//, "")}`)
  }
  const available = new Set(slideNames)
  const ordered: string[] = []
  const presentation = officeMetadataXml(presentationXml)
  if (presentation === undefined) return byNumber
  const list = firstXmlElementBody(presentation, "p:sldIdLst") ?? ""
  for (const slide of throughLast(list, ">").matchAll(/<p:sldId\b[^>]*\/?>/g)) {
    const relationshipId = attributeValue(slide[0], "r:id")
    const target = relationshipId === undefined ? undefined : targets.get(relationshipId)
    if (target !== undefined && available.has(target) && !ordered.includes(target)) ordered.push(target)
  }
  for (const name of byNumber) if (!ordered.includes(name)) ordered.push(name)
  return ordered
}

const CORE_PROPERTIES_PART = "docProps/core.xml"

/**
 * Returns the title from the document properties (`<dc:title>` in `docProps/core.xml`), or undefined when missing or
 * empty; the caller falls back to the first heading in the text.
 */
export function officeCoreTitle(bytes: Uint8Array): string | undefined {
  let xml: string | undefined
  try {
    // A part whose declared size exceeds the limit is not inflated. If the declaration is forged, the inflated length
    // or checksum does not match and `readArchiveParts` rejects the whole package.
    xml = officeMetadataXml(readParts(
      bytes, (name, size) => name === CORE_PROPERTIES_PART && (size === undefined || size <= OFFICE_METADATA_PART_MAX_BYTES),
    ).get(CORE_PROPERTIES_PART))
  } catch {
    return undefined
  }
  const raw = xml === undefined ? undefined : firstXmlElementBody(xml, "dc:title")
  const title = raw === undefined ? "" : decodeXmlEntities(raw).replace(/\s+/g, " ").trim()
  return title === "" ? undefined : title
}

/**
 * Extracts XLSX text. Strings live in two places: the shared string table and inline strings in cells. The shared table
 * is only a dictionary and must not be dumped into the text as a whole; only entries referenced by t="s" cells of a
 * worksheet belong to that sheet.
 *
 * Only text is taken: `<f>` is formula source and `<v>` the cached value of the last calculation. Numbers are of no use
 * to retrieval, and formula source such as `=SUM(A1:A9)` is noise for embeddings.
 */
export function extractXlsxText(bytes: Uint8Array): string {
  const parts = readParts(
    bytes,
    (name) =>
      name === "xl/workbook.xml"
      || name === "xl/_rels/workbook.xml.rels"
      || name === "xl/sharedStrings.xml"
      || /^xl\/worksheets\/[^/]+\.xml$/.test(name),
  )

  const sharedStrings = collectElementBodies(parts.get("xl/sharedStrings.xml") ?? "", "si")
    .map(({ body }) => collectTagText(body, "t").join(""))

  const worksheetText = (xml: string): string => {
    const lines: string[] = []
    for (const cell of collectElementBodies(xml, "c")) {
      const kind = attributeValue(cell.opening, "t")
      if (kind === "inlineStr") {
        const inline = collectTagText(cell.body, "t").join("").trim()
        if (inline !== "") lines.push(inline)
        continue
      }
      if (kind !== "s") continue
      const rawIndex = collectTagText(cell.body, "v")[0]?.trim()
      if (rawIndex === undefined || !/^\d+$/.test(rawIndex)) continue
      const shared = sharedStrings[Number(rawIndex)]?.trim()
      if (shared !== undefined && shared !== "") lines.push(shared)
    }
    return lines.join("\n")
  }

  const worksheetNames = [...parts.keys()]
    .filter((name) => /^xl\/worksheets\/[^/]+\.xml$/.test(name))
    .sort((left, right) => {
      const leftNumber = Number(/sheet(\d+)\.xml$/.exec(left)?.[1] ?? Number.POSITIVE_INFINITY)
      const rightNumber = Number(/sheet(\d+)\.xml$/.exec(right)?.[1] ?? Number.POSITIVE_INFINITY)
      return leftNumber - rightNumber || left.localeCompare(right)
    })

  const normalizeTarget = (target: string): string | undefined => {
    const segments = (target.startsWith("/") ? target.slice(1) : `xl/${target}`).replaceAll("\\", "/").split("/")
    const resolved: string[] = []
    for (const segment of segments) {
      if (segment === "" || segment === ".") continue
      if (segment === "..") {
        if (resolved.length === 0) return undefined
        resolved.pop()
      } else {
        resolved.push(segment)
      }
    }
    const name = resolved.join("/")
    return name.startsWith("xl/worksheets/") ? name : undefined
  }

  const relationships = new Map<string, string>()
  const relsXml = parts.get("xl/_rels/workbook.xml.rels") ?? ""
  for (const relationship of throughLast(relsXml, ">").matchAll(/<Relationship\b[^>]*>/g)) {
    if (attributeValue(relationship[0], "TargetMode") === "External") continue
    const id = attributeValue(relationship[0], "Id")
    const target = attributeValue(relationship[0], "Target")
    const resolved = target === undefined ? undefined : normalizeTarget(target)
    if (id !== undefined && resolved !== undefined) relationships.set(id, resolved)
  }

  type Sheet = { readonly name: string; readonly target: string }
  const sheets: Sheet[] = []
  const used = new Set<string>()
  const workbookXml = officeMetadataXml(parts.get("xl/workbook.xml")) ?? ""
  for (const sheet of throughLast(workbookXml, ">").matchAll(/<sheet\b[^>]*>/g)) {
    const name = attributeValue(sheet[0], "name")?.replaceAll(/\s+/g, " ").trim()
    const relationshipId = attributeValue(sheet[0], "r:id")
    const target = relationshipId === undefined ? undefined : relationships.get(relationshipId)
    if (name === undefined || name === "" || target === undefined || used.has(target) || !parts.has(target)) continue
    sheets.push({ name, target })
    used.add(target)
  }

  // Readable worksheets are kept even when workbook/rels are missing or partly damaged. A sheet without a real name
  // gets a positional name and is placed after all sheets mapped from declarations, so one sheet's name is never
  // attached to another.
  for (const [index, target] of worksheetNames.entries()) {
    if (used.has(target)) continue
    const numeric = /sheet(\d+)\.xml$/.exec(target)?.[1]
    sheets.push({ name: numeric ?? String(index + 1), target })
  }

  return sheets
    .map((sheet) => ({ name: sheet.name, text: worksheetText(parts.get(sheet.target) ?? "") }))
    .filter((sheet) => sheet.text !== "")
    .map((sheet) => `# Sheet ${sheet.name}\n${sheet.text}`)
    .join("\n\n")
}

export type OfficeFormat = "docx" | "pptx" | "xlsx"

/**
 * The three OOXML MIME types. upload-contract.ts derives its media type allowlist from the keys of this map, so the
 * literals exist only once.
 */
export const OFFICE_MIME: ReadonlyMap<string, OfficeFormat> = new Map([
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
])

const OFFICE_EXT: ReadonlyMap<string, OfficeFormat> = new Map([
  [".docx", "docx"],
  [".pptx", "pptx"],
  [".xlsx", "xlsx"],
])

/**
 * Recognizes only OOXML, not `.doc` / `.ppt` / `.xls`: those are a different binary format (OLE compound documents)
 * that this code cannot read. Classifying them as office would only move the failure to a later, harder to explain
 * place.
 */
export function classifyOffice(filename: string, mime: string): OfficeFormat | undefined {
  const byMime = OFFICE_MIME.get(mime.split(";")[0]?.trim().toLowerCase() ?? "")
  if (byMime !== undefined) return byMime
  const dot = filename.lastIndexOf(".")
  if (dot === -1) return undefined
  return OFFICE_EXT.get(filename.slice(dot).toLowerCase())
}

export function extractOfficeText(format: OfficeFormat, bytes: Uint8Array): string {
  switch (format) {
    case "docx":
      return extractDocxText(bytes)
    case "pptx":
      return extractPptxText(bytes)
    case "xlsx":
      return extractXlsxText(bytes)
    default: {
      const unreachable: never = format
      throw new OfficeArchiveError(`unsupported office format: ${String(unreachable)}`)
    }
  }
}
