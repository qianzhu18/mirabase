import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { sha256 } from "./common.js"
import { L0Store } from "../../entries/l0.js"
import { scanReadablePath } from "./files.js"
import type { ReadableBlobMetadata, ReadableBlobStore } from "./types.js"

const temporaryRoots: string[] = []

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mirabase-binary-import-"))
  temporaryRoots.push(root)
  return root
}

function l0BlobStore(l0: L0Store): ReadableBlobStore {
  return {
    async store(bytes: Uint8Array, metadata: ReadableBlobMetadata): Promise<string> {
      const fileId = metadata.sha256.slice(0, 32)
      await l0.put(`files/${fileId}`, bytes, {
        filename: metadata.filename,
        mime: metadata.mime,
        size: metadata.byte_size,
        sha256: metadata.sha256,
      })
      return fileId
    },
  }
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

test("reports a binary item error when no blob store is configured", async () => {
  // Given
  const root = await temporaryRoot()
  await writeFile(join(root, "scan.png"), Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x01]))

  // When
  const result = await scanReadablePath(root, { tier: "knowledge" })

  // Then
  expect(result.items).toEqual([
    expect.objectContaining({
      kind: "error",
      error_code: "blob_store_required",
      metadata: { source_path: "scan.png" },
    }),
  ])
  expect(result.items[0]).not.toHaveProperty("input")
})

test("pre-uploads the binary fixture to L0 before emitting a ready file item", async () => {
  // Given
  const fixtureRoot = join(import.meta.dirname, "../../../fixtures/imports/readable-v1/files")
  const l0 = new L0Store(await temporaryRoot())
  const bytes = await readFile(join(fixtureRoot, "sample.png"))

  // When
  const result = await scanReadablePath(fixtureRoot, {
    tier: "knowledge",
    blobStore: l0BlobStore(l0),
  })
  const item = result.items.find((candidate) => candidate.metadata?.["filename"] === "sample.png")

  // Then
  if (item?.kind !== "ready" || item.input.kind !== "file") throw new Error("binary fixture did not produce a ready file item")
  const contentHash = sha256(bytes)
  expect(item.input.file_id).toBe(contentHash.slice(0, 32))
  expect(item.content_hash).toBe(contentHash)
  expect(item.metadata).toMatchObject({
    filename: "sample.png",
    mime: "image/png",
    byte_size: bytes.byteLength,
    blob_sha256: contentHash,
  })
  expect(Array.from(await l0.getBytes(`files/${item.input.file_id}`))).toEqual(Array.from(bytes))
  expect(await l0.getMeta(`files/${item.input.file_id}`)).toMatchObject({ sha256: contentHash, mime: "image/png" })
})
