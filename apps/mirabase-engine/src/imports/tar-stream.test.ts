import { gzipSync } from "node:zlib"

import { describe, expect, test } from "vitest"

import { maybeGunzip, readTar, TarStreamError, type TarMember } from "./tar-stream.js"
import { TAR_END, tarFileHeader, tarPadding } from "./tar-writer.js"

// Streaming tar reader and writer. Archives are built in the tests: from the writer, and by hand for GNU long names and
// unusual type headers.

const MiB = 1024 * 1024
const OPTIONS = { maxBodyBytes: 16 * MiB, maxTotalBytes: 64 * MiB, requireUstar: true } as const

function archive(files: readonly { readonly path: string; readonly body: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = []
  files.forEach((file, ordinal) => {
    parts.push(tarFileHeader({ path: file.path, size: file.body.byteLength, mtime: 1_700_000_000, ordinal }), file.body, tarPadding(file.body.byteLength))
  })
  parts.push(TAR_END)
  return Buffer.concat(parts)
}

/** Feeds the bytes in chunks of `size`: the reader must not assume that a chunk ends on a 512-byte boundary. */
async function* chunks(bytes: Uint8Array, size = 777): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size) yield bytes.subarray(offset, Math.min(offset + size, bytes.byteLength))
}

async function collect(source: AsyncIterable<Uint8Array>, options: Parameters<typeof readTar>[1] = OPTIONS): Promise<TarMember[]> {
  const members: TarMember[] = []
  for await (const member of readTar(source, options)) members.push(member)
  return members
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value)

/** Builds a ustar header by hand; `type` is the type byte. The checksum is computed as specified. */
function rawHeader(name: string, type: string, size: number): Uint8Array {
  const header = new Uint8Array(512)
  header.set(text(name).subarray(0, 100), 0)
  header.set(text(size.toString(8).padStart(11, "0")), 124)
  header.fill(0x20, 148, 156)
  header.set(text(type), 156)
  header.set(text("ustar\u000000"), 257)
  let sum = 0
  for (const byte of header) sum += byte
  header.set(text(`${sum.toString(8).padStart(6, "0")}\u0000 `), 148)
  return header
}

describe("readTar", () => {
  test("an archive from the writer reads back unchanged: short names, PAX long names, UTF-8 names and empty files, numbered in order", async () => {
    const long = `files/${"深".repeat(40)}/${"a".repeat(120)}.md`
    const input = [
      { path: "manifest.json", body: text("{}") },
      { path: "files/a.md", body: text("alpha\n") },
      { path: long, body: text("long name") },
      { path: "files/中文/笔记.txt", body: text("你好") },
      { path: "files/empty", body: new Uint8Array(0) },
    ]
    const members = await collect(chunks(archive(input)))
    expect(members.map((member) => [member.index, member.path, member.type, member.size])).toEqual(
      input.map((file, index) => [index, file.path, "file", file.body.byteLength]),
    )
    expect(members.map((member) => new TextDecoder().decode(member.body))).toEqual(input.map((file) => new TextDecoder().decode(file.body)))
  })

  test("a member over the limit is not read into memory and only its size is reported; later members are still read", async () => {
    const big = new Uint8Array(3000).fill(7)
    const members = await collect(chunks(archive([{ path: "big.bin", body: big }, { path: "small.txt", body: text("s") }])), {
      ...OPTIONS, maxBodyBytes: 2048,
    })
    expect(members[0]).toMatchObject({ path: "big.bin", size: 3000, body: undefined })
    expect(new TextDecoder().decode(members[1]?.body)).toBe("s")
  })

  test("GNU long names, directories, symlinks, hard links and other types are all reported, and links have no content", async () => {
    const longName = `${"g".repeat(150)}.txt`
    const nameBytes = text(`${longName}\u0000`)
    const bytes = Buffer.concat([
      rawHeader("././@LongLink", "L", nameBytes.byteLength), nameBytes, tarPadding(nameBytes.byteLength),
      rawHeader("short", "0", 2), text("hi"), tarPadding(2),
      rawHeader("dir/", "5", 0),
      rawHeader("link", "2", 0),
      rawHeader("hard", "1", 0),
      rawHeader("fifo", "6", 0),
      TAR_END,
    ])
    const members = await collect(chunks(bytes, 100))
    expect(members.map((member) => [member.path, member.type])).toEqual([
      [longName, "file"], ["dir/", "directory"], ["link", "symlink"], ["hard", "hardlink"], ["fifo", "other"],
    ])
    expect(new TextDecoder().decode(members[0]?.body)).toBe("hi")
  })

  test("a name that is not valid UTF-8 gives an undefined path and the member is still reported", async () => {
    const header = rawHeader("x", "0", 1)
    header.set([0xff, 0xfe], 0)
    let sum = 0
    header.fill(0x20, 148, 156)
    for (const byte of header) sum += byte
    header.set(text(`${sum.toString(8).padStart(6, "0")}\u0000 `), 148)
    const members = await collect(chunks(Buffer.concat([header, text("z"), tarPadding(1), TAR_END])))
    expect(members[0]).toMatchObject({ path: undefined, type: "file", size: 1 })
  })

  test("truncation in a header or in content is truncated", async () => {
    const whole = archive([{ path: "a.txt", body: new Uint8Array(1000) }])
    await expect(collect(chunks(whole.subarray(0, 300)))).rejects.toMatchObject({ code: "truncated" })
    await expect(collect(chunks(whole.subarray(0, 512 + 600)))).rejects.toMatchObject({ code: "truncated" })
  })

  test("a bad checksum and non-tar input are malformed; a stream that ends after a single zero block is a valid end", async () => {
    const whole = archive([{ path: "a.txt", body: text("a") }])
    const broken = Uint8Array.from(whole)
    broken[10] = 0x41
    await expect(collect(chunks(broken))).rejects.toMatchObject({ code: "malformed" })
    await expect(collect(chunks(text("just some text that is not an archive at all".repeat(20))))).rejects.toBeInstanceOf(TarStreamError)
    const shortEnd = whole.subarray(0, whole.byteLength - 512)
    expect(await collect(chunks(shortEnd))).toHaveLength(1)
  })

  test("total extracted bytes over the limit are too_large, skipped members included", async () => {
    const big = new Uint8Array(5000)
    await expect(collect(chunks(archive([{ path: "a", body: big }])), { ...OPTIONS, maxBodyBytes: 10, maxTotalBytes: 4096 }))
      .rejects.toMatchObject({ code: "too_large" })
  })

  test("base-256 size field", async () => {
    const header = rawHeader("b.bin", "0", 0)
    header.fill(0, 124, 136)
    header[124] = 0x80
    header[135] = 3
    header.fill(0x20, 148, 156)
    let sum = 0
    for (const byte of header) sum += byte
    header.set(text(`${sum.toString(8).padStart(6, "0")}\u0000 `), 148)
    const members = await collect(chunks(Buffer.concat([header, text("abc"), tarPadding(3), TAR_END])))
    expect(members[0]).toMatchObject({ path: "b.bin", size: 3 })
    expect(new TextDecoder().decode(members[0]?.body)).toBe("abc")
  })
})

describe("maybeGunzip", () => {
  test("a gzipped tar is decompressed and read; non-gzip input passes through; bad gzip is malformed", async () => {
    const tar = archive([{ path: "files/a.md", body: text("zipped") }])
    const members = await collect(maybeGunzip(chunks(gzipSync(tar), 50)))
    expect(new TextDecoder().decode(members[0]?.body)).toBe("zipped")
    expect(await collect(maybeGunzip(chunks(tar)))).toHaveLength(1)
    const corrupt = Uint8Array.from(gzipSync(tar))
    corrupt.fill(0x55, 20, 60)
    await expect(collect(maybeGunzip(chunks(corrupt)))).rejects.toBeInstanceOf(TarStreamError)
  })
})

describe("gzip source fails midway", () => {
  const gzipped = gzipSync(archive([{ path: "a.md", body: text("hello") }]))

  async function* failingAfterHead(error: unknown): AsyncGenerator<Uint8Array> {
    yield gzipped.subarray(0, 8)
    throw error
  }

  /**
   * Collects the uncaught exceptions that reach the process during this run. `.pipe()` does not forward source errors,
   * so such an exception surfaces here and not on the promise under test.
   */
  async function uncaughtDuring(work: () => Promise<void>): Promise<readonly unknown[]> {
    const seen: unknown[] = []
    const listener = (error: unknown): void => { seen.push(error) }
    process.on("uncaughtException", listener)
    try {
      await work()
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      process.off("uncaughtException", listener)
    }
    return seen
  }

  test("a storage read failure is rethrown to the caller unchanged, with no uncaught exception", async () => {
    const failure = new Error("connection reset")
    const uncaught = await uncaughtDuring(async () => {
      await expect(collect(maybeGunzip(failingAfterHead(failure)))).rejects.toBe(failure)
    })
    expect(uncaught).toEqual([])
  })

  test("a TarStreamError from the source (over the limit) is not rewritten as a corrupt archive", async () => {
    const tooLarge = new TarStreamError("too_large", "archive is over the import limit")
    const uncaught = await uncaughtDuring(async () => {
      await expect(collect(maybeGunzip(failingAfterHead(tooLarge)))).rejects.toMatchObject({ code: "too_large" })
    })
    expect(uncaught).toEqual([])
  })

  test("only a failure of decompression itself is malformed", async () => {
    const corrupt = Buffer.from(gzipped)
    corrupt[2] = 0x07
    await expect(collect(maybeGunzip(chunks(corrupt, 7)))).rejects.toMatchObject({ code: "malformed" })
  })
})
