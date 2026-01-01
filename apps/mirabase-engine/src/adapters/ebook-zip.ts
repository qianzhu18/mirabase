import { posix } from "node:path"
import { crc32, inflateRawSync } from "node:zlib"
import { EBOOK_LIMITS, EbookProcessingError, ebookFailure } from "./ebook-common.js"

type ZipEntry = {
  readonly name: string
  readonly flags: number
  readonly method: number
  readonly crc: number
  readonly compressed: number
  readonly original: number
  readonly offset: number
}

/**
 * Validates a path inside the ZIP. Paths are never written to the file system, but names that could escape on a later
 * export are rejected anyway.
 */
export function safeEbookPath(path: string): string {
  if (path === "" || /[\\\u0000-\u001f\u007f]/u.test(path) || path.startsWith("/") || /^[a-z][a-z\d+.-]*:/iu.test(path)) {
    return ebookFailure("ebook contains an unsafe archive path")
  }
  if (path.split("/").some((part) => part === ".." || part === ".")) return ebookFailure("ebook contains a path-traversal entry")
  return path
}

export function ebookResourcePath(base: string, href: string): string {
  let decoded: string
  try { decoded = decodeURIComponent(href.split(/[?#]/u)[0] ?? "") } catch { return ebookFailure("ebook resource path encoding is corrupt") }
  if (decoded === "" || decoded.startsWith("/") || /[\\\u0000-\u001f\u007f]/u.test(decoded) || /^[a-z][a-z\d+.-]*:/iu.test(decoded)) {
    return ebookFailure("ebook references an unsafe or external content path")
  }
  return safeEbookPath(posix.normalize(posix.join(posix.dirname(base), decoded)))
}

function centralEntries(bytes: Uint8Array): { entries: ZipEntry[]; directoryOffset: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let end = bytes.length - 22
  while (end >= Math.max(0, bytes.length - 65_557)) {
    if (view.getUint32(end, true) === 0x06054b50 && end + 22 + view.getUint16(end + 20, true) === bytes.length) break
    end -= 1
  }
  if (end < 0 || end < bytes.length - 65_557) return ebookFailure("EPUB central directory not found")
  const count = view.getUint16(end + 10, true)
  const directorySize = view.getUint32(end + 12, true)
  const directoryOffset = view.getUint32(end + 16, true)
  if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0 || view.getUint16(end + 8, true) !== count) {
    return ebookFailure("multi-volume EPUB archives are not supported")
  }
  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) return ebookFailure("ZIP64 EPUB archives are not supported")
  if (count > EBOOK_LIMITS.entries) throw new EbookProcessingError("document_too_large", "EPUB archive has more than 2048 entries")
  if (directoryOffset + directorySize !== end) return ebookFailure("EPUB central directory bounds are corrupt")
  const entries: ZipEntry[] = []
  const names = new Set<string>()
  let offset = directoryOffset
  let total = 0
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) return ebookFailure("EPUB central directory is corrupt")
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const compressed = view.getUint32(offset + 20, true)
    const original = view.getUint32(offset + 24, true)
    const nameSize = view.getUint16(offset + 28, true)
    const extraSize = view.getUint16(offset + 30, true)
    const commentSize = view.getUint16(offset + 32, true)
    const next = offset + 46 + nameSize + extraSize + commentSize
    if (next > end || nameSize === 0 || view.getUint16(offset + 34, true) !== 0) return ebookFailure("EPUB entry bounds are corrupt")
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameSize)
    const name = safeEbookPath((flags & 0x800) !== 0 ? new TextDecoder("utf-8", { fatal: true }).decode(nameBytes) : Buffer.from(nameBytes).toString("latin1"))
    if (names.has(name)) return ebookFailure("EPUB contains duplicate archive entries")
    names.add(name)
    if ((flags & 1) !== 0) throw new EbookProcessingError("drm_protected", "EPUB ZIP entry is encrypted")
    if (method !== 0 && method !== 8) throw new EbookProcessingError("unsupported_compression", `EPUB ZIP compression method ${method} is not supported`)
    total += original
    if (original > EBOOK_LIMITS.entryBytes || total > EBOOK_LIMITS.totalBytes) {
      throw new EbookProcessingError("document_too_large", "EPUB decompressed size exceeds the limit (64 MiB per entry, 128 MiB in total)")
    }
    const fileType = view.getUint32(offset + 38, true) >>> 16
    if ((fileType & 0xf000) === 0xa000) return ebookFailure("EPUB symbolic-link entries are not accepted")
    entries.push({ name, flags, method, crc: view.getUint32(offset + 16, true), compressed, original, offset: view.getUint32(offset + 42, true) })
    offset = next
  }
  if (offset !== directoryOffset + directorySize) return ebookFailure("EPUB central directory entry count does not match")
  return { entries, directoryOffset }
}

/**
 * Reads the archive with a hard limit on actual decompressed output; the sizes declared in the central directory are
 * not trusted (fflate truncates to a forged small size). Every entry is checked, including images and fonts that are
 * never indexed, so none can be a zip bomb or a path traversal.
 */
export function readEbookArchive(bytes: Uint8Array): Map<string, Uint8Array> {
  try {
    const { entries, directoryOffset } = centralEntries(bytes)
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const files = new Map<string, Uint8Array>()
    let actualTotal = 0
    for (const entry of entries) {
      const at = entry.offset
      if (at + 30 > directoryOffset || view.getUint32(at, true) !== 0x04034b50) return ebookFailure("EPUB local entry header is corrupt")
      const nameSize = view.getUint16(at + 26, true)
      const extraSize = view.getUint16(at + 28, true)
      const start = at + 30 + nameSize + extraSize
      if (start + entry.compressed > directoryOffset) return ebookFailure("EPUB compressed data is out of bounds")
      const localName = (entry.flags & 0x800) !== 0
        ? new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(at + 30, at + 30 + nameSize))
        : Buffer.from(bytes.subarray(at + 30, at + 30 + nameSize)).toString("latin1")
      if (localName !== entry.name || view.getUint16(at + 6, true) !== entry.flags || view.getUint16(at + 8, true) !== entry.method) {
        return ebookFailure("EPUB local entry header does not match the central directory")
      }
      if ((entry.flags & 8) === 0 && (view.getUint32(at + 18, true) !== entry.compressed || view.getUint32(at + 22, true) !== entry.original || view.getUint32(at + 14, true) !== entry.crc)) {
        return ebookFailure("EPUB entry declared size or checksum does not match")
      }
      const compressed = bytes.subarray(start, start + entry.compressed)
      const remaining = Math.min(EBOOK_LIMITS.entryBytes, EBOOK_LIMITS.totalBytes - actualTotal)
      let data: Uint8Array
      try {
        data = entry.method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: remaining + 1 })
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE") {
          throw new EbookProcessingError("document_too_large", "EPUB actual decompressed size exceeds the limit")
        }
        throw error
      }
      actualTotal += data.length
      if (data.length > EBOOK_LIMITS.entryBytes || actualTotal > EBOOK_LIMITS.totalBytes) {
        throw new EbookProcessingError("document_too_large", "EPUB actual decompressed size exceeds the limit")
      }
      if (data.length !== entry.original || crc32(data) !== entry.crc) return ebookFailure("EPUB actual decompressed size or checksum does not match the declared values")
      files.set(entry.name, data)
    }
    return files
  } catch (error) {
    if (error instanceof EbookProcessingError) throw error
    return ebookFailure(`EPUB archive cannot be read: ${error instanceof Error ? error.message : "unknown"}`)
  }
}
