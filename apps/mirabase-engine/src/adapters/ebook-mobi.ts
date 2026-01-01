import type { FilePayload, ParsedDocument } from "@mirabase/document-parsing"
import { checkEbookSize, EBOOK_LIMITS, EbookProcessingError, ebookDocument, ebookFailure, ebookHtml } from "./ebook-common.js"

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return Buffer.from(bytes.subarray(start, start + length)).toString("latin1")
}

/** Reads the Palm Database records, bounds-checking every record instead of trusting offsets and counts. */
function palmRecords(bytes: Uint8Array): Uint8Array[] {
  if (bytes.length < 86) return ebookFailure("MOBI Palm Database header is incomplete")
  const signature = ascii(bytes, 60, 8)
  if (signature !== "BOOKMOBI" && signature !== "TEXtREAd") return ebookFailure("file is not a valid MOBI/PalmDOC ebook")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(76)
  if (count < 2 || 78 + count * 8 > bytes.length) return ebookFailure("MOBI record table is corrupt")
  if (count > EBOOK_LIMITS.entries) throw new EbookProcessingError("document_too_large", "MOBI has more than 2048 records")
  const records: Uint8Array[] = []
  let previousEnd = 78 + count * 8
  for (let index = 0; index < count; index += 1) {
    const start = view.getUint32(78 + index * 8)
    const end = index + 1 < count ? view.getUint32(78 + (index + 1) * 8) : bytes.length
    if (start < previousEnd || end < start || end > bytes.length) return ebookFailure("MOBI record offsets are out of bounds or overlap")
    records.push(bytes.subarray(start, end))
    previousEnd = end
  }
  return records
}

type MobiHeader = {
  readonly record: Uint8Array
  readonly compression: number
  readonly textLength: number
  readonly textRecords: number
  readonly recordSize: number
  readonly encoding: number
  readonly version: number
  readonly extraFlags: number
  readonly exth: ReadonlyMap<number, readonly Uint8Array[]>
}

function mobiHeader(record: Uint8Array): MobiHeader {
  if (record.length < 16) return ebookFailure("MOBI PalmDOC header is incomplete")
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  const compression = view.getUint16(0)
  const textLength = view.getUint32(4)
  const textRecords = view.getUint16(8)
  const recordSize = view.getUint16(10)
  if (view.getUint16(12) !== 0) throw new EbookProcessingError("drm_protected", "this MOBI/AZW3 is DRM-encrypted; its text cannot be extracted")
  if (compression !== 1 && compression !== 2) {
    throw new EbookProcessingError("unsupported_compression", compression === 17480 ? "MOBI/AZW3 uses HUFF/CDIC compression, which is not supported" : `MOBI compression type ${compression} is not supported`)
  }
  if (textLength > EBOOK_LIMITS.entryBytes) throw new EbookProcessingError("document_too_large", "MOBI text exceeds 64 MiB after decompression")
  if (recordSize === 0 || textRecords === 0) return ebookFailure("MOBI text record size or count is invalid")
  const exth = new Map<number, Uint8Array[]>()
  let encoding = 1252
  let version = 0
  let extraFlags = 0
  if (ascii(record, 16, 4) === "MOBI") {
    if (record.length < 40) return ebookFailure("MOBI header is incomplete")
    const length = view.getUint32(20)
    if (length < 24 || 16 + length > record.length) return ebookFailure("MOBI header length is out of bounds")
    encoding = view.getUint32(28)
    version = view.getUint32(36)
    if (length >= 168 && view.getUint32(172) > 0) throw new EbookProcessingError("drm_protected", "this MOBI/AZW3 contains DRM records; its text cannot be extracted")
    if (version >= 6 && length >= 228) extraFlags = view.getUint16(242)
    const start = 16 + length
    if (start + 12 <= record.length && ascii(record, start, 4) === "EXTH") {
      const exthSize = view.getUint32(start + 4)
      const count = view.getUint32(start + 8)
      if (exthSize < 12 || start + exthSize > record.length || count > EBOOK_LIMITS.entries) return ebookFailure("MOBI EXTH metadata bounds are invalid")
      let at = start + 12
      for (let index = 0; index < count; index += 1) {
        if (at + 8 > start + exthSize) return ebookFailure("MOBI EXTH metadata record is corrupt")
        const type = view.getUint32(at)
        const size = view.getUint32(at + 4)
        if (size < 8 || at + size > start + exthSize) return ebookFailure("MOBI EXTH metadata record is out of bounds")
        const values = exth.get(type) ?? []
        values.push(record.subarray(at + 8, at + size))
        exth.set(type, values)
        at += size
      }
    }
  } else if (record.length !== 16) {
    return ebookFailure("MOBI text header lacks the MOBI identifier")
  }
  return { record, compression, textLength, textRecords, recordSize, encoding, version, extraFlags, exth }
}

/** PalmDOC: literals, literal runs, 11-bit back distance with 3-bit length, and space+ASCII pairs. */
export function decompressPalmDoc(input: Uint8Array, maxOutput: number): Uint8Array {
  const output = new Uint8Array(maxOutput)
  let length = 0
  const push = (byte: number): void => {
    if (length >= maxOutput) throw new EbookProcessingError("document_too_large", "PalmDOC decompressed content exceeds the record limit")
    output[length++] = byte
  }
  for (let at = 0; at < input.length; at += 1) {
    const byte = input[at] ?? 0
    if (byte >= 1 && byte <= 8) {
      if (at + byte >= input.length) return ebookFailure("PalmDOC literal record is truncated")
      for (let index = 0; index < byte; index += 1) push(input[++at] ?? 0)
    } else if (byte <= 0x7f) {
      push(byte)
    } else if (byte >= 0xc0) {
      push(0x20)
      push(byte ^ 0x80)
    } else {
      const second = input[++at]
      if (second === undefined) return ebookFailure("PalmDOC back-reference is truncated")
      const pair = ((byte << 8) | second) & 0x3fff
      const distance = pair >>> 3
      const count = (pair & 7) + 3
      if (distance === 0 || distance > length) return ebookFailure("PalmDOC back-reference is out of bounds")
      for (let index = 0; index < count; index += 1) push(output[length - distance] ?? 0)
    }
  }
  return output.subarray(0, length)
}

/**
 * Strips the variable-length trailers of a MOBI record (indexes, multibyte overlap) before decompression; they are not
 * content.
 */
function stripRecordExtras(record: Uint8Array, flags: number): Uint8Array {
  let end = record.length
  for (let bits = flags >>> 1; bits !== 0; bits >>>= 1) {
    if ((bits & 1) === 0) continue
    let size = 0
    let terminated = false
    for (let index = 0; index < 4 && end - index - 1 >= 0; index += 1) {
      const byte = record[end - index - 1] ?? 0
      size |= (byte & 0x7f) << (index * 7)
      if ((byte & 0x80) !== 0) { terminated = true; break }
    }
    if (!terminated || size === 0 || size > end) return ebookFailure("MOBI record trailer length is corrupt")
    end -= size
  }
  if ((flags & 1) !== 0) {
    if (end === 0) return ebookFailure("MOBI multibyte trailer is corrupt")
    end -= ((record[end - 1] ?? 0) & 3) + 1
    if (end < 0) return ebookFailure("MOBI multibyte trailer is out of bounds")
  }
  return record.subarray(0, end)
}

function decodeMobi(bytes: Uint8Array, encoding: number): string {
  if (encoding !== 65001 && encoding !== 1252) return ebookFailure(`MOBI text encoding ${encoding} is not supported`)
  try { return new TextDecoder(encoding === 65001 ? "utf-8" : "windows-1252", { fatal: true }).decode(bytes).replaceAll("\u0000", "") }
  catch { return ebookFailure("MOBI text encoding is corrupt") }
}

function exthString(header: MobiHeader, type: number): string | undefined {
  const bytes = header.exth.get(type)?.[0]
  const text = bytes === undefined ? undefined : decodeMobi(bytes, header.encoding).trim()
  return text === "" ? undefined : text
}

const MOBI_LANGUAGES: Readonly<Record<number, string>> = { 1: "ar", 4: "zh", 7: "de", 9: "en", 10: "es", 12: "fr", 16: "it", 17: "ja", 18: "ko", 19: "nl", 22: "pt", 25: "ru" }

function headerMetadata(header: MobiHeader): { title?: string; authors?: string[]; language?: string } {
  const record = header.record
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
  let title = exthString(header, 503)
  if (title === undefined && record.length >= 92 && ascii(record, 16, 4) === "MOBI") {
    const offset = view.getUint32(84)
    const size = view.getUint32(88)
    if (size > 0) {
      if (offset + size > record.length) return ebookFailure("MOBI title offset is out of bounds")
      title = decodeMobi(record.subarray(offset, offset + size), header.encoding).trim() || undefined
    }
  }
  const authors = (header.exth.get(100) ?? []).map((bytes) => decodeMobi(bytes, header.encoding).trim()).filter(Boolean)
  const language = exthString(header, 524) ?? (record.length >= 96 && ascii(record, 16, 4) === "MOBI" ? MOBI_LANGUAGES[view.getUint32(92) & 0xff] : undefined)
  return { ...(title === undefined ? {} : { title }), ...(authors.length === 0 ? {} : { authors }), ...(language === undefined ? {} : { language }) }
}

function textRecords(records: readonly Uint8Array[], headerIndex: number, header: MobiHeader): Uint8Array {
  if (headerIndex + header.textRecords >= records.length) return ebookFailure("MOBI text record count is out of bounds")
  const parts: Uint8Array[] = []
  let size = 0
  for (let index = 1; index <= header.textRecords; index += 1) {
    const record = stripRecordExtras(records[headerIndex + index] ?? new Uint8Array(), header.extraFlags)
    const data = header.compression === 2 ? decompressPalmDoc(record, header.recordSize) : record
    if (data.length > header.recordSize) return ebookFailure("MOBI text record is larger than the record size declared by PalmDOC")
    size += data.length
    if (size > EBOOK_LIMITS.entryBytes) throw new EbookProcessingError("document_too_large", "MOBI decompressed text exceeds 64 MiB")
    parts.push(data)
  }
  if (size < header.textLength || size - header.textLength >= header.recordSize) return ebookFailure("MOBI text length does not match the declared length")
  const output = new Uint8Array(header.textLength)
  let offset = 0
  for (const part of parts) {
    const length = Math.min(part.length, output.length - offset)
    if (length === 0) break
    output.set(part.subarray(0, length), offset)
    offset += length
  }
  return output
}

/** The KF8 FDST separates the main HTML flow from the CSS/SVG flows; the latter must not be indexed as text. */
function mainKf8Flow(text: Uint8Array, records: readonly Uint8Array[], headerIndex: number, header: MobiHeader): Uint8Array {
  if (header.version < 8) return text
  // KF8 SKEL/FRAG are layout reconstruction indexes; concatenating raw records would put every skeleton before the
  // fragments and break reading order. Without a reliable reconstructor the book is rejected rather than returned in
  // the wrong order.
  if (header.record.length >= 256) {
    const view = new DataView(header.record.buffer, header.record.byteOffset, header.record.byteLength)
    for (const offset of [248, 252]) {
      const index = view.getUint32(offset)
      if (index !== 0xffffffff && index !== 0) return ebookFailure("unsupported_kf8_structure: this AZW3 uses the SKEL/FRAG fragment layout; its reading order cannot be rebuilt reliably")
    }
  }
  for (const record of records.slice(headerIndex + header.textRecords + 1)) {
    if (ascii(record, 0, 4) !== "FDST") continue
    if (record.length < 20) return ebookFailure("KF8 FDST header is incomplete")
    const view = new DataView(record.buffer, record.byteOffset, record.byteLength)
    const tableOffset = view.getUint32(4)
    const flows = view.getUint32(8)
    if (flows === 0 || flows > EBOOK_LIMITS.entries || tableOffset < 12 || tableOffset + flows * 8 > record.length) return ebookFailure("KF8 FDST flow table is out of bounds")
    let previous = 0
    for (let index = 0; index < flows; index += 1) {
      const start = view.getUint32(tableOffset + index * 8)
      const end = view.getUint32(tableOffset + index * 8 + 4)
      if (start < previous || end < start || end > text.length) return ebookFailure("KF8 text flow offset is out of bounds")
      previous = end
    }
    return text.subarray(view.getUint32(tableOffset), view.getUint32(tableOffset + 4))
  }
  return text
}

export function parseMobi(file: FilePayload): ParsedDocument {
  checkEbookSize(file)
  const records = palmRecords(file.bytes)
  let headerIndex = 0
  let header = mobiHeader(records[0] ?? new Uint8Array())
  const originalMetadata = headerMetadata(header)
  const boundary = header.exth.get(121)?.[0]
  if (header.version < 8 && boundary?.length === 4) {
    const index = new DataView(boundary.buffer, boundary.byteOffset, boundary.byteLength).getUint32(0)
    if (index !== 0xffffffff) {
      headerIndex = ascii(records[index] ?? new Uint8Array(), 0, 8) === "BOUNDARY" ? index + 1 : index
      header = mobiHeader(records[headerIndex] ?? new Uint8Array())
      if (header.version !== 8) return ebookFailure("MOBI KF8 boundary does not point to a valid KF8 header")
    }
  }
  const raw = mainKf8Flow(textRecords(records, headerIndex, header), records, headerIndex, header)
  const chapter = ebookHtml(decodeMobi(raw, header.encoding))
  const metadata = { ...originalMetadata, ...headerMetadata(header) }
  const format = header.version >= 8 || /\.azw3$/iu.test(file.filename) ? "azw3" : "mobi"
  return ebookDocument(file, chapter.markdown, { format, ...metadata }, {
    extractor: header.version >= 8 ? "kf8-palmdoc-html" : "mobi-palmdoc-html",
    mobi_version: header.version,
    compression: header.compression === 1 ? "none" : "palmdoc",
    downgrades: ["embedded images stay in the original ebook; parsing creates no separate image attachments"],
  })
}
