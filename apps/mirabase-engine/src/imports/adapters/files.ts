import { lstat, readFile, readdir } from "node:fs/promises"
import { basename, extname, relative, resolve, sep } from "node:path"

import { errorItem, sha256, stableExternalId } from "./common.js"
import type {
  ImportAdapterBatch,
  ImportAdapterItem,
  ImportTier,
  ReadableBlobStore,
} from "./types.js"

const DEFAULT_MAX_FILE_BYTES = 512 * 1024 * 1024
const TEXT_MIMES = new Set(["text/plain", "text/markdown", "text/html", "text/csv", "application/json"])

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".aac": "audio/aac",
  ".csv": "text/csv",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".html": "text/html",
  ".htm": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".m4a": "audio/mp4",
  ".markdown": "text/markdown",
  ".md": "text/markdown",
  ".mp3": "audio/mpeg",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webp": "image/webp",
}

export type ScanReadablePathOptions = {
  readonly tier: ImportTier
  readonly maxFileBytes?: number
  readonly blobStore?: ReadableBlobStore
}

function portableRelative(root: string, path: string): string {
  const value = relative(root, path)
  return (value === "" ? basename(path) : value).split(sep).join("/")
}

/**
 * Infers the media type from the file extension, or `application/octet-stream` when unknown. The `/v2` import uses it
 * too.
 */
export function mimeFor(filename: string): string {
  return MIME_BY_EXTENSION[extname(filename).toLowerCase()] ?? "application/octet-stream"
}

async function fileItem(
  path: string,
  sourcePath: string,
  tier: ImportTier,
  blobStore: ReadableBlobStore | undefined,
): Promise<ImportAdapterItem> {
  const bytes = await readFile(path)
  const contentHash = sha256(bytes)
  const filename = basename(path)
  const mime = mimeFor(filename)
  const metadata = {
    relative_path: sourcePath,
    filename,
    mime,
    byte_size: bytes.byteLength,
    blob_sha256: contentHash,
  }
  if (!TEXT_MIMES.has(mime)) {
    if (blobStore === undefined) {
      return errorItem({
        sourceKind: "file",
        sourcePath,
        tier,
        code: "blob_store_required",
        message: `binary file requires a blob store before import: ${sourcePath}`,
      })
    }
    let fileId: string
    try {
      fileId = await blobStore.store(bytes, {
        filename,
        mime,
        byte_size: bytes.byteLength,
        sha256: contentHash,
      })
    } catch (cause) {
      if (cause instanceof Error) {
        return errorItem({
          sourceKind: "file",
          sourcePath,
          tier,
          code: "blob_store_failed",
          message: `binary file pre-upload failed: ${cause.message}`,
        })
      }
      throw cause
    }
    if (typeof fileId !== "string" || fileId.trim() === "") {
      return errorItem({
        sourceKind: "file",
        sourcePath,
        tier,
        code: "blob_store_invalid_ref",
        message: `binary file pre-upload returned an empty file id: ${sourcePath}`,
      })
    }
    const normalizedFileId = fileId.trim()
    return {
      kind: "ready",
      external_id: stableExternalId("file", sourcePath),
      content_hash: contentHash,
      tier,
      input: { kind: "file", file_id: normalizedFileId },
      metadata,
    }
  }
  return {
    kind: "ready",
    external_id: stableExternalId("file", sourcePath),
    content_hash: contentHash,
    tier,
    input: { kind: "content", content: new TextDecoder("utf-8", { fatal: false }).decode(bytes) },
    metadata,
  }
}

export async function scanReadablePath(
  inputPath: string,
  options: ScanReadablePathOptions,
): Promise<ImportAdapterBatch> {
  const rootPath = resolve(inputPath)
  const root = (await lstat(rootPath)).isDirectory() ? rootPath : resolve(rootPath, "..")
  const maximum = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const items: ImportAdapterItem[] = []

  async function visit(path: string): Promise<void> {
    const sourcePath = portableRelative(root, path)
    const status = await lstat(path)
    if (status.isSymbolicLink()) {
      items.push(errorItem({ sourceKind: "file", sourcePath, tier: options.tier, code: "symlink", message: `symbolic link is not imported: ${sourcePath}` }))
      return
    }
    if (status.isDirectory()) {
      const children = await readdir(path)
      children.sort((left, right) => left.localeCompare(right))
      for (const child of children) await visit(resolve(path, child))
      return
    }
    if (!status.isFile()) {
      items.push(errorItem({ sourceKind: "file", sourcePath, tier: options.tier, code: "unsupported", message: `unsupported filesystem object: ${sourcePath}` }))
      return
    }
    if (status.size > maximum) {
      items.push(errorItem({ sourceKind: "file", sourcePath, tier: options.tier, code: "too_large", message: `file exceeds ${maximum} bytes: ${sourcePath}` }))
      return
    }
    try {
      items.push(await fileItem(path, sourcePath, options.tier, options.blobStore))
    } catch (cause) {
      if (cause instanceof Error) {
        items.push(errorItem({ sourceKind: "file", sourcePath, tier: options.tier, code: "unreadable", message: cause.message }))
        return
      }
      throw cause
    }
  }

  await visit(rootPath)
  return { source_kind: "file", items }
}
