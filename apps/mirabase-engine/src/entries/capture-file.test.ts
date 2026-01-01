import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, open, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"

import { createEngine, type Engine } from "../engine.js"
import { withCaptureFile } from "./capture-file.js"
import type { ExternalObjectStore } from "./external-objects.js"

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp) }
})

const MIB = 1024 * 1024
const origin = { location: "object", objectRef: "lazy-video" } as const
const readObject = vi.fn<ExternalObjectStore["readObject"]>(async () => {
  throw new Error("streaming capture must not buffer the original through readObject")
})
const streamObject = vi.fn<NonNullable<ExternalObjectStore["streamObject"]>>()
let engine: Engine
let root: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mirabase-capture-test-"))
  engine = await createEngine({ dataDir: join(root, "db"), l0Dir: join(root, "l0"), env: {} }, {
    objects: {
      readObject,
      streamObject,
      async putObject() { throw new Error("unexpected object write") },
      async deleteObject() {},
    },
  })
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  streamObject.mockReset()
})

afterEach(async () => {
  expect(readObject).not.toHaveBeenCalled()
  const created = vi.mocked(mkdtemp).mock.calls.map((call, index) => ({ call, result: vi.mocked(mkdtemp).mock.results[index] }))
    .filter(({ call }) => typeof call[0] === "string" && call[0].endsWith("/mirabase-capture-"))
  for (const { result } of created) expect(existsSync(await result?.value)).toBe(false)
})

afterAll(async () => {
  await engine.db.close()
  await rm(root, { recursive: true, force: true })
})

function lazyOriginal(chunks: number, advertisedLength = chunks * MIB, failAt?: number) {
  // Reuse one bounded provider chunk; neither the fixture nor production gets a full-body array.
  const chunk = Uint8Array.from({ length: MIB }, (_, index) => index % 251)
  const hash = createHash("sha256")
  const cancel = vi.fn()
  let emitted = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (emitted === failAt) {
        controller.error(new Error("provider failed midstream"))
        return
      }
      if (emitted === chunks) {
        controller.close()
        return
      }
      emitted += 1
      hash.update(chunk)
      controller.enqueue(chunk)
    },
    cancel,
  }, { highWaterMark: 0 })
  streamObject.mockResolvedValue({ body, contentLength: advertisedLength })
  return { body, chunk, hash, cancel, emitted: () => emitted }
}

test("an original over 100 MiB is written in 1 MiB chunks, keeping a 64 KiB head window and hashing incrementally", async () => {
  const source = lazyOriginal(101)
  const total = 101 * MIB
  let downloadedPath = ""
  const result = await withCaptureFile(engine, "stream-tenant", origin, total, async (file) => {
    downloadedPath = file.path
    expect(file.byteLength).toBe(total)
    expect((await stat(file.path)).size).toBe(total)
    expect(file.header).toEqual(source.chunk.subarray(0, 64 * 1024))
    expect(file.contentHash).toBe(source.hash.digest("hex"))
    const diskHash = createHash("sha256")
    const handle = await open(file.path, "r")
    const buffer = Buffer.alloc(64 * 1024)
    let bytes = 0
    try {
      for (;;) {
        const { bytesRead } = await handle.read(buffer)
        if (bytesRead === 0) break
        diskHash.update(buffer.subarray(0, bytesRead))
        bytes += bytesRead
      }
    } finally {
      await handle.close()
    }
    expect(bytes).toBe(total)
    expect(diskHash.digest("hex")).toBe(file.contentHash)
    return "processed"
  })
  expect(result).toBe("processed")
  expect(source.emitted()).toBe(101)
  expect(streamObject).toHaveBeenCalledWith({ tenantId: "stream-tenant", objectRef: origin.objectRef })
  expect(existsSync(downloadedPath)).toBe(false)
  expect(source.body.locked).toBe(false)
})

test("deletes the complete temporary original when the processing callback fails", async () => {
  const source = lazyOriginal(1)
  let downloadedPath = ""
  await expect(withCaptureFile(engine, engine.tenant, origin, MIB, async (file) => {
    downloadedPath = file.path
    expect(existsSync(file.path)).toBe(true)
    throw new Error("transcription failed")
  })).rejects.toThrow("transcription failed")
  expect(existsSync(downloadedPath)).toBe(false)
  expect(source.body.locked).toBe(false)
})

test("deletes the partial temporary original and releases the stream reader when the provider fails midway", async () => {
  const source = lazyOriginal(3, 3 * MIB, 1)
  const use = vi.fn(async () => "unexpected")
  await expect(withCaptureFile(engine, engine.tenant, origin, 3 * MIB, use)).rejects.toThrow("provider failed midstream")
  expect(source.emitted()).toBe(1)
  expect(use).not.toHaveBeenCalled()
  expect(source.body.locked).toBe(false)
  expect(vi.mocked(mkdtemp)).toHaveBeenCalledTimes(1)
})

test("cancels the provider and deletes the partial temporary original once the stream exceeds the limit", async () => {
  const source = lazyOriginal(10, MIB)
  const use = vi.fn(async () => "unexpected")
  await expect(withCaptureFile(engine, engine.tenant, origin, MIB, use)).rejects.toThrow("document_too_large")
  expect(source.emitted()).toBe(2)
  expect(source.cancel).toHaveBeenCalledTimes(1)
  expect(source.body.locked).toBe(false)
  expect(use).not.toHaveBeenCalled()
  expect(vi.mocked(mkdtemp)).toHaveBeenCalledTimes(1)
})

test("a declared length over the limit cancels the provider without creating a temporary directory or reading the stream", async () => {
  const source = lazyOriginal(2)
  const use = vi.fn(async () => "unexpected")
  await expect(withCaptureFile(engine, engine.tenant, origin, MIB, use)).rejects.toThrow("document_too_large")
  expect(source.emitted()).toBe(0)
  expect(source.cancel).toHaveBeenCalledTimes(1)
  expect(source.body.locked).toBe(false)
  expect(use).not.toHaveBeenCalled()
  expect(vi.mocked(mkdtemp)).not.toHaveBeenCalled()
})

test("an L0 original also uses the bounded file stream and never the buffered read API", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  const key = await engine.l0.put("video-source", bytes)
  const getBytes = vi.spyOn(engine.l0, "getBytes").mockRejectedValue(new Error("must stream L0"))
  const streamBytes = vi.spyOn(engine.l0, "streamBytes")
  let downloadedPath = ""
  await withCaptureFile(engine, engine.tenant, { location: "l0", l0Path: key }, 4, async (file) => {
    downloadedPath = file.path
    expect(file.byteLength).toBe(4)
    expect(file.header).toEqual(bytes)
    expect(file.contentHash).toBe(createHash("sha256").update(bytes).digest("hex"))
    expect((await stat(file.path)).size).toBe(4)
  })
  expect(streamBytes).toHaveBeenCalledWith(key, 4, undefined)
  expect(getBytes).not.toHaveBeenCalled()
  expect(existsSync(downloadedPath)).toBe(false)
})
