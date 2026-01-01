import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "vitest"

import { L0Store, storeBlobBytes, verifyBlobBytes } from "./l0.js"

// L0 is the immutable original layer. A truncated file left on its final key by a crash would be treated as valid
// content, and the write-once check for content-addressed blobs would never repair it. These tests assert crash
// semantics: a visible key is complete, and a damaged blob can be detected and repaired.

let root: string
let l0: L0Store

// Large enough not to finish in one write: a small body may complete within one event loop tick and leave nothing to
// observe.
const LARGE_BODY_BYTES = 16 * 1024 * 1024

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mirabase-l0-durability-"))
  l0 = new L0Store(root)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

test("a key becomes visible only when its content is complete, and has() does not see the temporary file", async () => {
  const body = new Uint8Array(LARGE_BODY_BYTES).fill(7)
  const key = "files/durable-write"

  // Polls the key on every event loop turn to catch its first appearance. One statSync answers both existence and size,
  // leaving no gap for the file to grow.
  const pending = l0.put(key, body)
  let sizeWhenFirstVisible: number | undefined
  let polls = 0
  while (sizeWhenFirstVisible === undefined) {
    sizeWhenFirstVisible = l0.byteLength(key)
    polls += 1
    await new Promise((resolve) => setImmediate(resolve))
  }
  await pending

  // An in-place writeFile would show the final key at 0 bytes first, and a partial size would be caught here.
  expect(sizeWhenFirstVisible).toBe(LARGE_BODY_BYTES)
  expect(polls).toBeGreaterThan(1)
  expect((await l0.getBytes(key)).byteLength).toBe(LARGE_BODY_BYTES)
})

test("a successful write leaves no temporary file behind", async () => {
  await l0.put("files/clean", new TextEncoder().encode("完整内容"), { mime: "text/plain" })
  const entries = readdirSync(join(root, "files"))
  expect(entries.filter((name) => name.startsWith(".tmp-"))).toEqual([])
  expect(entries.toSorted()).toEqual(["clean", "clean.meta.json"])
})

test("a truncated blob is repaired by the next write of the same content", async () => {
  // A truncated blob as left by a crash mid-write: the final key exists and has() is true.
  const bytes = new TextEncoder().encode("完整的图片字节".repeat(64))
  const ref = await storeBlobBytes(l0, bytes, "image/png")
  const key = `files/${ref}`
  writeFileSync(join(root, key), Buffer.from(bytes).subarray(0, 10))
  expect(l0.has(key)).toBe(true)
  expect(await verifyBlobBytes(l0, ref)).toBe(false)

  const again = await storeBlobBytes(l0, bytes, "image/png")

  expect(again).toBe(ref)
  expect(await verifyBlobBytes(l0, ref)).toBe(true)
  // getBytes returns a Buffer; convert it to Uint8Array so the comparison is by bytes, not by constructor.
  expect(new Uint8Array(await l0.getBytes(key))).toEqual(bytes)
})

test("verifyBlobBytes detects a blob of equal length with corrupted content", async () => {
  const bytes = new TextEncoder().encode("内容寻址的字节")
  const ref = await storeBlobBytes(l0, bytes, "application/octet-stream")
  expect(await verifyBlobBytes(l0, ref)).toBe(true)
  const corrupted = new Uint8Array(bytes)
  corrupted[0] = (corrupted[0] ?? 0) ^ 0xff

  writeFileSync(join(root, `files/${ref}`), Buffer.from(corrupted))

  // The length check cannot detect this; only the full verification does.
  expect(l0.byteLength(`files/${ref}`)).toBe(bytes.byteLength)
  expect(await verifyBlobBytes(l0, ref)).toBe(false)
  expect(await verifyBlobBytes(l0, "0".repeat(32))).toBe(false)
})
