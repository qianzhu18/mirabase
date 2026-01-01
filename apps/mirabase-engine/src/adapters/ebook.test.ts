import { deflateRawSync } from "node:zlib"
import { strToU8, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import type { FilePayload } from "@mirabase/document-parsing"
import { classifyEbook, EbookProcessingError, parseEbook, parseEpub, parseMobi } from "./ebook.js"
import { EBOOK_LIMITS } from "./ebook-common.js"
import { decompressPalmDoc } from "./ebook-mobi.js"

const encoder = new TextEncoder()
const container = '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'

function epub(options: { encryption?: string; extra?: Record<string, string | Uint8Array>; opf?: string; chapters?: Record<string, string> } = {}): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries({
    mimetype: "application/epub+zip",
    "META-INF/container.xml": container,
    "OPS/book.opf": options.opf ?? '<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>小书</dc:title><dc:creator>作者甲</dc:creator><dc:creator>作者乙</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest><item id="second" href="two.xhtml" media-type="application/xhtml+xml"/><item id="first" href="one.xhtml" media-type="application/xhtml+xml"/><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/><item id="font" href="font.otf" media-type="font/otf"/></manifest><spine><itemref idref="first"/><itemref idref="second"/></spine></package>',
    "OPS/two.xhtml": '<html><head><title>第二章</title></head><body><p>第二段文字。</p></body></html>',
    "OPS/one.xhtml": '<html><body><h1>第一章</h1><p>第一段文字。<a epub:type="noteref" href="#footnote">注1</a></p><aside epub:type="footnote" id="footnote"><p>脚注的文字。</p></aside><img src="cover.png"/><script>不应索引的脚本</script></body></html>',
    "OPS/cover.png": new Uint8Array([137, 80, 78, 71]),
    "OPS/font.otf": new Uint8Array([0, 1, 2]),
    ...(options.encryption === undefined ? {} : { "META-INF/encryption.xml": options.encryption }),
    ...options.chapters,
    ...options.extra,
  }).map(([path, content]) => [path, typeof content === "string" ? strToU8(content) : content])))
}

function ebookFile(bytes: Uint8Array, filename = "book.epub", mime = "application/epub+zip"): FilePayload { return { bytes, filename, mime } }

function centralOffsets(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const result: number[] = []
  for (let at = 0; at + 46 <= bytes.length; at += 1) if (view.getUint32(at, true) === 0x02014b50) result.push(at)
  return result
}

function patchZipSizes(bytes: Uint8Array, changes: ReadonlyMap<string, number>): Uint8Array {
  const out = bytes.slice()
  const view = new DataView(out.buffer)
  for (const at of centralOffsets(out)) {
    const size = view.getUint16(at + 28, true)
    const name = new TextDecoder().decode(out.subarray(at + 46, at + 46 + size))
    const changed = changes.get(name)
    if (changed === undefined) continue
    view.setUint32(at + 24, changed, true)
    view.setUint32(view.getUint32(at + 42, true) + 22, changed, true)
  }
  return out
}

function failure(operation: () => unknown, code: string): void {
  expect(operation).toThrow(EbookProcessingError)
  expect(operation).toThrow(new RegExp(`^${code}:`, "u"))
}

describe("EPUB ingestion", () => {
  it("uses OPF spine order, Markdown headings, metadata and keeps footnotes", () => {
    const parsed = parseEpub(ebookFile(epub()))
    expect(parsed.format).toBe("markdown")
    expect(parsed.title).toBe("小书")
    expect(parsed.content.indexOf("# 第一章")).toBeLessThan(parsed.content.indexOf("# 第二章"))
    expect(parsed.content).toContain("脚注的文字")
    expect(parsed.content).not.toContain("不应索引的脚本")
    expect(parsed.content).not.toContain("cover.png")
    expect(parsed.meta?.["ebook"]).toEqual({ format: "epub", title: "小书", authors: ["作者甲", "作者乙"], language: "zh-CN" })
    expect(parsed.meta?.["cover"]).toEqual({ archive_path: "OPS/cover.png", mime: "image/png", bytes: 4, storage: "original_archive" })
    expect(parsed.meta?.["downgrades"]).toEqual([expect.stringContaining("parsing creates no separate image attachments or thumbnails")])
  })

  it("uses navigation titles when a chapter has no heading or HTML title", () => {
    const opf = '<package><metadata><title>Navigation book</title></metadata><manifest><item id="body" href="one.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest><spine><itemref idref="body"/></spine></package>'
    const parsed = parseEpub(ebookFile(epub({ opf, chapters: { "OPS/one.xhtml": "<html><body><p>A short chapter.</p></body></html>", "OPS/nav.xhtml": '<html><body><nav><a href="one.xhtml">Named chapter</a></nav></body></html>' } })))
    expect(parsed.content).toBe("# Named chapter\n\nA short chapter.")
  })

  it("retains non-linear footnote spine entries", () => {
    const opf = '<package><manifest><item id="notes" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="notes" linear="no"/></spine></package>'
    expect(parseEpub(ebookFile(epub({ opf }))).content).toContain("脚注的文字")
  })

  it("keeps linked footnote text from an XHTML resource outside the spine", () => {
    const opf = '<package><manifest><item id="body" href="one.xhtml" media-type="application/xhtml+xml"/><item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>'
    const parsed = parseEpub(ebookFile(epub({ opf, chapters: { "OPS/one.xhtml": '<html><body><h1>正文</h1><p>正文<a epub:type="noteref" href="notes.xhtml#note">注1</a></p></body></html>', "OPS/notes.xhtml": '<html><body><aside id="note" epub:type="footnote"><p>独立脚注文字<a epub:type="noteref" href="one.xhtml#return">回正文</a></p></aside></body></html>' } })))
    expect(parsed.content).toContain("独立脚注文字")
    expect(parsed.content.match(/# 正文/gu)).toHaveLength(1)
  })

  it.each(["http://www.w3.org/2001/04/xmlenc#aes128-cbc", "urn:unknown:encryption"])("rejects DRM algorithm %s", (algorithm) => {
    failure(() => parseEpub(ebookFile(epub({ encryption: `<encryption><EncryptedData><EncryptionMethod Algorithm="${algorithm}"/><CipherData><CipherReference URI="OPS/one.xhtml"/></CipherData></EncryptedData></encryption>` }))), "drm_protected")
  })

  it.each(["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"])("permits standard font obfuscation %s", (algorithm) => {
    const parsed = parseEpub(ebookFile(epub({ encryption: `<encryption><EncryptedData><EncryptionMethod Algorithm="${algorithm}"/><CipherData><CipherReference URI="OPS/font.otf"/></CipherData></EncryptedData></encryption>` })))
    expect(parsed.content).toContain("第一段文字")
  })

  it("does not permit font algorithms to conceal encrypted text", () => {
    failure(() => parseEpub(ebookFile(epub({ encryption: '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><CipherData><CipherReference URI="OPS/one.xhtml"/></CipherData></EncryptedData></encryption>' }))), "drm_protected")
  })

  it.each(["../escape.txt", "/absolute.txt", "C:/drive.txt", "OPS/../escape.txt", "OPS\\escape.txt"])("rejects unsafe ZIP path %s", (path) => {
    failure(() => parseEpub(ebookFile(epub({ extra: { [path]: "escape" } }))), "parse_failed")
  })

  it("rejects percent-encoded traversal out of the archive from OPF references", () => {
    const opf = '<package><manifest><item id="body" href="%2e%2e/%2e%2e/outside.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>'
    failure(() => parseEpub(ebookFile(epub({ opf }))), "parse_failed")
  })

  it("rejects too many ZIP entries before decompressing", () => {
    const extra = Object.fromEntries(Array.from({ length: EBOOK_LIMITS.entries }, (_, i) => [`extra/${i}`, ""]))
    failure(() => parseEpub(ebookFile(epub({ extra }))), "document_too_large")
  })

  it("rejects declared entry and total uncompressed sizes before decompressing", () => {
    failure(() => parseEpub(ebookFile(patchZipSizes(epub(), new Map([["OPS/one.xhtml", EBOOK_LIMITS.entryBytes + 1]])))), "document_too_large")
    const changes = new Map(["OPS/one.xhtml", "OPS/two.xhtml", "OPS/cover.png"].map((name) => [name, EBOOK_LIMITS.entryBytes]))
    failure(() => parseEpub(ebookFile(patchZipSizes(epub(), changes))), "document_too_large")
  })

  it("rejects an under-declared decompressed stream instead of accepting truncated text", () => {
    failure(() => parseEpub(ebookFile(patchZipSizes(epub(), new Map([["OPS/one.xhtml", 12]])))), "parse_failed")
  })

  it("bounds actual DEFLATE output even when declared sizes conceal a ZIP bomb", () => {
    const bomb = epub({ extra: { "OPS/bomb.bin": new Uint8Array(EBOOK_LIMITS.entryBytes + 1) } })
    const forged = patchZipSizes(bomb, new Map([["OPS/bomb.bin", 1]]))
    // Avoid retaining two 64 MiB output buffers merely to assert class and message.
    expect(() => parseEpub(ebookFile(forged))).toThrow(/^document_too_large:/u)
  })

  it("rejects bad CRC, duplicate names and encrypted ZIP entries", () => {
    const corrupt = epub()
    const crcView = new DataView(corrupt.buffer)
    const at = centralOffsets(corrupt)[0] ?? 0
    crcView.setUint32(at + 16, 0, true)
    crcView.setUint32(crcView.getUint32(at + 42, true) + 14, 0, true)
    failure(() => parseEpub(ebookFile(corrupt)), "parse_failed")
    const duplicate = zipSync({ aa: strToU8("1"), bb: strToU8("2") })
    const duplicateView = new DataView(duplicate.buffer)
    const second = centralOffsets(duplicate)[1] ?? 0
    duplicate.set(strToU8("aa"), second + 46)
    duplicate.set(strToU8("aa"), duplicateView.getUint32(second + 42, true) + 30)
    failure(() => parseEpub(ebookFile(duplicate)), "parse_failed")
    const encrypted = epub()
    new DataView(encrypted.buffer).setUint16((centralOffsets(encrypted)[0] ?? 0) + 8, 1, true)
    failure(() => parseEpub(ebookFile(encrypted)), "drm_protected")
  })

  it("rejects oversized file and text, malformed ZIP, and DTDs", () => {
    expect(() => parseEpub(ebookFile(new Uint8Array(EBOOK_LIMITS.fileBytes + 1)))).toThrow(/^document_too_large:/u)
    expect(() => parseEpub(ebookFile(epub({ chapters: { "OPS/one.xhtml": `<html><body><p>${"a".repeat(EBOOK_LIMITS.textChars + 1)}</p></body></html>` } })))).toThrow(/^document_too_large:/u)
    failure(() => parseEpub(ebookFile(new Uint8Array([80, 75]))), "parse_failed")
    failure(() => parseEpub(ebookFile(epub({ opf: '<!DOCTYPE package [<!ENTITY x "unsafe">]><package/>' }))), "parse_failed")
  })

  it("returns the explicit empty-content terminal state", () => {
    const parsed = parseEpub(ebookFile(epub({ chapters: { "OPS/one.xhtml": "<html><body></body></html>", "OPS/two.xhtml": "<html><body></body></html>" } })))
    expect(parsed.content).toBe("")
    expect(parsed.noRecallableContent).toBeDefined()
  })
})

type MobiOptions = { compression?: number; drm?: number; version?: number; text?: string; compressed?: Uint8Array; textLength?: number; metadata?: ReadonlyMap<number, Uint8Array[]>; extraRecords?: Uint8Array[]; extraFlags?: number; fragmented?: boolean }

function mobiRecords(records: readonly Uint8Array[]): Uint8Array {
  const headerSize = 78 + records.length * 8 + 2
  const bytes = new Uint8Array(headerSize + records.reduce((sum, record) => sum + record.length, 0))
  const view = new DataView(bytes.buffer)
  bytes.set(encoder.encode("Fixture book"))
  bytes.set(encoder.encode("BOOKMOBI"), 60)
  view.setUint16(76, records.length)
  let offset = headerSize
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? new Uint8Array()
    view.setUint32(78 + index * 8, offset)
    bytes.set(record, offset)
    offset += record.length
  }
  return bytes
}

function mobiParts(options: MobiOptions = {}): Uint8Array[] {
  const version = options.version ?? 6
  const text = encoder.encode(options.text ?? "<h1>Chapter One</h1><p>Hello reader.</p><h2>Chapter Two</h2><p>Footnote text.</p>")
  const headerLength = version >= 8 ? 264 : 232
  const exthEntries = options.metadata ?? new Map([[100, [encoder.encode("Book Author")]], [503, [encoder.encode("Fixture title")]], [524, [encoder.encode("en")]]])
  const exthLength = 12 + [...exthEntries.values()].flat().reduce((sum, value) => sum + value.length + 8, 0)
  const record = new Uint8Array(16 + headerLength + exthLength)
  const view = new DataView(record.buffer)
  view.setUint16(0, options.compression ?? 1)
  view.setUint32(4, options.textLength ?? text.length)
  view.setUint16(8, 1)
  view.setUint16(10, 4096)
  view.setUint16(12, options.drm ?? 0)
  record.set(encoder.encode("MOBI"), 16)
  view.setUint32(20, headerLength)
  view.setUint32(28, 65001)
  view.setUint32(36, version)
  view.setUint32(92, 9)
  view.setUint32(128, 0x40)
  view.setUint16(242, options.extraFlags ?? 0)
  if (version >= 8) {
    view.setUint32(248, options.fragmented ? 2 : 0xffffffff)
    view.setUint32(252, options.fragmented ? 3 : 0xffffffff)
  }
  const start = 16 + headerLength
  record.set(encoder.encode("EXTH"), start)
  view.setUint32(start + 4, exthLength)
  view.setUint32(start + 8, [...exthEntries.values()].flat().length)
  let at = start + 12
  for (const [type, values] of exthEntries) {
    for (const value of values) {
      view.setUint32(at, type)
      view.setUint32(at + 4, value.length + 8)
      record.set(value, at + 8)
      at += value.length + 8
    }
  }
  return [record, options.compressed ?? text, ...options.extraRecords ?? []]
}

function mobi(options: MobiOptions = {}): Uint8Array { return mobiRecords(mobiParts(options)) }
function mobiFile(bytes: Uint8Array, filename = "book.mobi"): FilePayload { return ebookFile(bytes, filename, "application/x-mobipocket-ebook") }

describe("MOBI/PalmDOC/AZW3 ingestion", () => {
  it("extracts uncompressed MOBI HTML, headings, footnotes and EXTH metadata", () => {
    const parsed = parseMobi(mobiFile(mobi()))
    expect(parsed.content).toContain("# Chapter One")
    expect(parsed.content).toContain("## Chapter Two")
    expect(parsed.content).toContain("Footnote text.")
    expect(parsed.meta?.["ebook"]).toEqual({ format: "mobi", title: "Fixture title", authors: ["Book Author"], language: "en" })
  })

  it("decompresses PalmDOC records and keeps HTML chapter boundaries", () => {
    const html = "<h1>Title</h1><p>Hello world.</p>"
    const bytes = encoder.encode(html)
    const parsed = parseMobi(mobiFile(mobi({ compression: 2, text: html, compressed: bytes })))
    expect(parsed.content).toBe("# Title\n\nHello world.")
  })

  it("implements literal runs, overlapping backreferences and space shorthand", () => {
    expect(new TextDecoder().decode(decompressPalmDoc(new Uint8Array([1, 0x80, 0xc1]), 3))).toBe("� A")
    expect(new TextDecoder().decode(decompressPalmDoc(new Uint8Array([0x61, 0x62, 0x63, 0x80, 0x18]), 6))).toBe("abcabc")
    expect(new TextDecoder().decode(decompressPalmDoc(new Uint8Array([0x61, 0x80, 0x0b]), 7))).toBe("aaaaaaa")
  })

  it("supports linear KF8/AZW3 and excludes CSS auxiliary flows using FDST", () => {
    const html = "<h1>KF8 Chapter</h1><p>AZW3 prose.</p>"
    const css = "body{color:red}"
    const fdst = new Uint8Array(28)
    fdst.set(encoder.encode("FDST"))
    const view = new DataView(fdst.buffer)
    view.setUint32(4, 12)
    view.setUint32(8, 2)
    view.setUint32(12, 0)
    view.setUint32(16, encoder.encode(html).length)
    view.setUint32(20, encoder.encode(html).length)
    view.setUint32(24, encoder.encode(html + css).length)
    const parsed = parseMobi(mobiFile(mobi({ version: 8, text: html + css, extraRecords: [fdst] }), "book.azw3"))
    expect(parsed.content).toBe("# KF8 Chapter\n\nAZW3 prose.")
    expect(parsed.meta?.["ebook"]).toMatchObject({ format: "azw3" })
    expect(parsed.content).not.toContain("color")
  })

  it("selects the KF8 half of hybrid MOBI using EXTH 121", () => {
    const boundary = new Uint8Array(4)
    new DataView(boundary.buffer).setUint32(0, 2)
    const old = mobiParts({ metadata: new Map([[121, [boundary]]]), text: "<p>Old MOBI text</p>" })
    const newer = mobiParts({ version: 8, text: "<h1>New KF8 text</h1>" })
    const parsed = parseMobi(mobiFile(mobiRecords([...old, encoder.encode("BOUNDARY"), ...newer])))
    expect(parsed.content).toBe("# New KF8 text")
    expect(parsed.content).not.toContain("Old MOBI")
  })

  it("fails explicitly for fragmented KF8 instead of silently scrambling chapters", () => {
    expect(() => parseMobi(mobiFile(mobi({ version: 8, fragmented: true })))).toThrow(/^parse_failed: unsupported_kf8_structure:/u)
  })

  it.each([1, 2])("rejects DRM type %s", (drm) => { failure(() => parseMobi(mobiFile(mobi({ drm }))), "drm_protected") })

  it("rejects DRM records in a MOBI header even without PalmDOC encryption flag", () => {
    const parts = mobiParts()
    new DataView((parts[0] ?? new Uint8Array()).buffer).setUint32(172, 1)
    failure(() => parseMobi(mobiFile(mobiRecords(parts))), "drm_protected")
  })

  it.each([17480, 99])("reports unsupported compression %s", (compression) => { failure(() => parseMobi(mobiFile(mobi({ compression }))), "unsupported_compression") })

  it("strips bounded MOBI record trailing data before decompression", () => {
    const html = "<h1>Title</h1><p>Text</p>"
    const text = encoder.encode(html)
    const withExtra = new Uint8Array(text.length + 3)
    withExtra.set(text)
    withExtra.set([0x78, 0x79, 0x83], text.length)
    expect(parseMobi(mobiFile(mobi({ compression: 2, text: html, compressed: withExtra, extraFlags: 2 }))).content).toBe("# Title\n\nText")
  })

  it("decodes multi-byte trailing lengths from the end in reverse byte order", () => {
    const html = "<h1>Title</h1><p>Text</p>"
    const text = encoder.encode(html)
    const withExtra = new Uint8Array(text.length + 130)
    withExtra.set(text)
    withExtra.set([0x81, 0x02], withExtra.length - 2)
    expect(parseMobi(mobiFile(mobi({ compression: 2, text: html, compressed: withExtra, extraFlags: 2 }))).content).toBe("# Title\n\nText")
  })

  it("rejects corrupt PDB offsets, text lengths and truncated backreferences", () => {
    const badOffset = mobi()
    new DataView(badOffset.buffer).setUint32(78, 1)
    failure(() => parseMobi(mobiFile(badOffset)), "parse_failed")
    failure(() => parseMobi(mobiFile(mobi({ textLength: 5000 }))), "parse_failed")
    failure(() => parseMobi(mobiFile(new Uint8Array([0, 1]))), "parse_failed")
    failure(() => decompressPalmDoc(new Uint8Array([0x80]), 100), "parse_failed")
    failure(() => decompressPalmDoc(new Uint8Array([0x80, 0x18]), 100), "parse_failed")
    failure(() => decompressPalmDoc(new Uint8Array([2, 0x80]), 100), "parse_failed")
    failure(() => decompressPalmDoc(new Uint8Array([0x61, 0x80, 0x0f]), 2), "document_too_large")
  })

  it("enforces declared expansion, file-size and record-count limits", () => {
    failure(() => parseMobi(mobiFile(mobi({ textLength: EBOOK_LIMITS.entryBytes + 1 }))), "document_too_large")
    expect(() => parseMobi(mobiFile(new Uint8Array(EBOOK_LIMITS.fileBytes + 1)))).toThrow(/^document_too_large:/u)
    const many = mobiRecords(Array.from({ length: EBOOK_LIMITS.entries + 1 }, () => new Uint8Array()))
    failure(() => parseMobi(mobiFile(many)), "document_too_large")
  })

  it("rejects a truncated FDST table", () => {
    const fdst = new Uint8Array(20)
    fdst.set(encoder.encode("FDST"))
    const view = new DataView(fdst.buffer)
    view.setUint32(4, 12)
    view.setUint32(8, 10)
    failure(() => parseMobi(mobiFile(mobi({ version: 8, extraRecords: [fdst] }))), "parse_failed")
  })
})

describe("ebook dispatch", () => {
  it.each([["book.EPUB", "application/octet-stream", "epub"], ["book.mobi", "application/octet-stream", "mobi"], ["book.azw3", "application/octet-stream", "mobi"], ["upload.bin", "application/epub+zip", "epub"], ["upload.bin", "application/vnd.amazon.ebook", "mobi"], ["upload.bin", "application/x-mobipocket-ebook", "mobi"]])("classifies %s / %s", (filename, mime, kind) => {
    expect(classifyEbook(filename ?? "", mime ?? "")).toBe(kind)
  })

  it("dispatches EPUB/MOBI and leaves unrelated files alone", () => {
    expect(parseEbook(ebookFile(epub())).meta?.["modality"]).toBe("ebook")
    expect(parseEbook(mobiFile(mobi())).meta?.["modality"]).toBe("ebook")
    expect(classifyEbook("book.pdf", "application/pdf")).toBeUndefined()
  })

  it("ZIP bomb fixture is highly compressed", () => {
    expect(deflateRawSync(new Uint8Array(1024 * 1024)).length).toBeLessThan(2048)
  })
})
