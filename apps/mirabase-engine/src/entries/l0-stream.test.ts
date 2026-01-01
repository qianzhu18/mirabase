import { appendFile, mkdtemp, rm, truncate } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"

import { afterEach, expect, test } from "vitest"

import { exactLengthL0Stream, L0Store } from "./l0.js"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function consume(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    chunks.push(next.value)
    length += next.value.byteLength
  }
  const joined = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return joined
}

async function storeWith(bytes: string): Promise<{ readonly root: string; readonly store: L0Store }> {
  const root = await mkdtemp(join(tmpdir(), "mirabase-l0-stream-"))
  roots.push(root)
  const store = new L0Store(root)
  await store.put("captures/original", bytes)
  return { root, store }
}

test("L0 request stream rejects truncation after the immutable length was resolved", async () => {
  const { root, store } = await storeWith("a".repeat(1024 * 1024))
  const opened = await store.streamBytes("captures/original", 2 * 1024 * 1024)
  await truncate(join(root, "captures/original"), 3)

  await expect(consume(opened.body)).rejects.toMatchObject({ code: "unavailable" })
})

test("L0 request stream rejects growth beyond the resolved immutable length", async () => {
  const { root, store } = await storeWith("a".repeat(1024 * 1024))
  const opened = await store.streamBytes("captures/original", 2 * 1024 * 1024)
  await appendFile(join(root, "captures/original"), "growth")

  await expect(consume(opened.body)).rejects.toMatchObject({ code: "unavailable" })
})

test("L0 request stream maps source read errors to typed unavailable", async () => {
  const source = new Readable({
    read() {
      this.destroy(new Error("disk read failed"))
    },
  })

  await expect(consume(exactLengthL0Stream(source, 1, 1024)))
    .rejects.toMatchObject({ code: "unavailable" })
})

test("cancelling an L0 request stream destroys its filesystem source", async () => {
  let destroyed = false
  const source = new Readable({
    read() {
      this.push(Buffer.from("a"))
    },
    destroy(error, callback) {
      destroyed = true
      callback(error)
    },
  })
  const reader = exactLengthL0Stream(source, 10, 1024).getReader()
  await reader.read()
  await reader.cancel("caller stopped")

  expect(destroyed).toBe(true)
})

test("aborting the request signal destroys an active L0 source", async () => {
  let destroyed = false
  let sent = false
  const source = new Readable({
    read() {
      if (sent) return
      sent = true
      this.push(Buffer.from("a"))
    },
    destroy(error, callback) {
      destroyed = true
      callback(error)
    },
  })
  const controller = new AbortController()
  const reader = exactLengthL0Stream(source, 10, 1024, controller.signal).getReader()
  await reader.read()

  controller.abort(new DOMException("request disconnected", "AbortError"))
  await Promise.resolve()
  const destroyedByAbort = destroyed
  if (!destroyed) await reader.cancel("test cleanup")

  expect(destroyedByAbort).toBe(true)
})

test("bounded L0 materialization rejects oversize before allocating file bytes", async () => {
  const { store } = await storeWith("123456789")

  await expect(store.getBytes("captures/original", 8))
    .rejects.toMatchObject({ code: "too_large" })
})
