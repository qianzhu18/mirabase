import { pipeline, Readable } from "node:stream"
import { createGunzip } from "node:zlib"

/**
 * Streaming tar reader for import. `imports/adapters/archive.ts` reads a whole archive into memory, but an imported
 * archive can reach 1 GiB, so this reader decodes while reading, buffers only the member content the caller wants and
 * skips the rest.
 *
 * It supports ustar (`prefix` + `name`), PAX extended headers (`x` sets `path` and `size` of the next member; the
 * global `g` header is consumed and ignored) and GNU long names (`L`; the long link name `K` is consumed). Sizes are
 * octal or GNU base-256. Every header checksum is verified. The archive ends with all-zero blocks; a stream that ends
 * after a single zero block is accepted, as GNU tar does, and nothing after the zero blocks is read.
 *
 * Errors state only a category and never a member name: paths are user text from the archive, and errors reach logs and
 * the job table.
 */
export type TarMemberType = "file" | "directory" | "symlink" | "hardlink" | "other"

export type TarMember = {
  /** Zero-based member index. Metadata headers (PAX, GNU long name) are not members. */
  readonly index: number
  /** Decoded path, unmodified (it may start with `./` or end with `/`). `undefined` when it is not valid UTF-8. */
  readonly path: string | undefined
  readonly type: TarMemberType
  readonly size: number
  /** Content of a regular file no larger than `maxBodyBytes`; the content of any other member has been skipped. */
  readonly body: Uint8Array | undefined
}

export type TarStreamErrorCode = "truncated" | "malformed" | "too_large"

export class TarStreamError extends Error {
  override readonly name = "TarStreamError"

  constructor(readonly code: TarStreamErrorCode, message: string) {
    super(message)
  }
}

export type ReadTarOptions = {
  /**
   * Content of a regular file is read into memory only up to this size. Larger content is skipped (`body` is
   * `undefined`) and the caller decides by size.
   */
  readonly maxBodyBytes: number
  /**
   * Limit on total extracted bytes, skipped ones included, as a guard against decompression bombs. Exceeding it is
   * `too_large`.
   */
  readonly maxTotalBytes: number
  /** Limit for one metadata record such as a PAX header or a GNU long name. */
  readonly maxMetadataBytes?: number
  /**
   * Requires the `ustar` magic (POSIX or GNU form) in the first header. The old v7 format without magic is treated as
   * unknown.
   */
  readonly requireUstar?: boolean
}

const BLOCK = 512
const DEFAULT_MAX_METADATA_BYTES = 1024 * 1024

/** Reads bytes from the source in blocks: exactly as many as requested, and too few means truncation. */
class BlockReader {
  private readonly iterator: AsyncIterator<Uint8Array>
  private buffered: Uint8Array[] = []
  private bufferedBytes = 0
  private done = false
  consumed = 0

  constructor(source: AsyncIterable<Uint8Array>, private readonly maxTotalBytes: number) {
    this.iterator = source[Symbol.asyncIterator]()
  }

  /** Buffers at least `bytes` bytes; returns false when the stream has ended. */
  private async fill(bytes: number): Promise<boolean> {
    while (this.bufferedBytes < bytes && !this.done) {
      const next = await this.iterator.next()
      if (next.done === true) {
        this.done = true
        break
      }
      if (next.value.byteLength === 0) continue
      this.buffered.push(next.value)
      this.bufferedBytes += next.value.byteLength
    }
    return this.bufferedBytes >= bytes
  }

  private take(bytes: number): Uint8Array {
    const out = new Uint8Array(bytes)
    let offset = 0
    while (offset < bytes) {
      const head = this.buffered[0]
      if (head === undefined) throw new TarStreamError("truncated", "tar stream ended inside a member")
      const take = Math.min(head.byteLength, bytes - offset)
      out.set(head.subarray(0, take), offset)
      offset += take
      if (take === head.byteLength) this.buffered.shift()
      else this.buffered[0] = head.subarray(take)
    }
    this.bufferedBytes -= bytes
    this.count(bytes)
    return out
  }

  private count(bytes: number): void {
    this.consumed += bytes
    if (this.consumed > this.maxTotalBytes) throw new TarStreamError("too_large", "tar stream expands past the limit")
  }

  /**
   * Reads one block. Returns `undefined` when the stream ends on a block boundary; ending inside a block is truncation.
   */
  async block(): Promise<Uint8Array | undefined> {
    if (await this.fill(BLOCK)) return this.take(BLOCK)
    if (this.bufferedBytes === 0) return undefined
    throw new TarStreamError("truncated", "tar stream ended inside a header")
  }

  async read(bytes: number): Promise<Uint8Array> {
    if (!await this.fill(bytes)) throw new TarStreamError("truncated", "tar stream ended inside a member")
    return this.take(bytes)
  }

  /** Skips `bytes` bytes without buffering them. */
  async skip(bytes: number): Promise<void> {
    let left = bytes
    while (left > 0) {
      if (this.bufferedBytes === 0 && !await this.fill(1)) throw new TarStreamError("truncated", "tar stream ended inside a member")
      const head = this.buffered[0]
      if (head === undefined) throw new TarStreamError("truncated", "tar stream ended inside a member")
      const take = Math.min(head.byteLength, left)
      if (take === head.byteLength) this.buffered.shift()
      else this.buffered[0] = head.subarray(take)
      this.bufferedBytes -= take
      this.count(take)
      left -= take
    }
  }
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK
}

function field(header: Uint8Array, offset: number, length: number): Uint8Array {
  const raw = header.subarray(offset, offset + length)
  const zero = raw.indexOf(0)
  return zero < 0 ? raw : raw.subarray(0, zero)
}

const utf8 = new TextDecoder("utf-8", { fatal: true })

function decodeName(bytes: Uint8Array): string | undefined {
  try {
    return utf8.decode(bytes)
  } catch {
    return undefined
  }
}

/**
 * Parses octal (with optional surrounding whitespace and NUL) or GNU base-256 (high bit of the first byte set). A value
 * beyond the safe integer range is `malformed`.
 */
function numeric(header: Uint8Array, offset: number, length: number): number {
  const raw = header.subarray(offset, offset + length)
  const first = raw[0] ?? 0
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) throw new TarStreamError("malformed", "tar header has a negative number")
    let value = first & 0x3f
    for (const byte of raw.subarray(1)) {
      value = value * 256 + byte
      if (!Number.isSafeInteger(value)) throw new TarStreamError("malformed", "tar header number is too large")
    }
    return value
  }
  const text = new TextDecoder().decode(field(header, offset, length)).trim()
  if (text === "") return 0
  if (!/^[0-7]+$/u.test(text)) throw new TarStreamError("malformed", "tar header number is not octal")
  const value = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(value)) throw new TarStreamError("malformed", "tar header number is too large")
  return value
}

/**
 * The checksum is computed with the checksum field read as 8 spaces. Some implementations sum signed bytes; both are
 * accepted.
 */
function assertChecksum(header: Uint8Array): void {
  const declared = numeric(header, 148, 8)
  let unsigned = 0
  let signed = 0
  for (let index = 0; index < BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : header[index] ?? 0
    unsigned += byte
    signed += byte > 127 ? byte - 256 : byte
  }
  if (declared !== unsigned && declared !== signed) throw new TarStreamError("malformed", "tar header checksum does not match")
}

function isZeroBlock(block: Uint8Array): boolean {
  for (const byte of block) if (byte !== 0) return false
  return true
}

/**
 * Parses PAX records of the form `<length> <key>=<value>\n`, where the length includes itself. Only `path` and `size`
 * are used.
 */
function parsePax(bytes: Uint8Array): { readonly path?: string | undefined; readonly pathInvalid?: true; readonly size?: number } {
  let offset = 0
  let path: string | undefined
  let pathInvalid = false
  let size: number | undefined
  while (offset < bytes.byteLength) {
    const space = bytes.indexOf(0x20, offset)
    if (space < 0) throw new TarStreamError("malformed", "PAX record has no length")
    const lengthText = new TextDecoder().decode(bytes.subarray(offset, space))
    if (!/^[0-9]{1,9}$/u.test(lengthText)) throw new TarStreamError("malformed", "PAX record length is not a number")
    const length = Number(lengthText)
    const end = offset + length
    if (length <= space - offset + 1 || end > bytes.byteLength || bytes[end - 1] !== 0x0a) {
      throw new TarStreamError("malformed", "PAX record length does not fit")
    }
    const record = bytes.subarray(space + 1, end - 1)
    const equals = record.indexOf(0x3d)
    if (equals < 0) throw new TarStreamError("malformed", "PAX record has no key")
    const key = new TextDecoder().decode(record.subarray(0, equals))
    const value = record.subarray(equals + 1)
    if (key === "path") {
      path = decodeName(value)
      pathInvalid = path === undefined
    } else if (key === "size") {
      const text = new TextDecoder().decode(value)
      if (!/^[0-9]{1,16}$/u.test(text) || !Number.isSafeInteger(Number(text))) throw new TarStreamError("malformed", "PAX size is not a number")
      size = Number(text)
    }
    offset = end
  }
  return { ...(path === undefined ? {} : { path }), ...(pathInvalid ? { pathInvalid: true as const } : {}), ...(size === undefined ? {} : { size }) }
}

function memberType(flag: number): TarMemberType {
  switch (String.fromCharCode(flag)) {
    case "\0":
    case "0":
    case "7":
      return "file"
    case "5":
      return "directory"
    case "2":
      return "symlink"
    case "1":
      return "hardlink"
    default:
      return "other"
  }
}

/**
 * Yields members one by one. Content of a regular file is read into memory only within `maxBodyBytes`; the rest is
 * skipped. Nothing is buffered between members: the caller handles one before taking the next, so memory holds the
 * content of one member at a time plus less than one chunk of source data.
 */
export async function* readTar(source: AsyncIterable<Uint8Array>, options: ReadTarOptions): AsyncGenerator<TarMember> {
  const reader = new BlockReader(source, options.maxTotalBytes)
  const maxMetadata = options.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES
  let index = 0
  let pending: { path?: string | undefined; pathInvalid?: boolean; size?: number } = {}
  const metadata = async (size: number): Promise<Uint8Array> => {
    if (size > maxMetadata) throw new TarStreamError("too_large", "tar metadata record is too large")
    const bytes = await reader.read(size)
    await reader.skip(padding(size))
    return bytes
  }
  let first = true
  for (;;) {
    const header = await reader.block()
    if (first && options.requireUstar === true && (header === undefined || !looksLikeTar(header))) {
      throw new TarStreamError("malformed", "not a tar archive")
    }
    first = false
    if (header === undefined || isZeroBlock(header)) return
    assertChecksum(header)
    const flag = header[156] ?? 0
    const headerSize = numeric(header, 124, 12)
    const kind = String.fromCharCode(flag)
    if (kind === "x") {
      const pax = parsePax(await metadata(headerSize))
      pending = {
        ...pending,
        ...(pax.path === undefined && pax.pathInvalid !== true ? {} : { path: pax.path, pathInvalid: pax.pathInvalid === true }),
        ...(pax.size === undefined ? {} : { size: pax.size }),
      }
      continue
    }
    if (kind === "g") {
      await metadata(headerSize)
      continue
    }
    if (kind === "L") {
      const bytes = await metadata(headerSize)
      const zero = bytes.indexOf(0)
      const name = decodeName(zero < 0 ? bytes : bytes.subarray(0, zero))
      pending = { ...pending, path: name, pathInvalid: name === undefined }
      continue
    }
    if (kind === "K") {
      await metadata(headerSize)
      continue
    }
    const size = pending.size ?? headerSize
    const magic = new TextDecoder().decode(header.subarray(257, 262))
    const prefix = magic === "ustar" ? field(header, 345, 155) : new Uint8Array(0)
    const name = field(header, 0, 100)
    let path: string | undefined
    if (pending.pathInvalid === true) path = undefined
    else if (pending.path !== undefined) path = pending.path
    else {
      const joined = prefix.byteLength === 0 ? name : Uint8Array.from([...prefix, 0x2f, ...name])
      path = decodeName(joined)
    }
    pending = {}
    const type = memberType(flag)
    // The size field of links and directories has no content; other types are skipped by their declared size.
    const dataSize = type === "symlink" || type === "hardlink" || type === "directory" ? 0 : size
    let body: Uint8Array | undefined
    if (type === "file" && dataSize <= options.maxBodyBytes) {
      body = await reader.read(dataSize)
    } else {
      await reader.skip(dataSize)
    }
    await reader.skip(padding(dataSize))
    yield { index, path, type, size: dataSize, body }
    index += 1
  }
}

/**
 * Checks the first two bytes: gzip (`1f 8b`) goes through streaming zlib decompression, anything else passes through.
 * Decompression is a Node stream that keeps only its own window in memory.
 * `bytesSeen` reports the compressed (source) byte count, which the caller uses to limit the archive size.
 */
export async function* maybeGunzip(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]()
  const head: Uint8Array[] = []
  let headBytes = 0
  while (headBytes < 2) {
    const next = await iterator.next()
    if (next.done === true) break
    head.push(next.value)
    headBytes += next.value.byteLength
  }
  const first = Buffer.concat(head)
  async function* rest(): AsyncGenerator<Uint8Array> {
    if (first.byteLength > 0) yield first
    for (;;) {
      const next = await iterator.next()
      if (next.done === true) return
      yield next.value
    }
  }
  if (first[0] !== 0x1f || first[1] !== 0x8b) {
    yield* rest()
    return
  }
  // Only `pipeline` forwards a source error to the decompression stream. `.pipe()` does not: a throwing source iterator
  // would raise an unhandled 'error' and exit the process.
  // Errors of the source itself (storage read failure, archive over the limit) are rethrown unchanged; the archive
  // counts as corrupt only when zlib says so.
  let sourceFailure: { readonly error: unknown } | undefined
  async function* watched(): AsyncGenerator<Uint8Array> {
    try {
      yield* rest()
    } catch (error) {
      sourceFailure = { error }
      throw error
    }
  }
  const gunzip = createGunzip()
  pipeline(Readable.from(watched()), gunzip, () => undefined)
  try {
    for await (const chunk of gunzip) {
      if (!(chunk instanceof Uint8Array)) throw new TarStreamError("malformed", "gzip stream produced a non-byte chunk")
      yield chunk
    }
  } catch (error) {
    if (sourceFailure !== undefined) throw sourceFailure.error
    if (error instanceof TarStreamError) throw error
    throw new TarStreamError("malformed", "gzip stream is corrupt")
  } finally {
    gunzip.destroy()
  }
}

/** Reports whether the block is tar: bytes 257 to 262 are `ustar`. `maybeGunzip` removes gzip first. */
export function looksLikeTar(firstBlock: Uint8Array): boolean {
  return new TextDecoder().decode(firstBlock.subarray(257, 262)) === "ustar"
}
