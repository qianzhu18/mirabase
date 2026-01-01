/**
 * Tar writer for export. It emits regular files only, with ustar headers. A name that does not fit in ustar or is not
 * pure ASCII gets a preceding PAX `x` header with `path` (UTF-8) and an ASCII-only placeholder name in the ustar
 * header, so old implementations can still extract it. Sizes over 8 GiB also use PAX.
 * It produces bytes and does no I/O: the caller writes `fileHeader`, the content and `padding` in order, then
 * `TAR_END`.
 */
const BLOCK = 512

/** End of archive: two all-zero blocks. */
export const TAR_END = new Uint8Array(BLOCK * 2)

const encoder = new TextEncoder()

/** Returns the zeros that pad the content to a block boundary. */
export function tarPadding(size: number): Uint8Array {
  return new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK)
}

function writeString(header: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = encoder.encode(value)
  header.set(bytes.subarray(0, length), offset)
}

/** Writes octal, zero-padded on the left, with a trailing NUL. */
function writeOctal(header: Uint8Array, offset: number, length: number, value: number): void {
  writeString(header, offset, length - 1, value.toString(8).padStart(length - 1, "0"))
}

const USTAR_MAX_SIZE = 0o77777777777

function isPlainAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/u.test(value)
}

function ustarHeader(input: { readonly name: string; readonly size: number; readonly mtime: number; readonly type: string }): Uint8Array {
  const header = new Uint8Array(BLOCK)
  writeString(header, 0, 100, input.name)
  writeOctal(header, 100, 8, 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, Math.min(input.size, USTAR_MAX_SIZE))
  writeOctal(header, 136, 12, input.mtime)
  header.fill(0x20, 148, 156)
  writeString(header, 156, 1, input.type)
  writeString(header, 257, 6, "ustar")
  header[262] = 0
  writeString(header, 263, 2, "00")
  let sum = 0
  for (const byte of header) sum += byte
  writeString(header, 148, 7, sum.toString(8).padStart(6, "0") + "\0")
  header[155] = 0x20
  return header
}

/** Builds one PAX record. The length includes itself, so its digit count is computed twice. */
function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`
  const bodyBytes = encoder.encode(body).byteLength
  let length = bodyBytes + 1
  while (String(length).length + bodyBytes !== length) length = String(length).length + bodyBytes
  return encoder.encode(`${String(length)}${body}`)
}

/**
 * Returns the header of one regular file, possibly a PAX header followed by a ustar header. `path` is the relative path
 * in the archive and does not start with `/`. `ordinal` only gives the PAX header and the placeholder a unique ASCII
 * name.
 */
export function tarFileHeader(input: { readonly path: string; readonly size: number; readonly mtime: number; readonly ordinal: number }): Uint8Array {
  const pathBytes = encoder.encode(input.path).byteLength
  const needsPax = pathBytes > 100 || !isPlainAscii(input.path) || input.size > USTAR_MAX_SIZE
  if (!needsPax) return ustarHeader({ name: input.path, size: input.size, mtime: input.mtime, type: "0" })
  const records = [paxRecord("path", input.path), ...(input.size > USTAR_MAX_SIZE ? [paxRecord("size", String(input.size))] : [])]
  const pax = new Uint8Array(records.reduce((total, record) => total + record.byteLength, 0))
  let offset = 0
  for (const record of records) {
    pax.set(record, offset)
    offset += record.byteLength
  }
  const placeholder = `PaxHeaders/${String(input.ordinal)}`
  return Uint8Array.from([
    ...ustarHeader({ name: placeholder, size: pax.byteLength, mtime: input.mtime, type: "x" }),
    ...pax,
    ...tarPadding(pax.byteLength),
    ...ustarHeader({ name: `files/${String(input.ordinal)}`, size: input.size, mtime: input.mtime, type: "0" }),
  ])
}
