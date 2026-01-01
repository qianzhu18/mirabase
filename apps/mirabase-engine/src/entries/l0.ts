import { createHash, randomUUID } from "node:crypto"
import { existsSync, statSync } from "node:fs"
import { mkdir, open, readFile, rename, rm } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import { Readable } from "node:stream"

// L0 capture layer: originals persisted as-is on the filesystem behind an
// S3-shaped interface (put/get/delete by key). Swapping to real S3 later is
// an adapter change; callers only hold opaque keys.

export type L0Meta = Record<string, unknown>

export class L0ReadError extends Error {
  override readonly name = "L0ReadError"

  constructor(readonly code: "not_found" | "too_large" | "unavailable", message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
  }
}

/**
 * Turn a filesystem stream into an exact-length request body without buffering it.
 * The length is the immutable value resolved from the already-open file handle: EOF before
 * that boundary or bytes beyond it are corruption, not a successful partial response.
 */
export function exactLengthL0Stream(
  source: Readable,
  contentLength: number,
  maxBytes: number,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = (Readable.toWeb(source) as ReadableStream<Uint8Array>).getReader()
  let streamed = 0
  let settled = false
  let releasePromise: Promise<void> | undefined
  let abortListener: (() => void) | undefined

  const detachAbort = (): void => {
    if (abortListener !== undefined) signal?.removeEventListener("abort", abortListener)
    abortListener = undefined
  }

  const release = async (reason: unknown): Promise<void> => {
    releasePromise ??= (async () => {
      try {
        await reader.cancel(reason)
      } catch {
        // An errored reader is already terminal; destroying the Node source below is the
        // remaining cleanup action and the caller receives our stable typed error.
      }
      if (!source.destroyed) source.destroy()
    })()
    await releasePromise
  }

  const unavailable = (message: string, cause?: unknown): L0ReadError =>
    new L0ReadError("unavailable", message, cause)

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal === undefined) return
      abortListener = () => {
        const reason = signal.reason instanceof Error
          ? signal.reason
          : new DOMException("request aborted", "AbortError")
        void release(reason).then(() => {
          if (settled) return
          settled = true
          detachAbort()
          controller.error(reason)
        })
      }
      signal.addEventListener("abort", abortListener, { once: true })
      if (signal.aborted) abortListener()
    },
    async pull(controller) {
      if (settled) return
      try {
        const next = await reader.read()
        if (signal?.aborted) {
          const reason = signal.reason instanceof Error
            ? signal.reason
            : new DOMException("request aborted", "AbortError")
          await release(reason)
          if (!settled) {
            settled = true
            detachAbort()
            controller.error(reason)
          }
          return
        }
        if (next.done) {
          if (streamed !== contentLength) {
            const error = unavailable("local original length changed while streaming")
            await release(error)
            if (!settled) {
              settled = true
              detachAbort()
              controller.error(error)
            }
            return
          }
          settled = true
          detachAbort()
          controller.close()
          return
        }
        const bytes = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
        streamed += bytes.byteLength
        if (streamed > maxBytes) {
          const error = new L0ReadError("too_large", "local original exceeds the configured read limit")
          await release(error)
          if (!settled) {
            settled = true
            detachAbort()
            controller.error(error)
          }
          return
        }
        if (streamed > contentLength) {
          const error = unavailable("local original length changed while streaming")
          await release(error)
          if (!settled) {
            settled = true
            detachAbort()
            controller.error(error)
          }
          return
        }
        controller.enqueue(bytes)
      } catch (cause) {
        const error = cause instanceof L0ReadError
          ? cause
          : unavailable("local original could not be streamed", cause)
        await release(error)
        if (!settled) {
          settled = true
          detachAbort()
          controller.error(error)
        }
      }
    },
    async cancel(reason) {
      settled = true
      detachAbort()
      await release(reason)
    },
  })
}

// Atomic, durable write. Writing straight to the final path could leave a truncated file on the final key after a
// crash, and has() would still return true. For a content-addressed blob the write-once skip would then trust the
// damaged blob forever.
//
// Order: temporary file, fsync the content, rename (atomic within a directory), fsync the parent directory (otherwise
// the rename itself may be lost on power failure).
async function writeDurable(path: string, body: Uint8Array | string): Promise<void> {
  const directory = dirname(path)
  // The temporary file must be in the target directory: a rename across file systems is not atomic.
  const temporary = join(directory, `.tmp-${randomUUID()}`)
  try {
    const handle = await open(temporary, "wx")
    try {
      await handle.writeFile(body)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  const directoryHandle = await open(directory, "r")
  try {
    await directoryHandle.sync()
  } finally {
    await directoryHandle.close()
  }
}

/**
 * Thrown for an invalid L0 key: outside the root, absolute, or containing NUL, a backslash or a `.`/`..` segment,
 * including encoded forms.
 */
export class L0KeyError extends Error {
  override readonly name = "L0KeyError"
}

function decodedForms(key: string): readonly string[] {
  const forms = [key]
  let current = key
  for (let round = 0; round < 3; round += 1) {
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      break
    }
    if (next === current) break
    forms.push(next)
    current = next
  }
  return forms
}

/**
 * Validates an L0 key, which is a path relative to the root (`files/<id>`, `captures/...`). The key and every decoded
 * form of it must not be absolute and must not contain NUL, a backslash or a `.` or `..` segment. The joined path must
 * also stay inside the root (`pathFor`).
 */
export function assertSafeL0Key(key: string): void {
  if (typeof key !== "string" || key === "" || key.length > 1024) throw new L0KeyError("invalid l0 key")
  for (const form of decodedForms(key)) {
    if (form.includes("\u0000") || form.includes("\\") || form.startsWith("/") || isAbsolute(form)) throw new L0KeyError("invalid l0 key")
    if (form.split("/").some((segment) => segment === "." || segment === "..")) throw new L0KeyError("invalid l0 key")
  }
}

export class L0Store {
  private readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  private pathFor(key: string): string {
    assertSafeL0Key(key)
    const path = resolve(this.root, key)
    if (!path.startsWith(`${this.root}${sep}`)) throw new L0KeyError("invalid l0 key")
    return path
  }

  async put(key: string, body: Uint8Array | string, meta?: L0Meta): Promise<string> {
    const path = this.pathFor(key)
    await mkdir(dirname(path), { recursive: true })
    // The meta file is written first: has() checks only the main file, so its meta must exist by the time the main file
    // appears.
    if (meta !== undefined) {
      await writeDurable(`${path}.meta.json`, JSON.stringify(meta, null, 2))
    }
    await writeDurable(path, body)
    return key
  }

  async getBytes(key: string, maxBytes?: number): Promise<Uint8Array> {
    if (maxBytes === undefined) return readFile(this.pathFor(key))
    const opened = await this.streamBytes(key, maxBytes)
    // Allocation happens only after streamBytes has statted the already-open file and proved
    // that its immutable length is within the caller's ceiling.
    const bytes = new Uint8Array(opened.contentLength)
    const reader = opened.body.getReader()
    let offset = 0
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      bytes.set(next.value, offset)
      offset += next.value.byteLength
    }
    return bytes
  }

  async getText(key: string): Promise<string> {
    return readFile(this.pathFor(key), "utf8")
  }

  /** Request-path original reader: filesystem backpressure and cancellation stay attached. */
  async streamBytes(
    key: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<{ readonly body: ReadableStream<Uint8Array>; readonly contentLength: number }> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new L0ReadError("unavailable", "invalid local read limit")
    }
    const path = this.pathFor(key)
    let handle
    try {
      handle = await open(path, "r")
      const stat = await handle.stat()
      if (stat.size > maxBytes) {
        await handle.close()
        throw new L0ReadError("too_large", "local original exceeds the configured read limit")
      }
      const nodeStream = handle.createReadStream({ autoClose: true })
      return {
        body: exactLengthL0Stream(nodeStream, stat.size, maxBytes, signal),
        contentLength: stat.size,
      }
    } catch (error) {
      if (error instanceof L0ReadError) throw error
      if (handle !== undefined) await handle.close().catch(() => undefined)
      const code = error !== null && typeof error === "object" && "code" in error ? error.code : undefined
      if (code === "ENOENT") throw new L0ReadError("not_found", "local original not found", error)
      throw new L0ReadError("unavailable", "local original could not be opened", error)
    }
  }

  async getMeta(key: string): Promise<L0Meta | undefined> {
    const path = `${this.pathFor(key)}.meta.json`
    if (!existsSync(path)) return undefined
    return JSON.parse(await readFile(path, "utf8")) as L0Meta
  }

  /** An invalid key counts as missing, so the read route returns 404 and not 500. */
  has(key: string): boolean {
    try {
      return existsSync(this.pathFor(key))
    } catch (error) {
      if (error instanceof L0KeyError) return false
      throw error
    }
  }

  /**
   * Returns the size of the main file in bytes, or undefined when missing. O(1); used as a lower bound integrity check.
   */
  byteLength(key: string): number | undefined {
    return statSync(this.pathFor(key), { throwIfNoEntry: false })?.size
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true })
    await rm(`${this.pathFor(key)}.meta.json`, { force: true })
  }
}

function blobRef(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 32)
}

// Stores a content-addressed blob (files/<first 32 hex digits of the sha256>). Uploads and snapshot image localization
// share the key rule, so the same image is deduplicated.
export async function storeBlobBytes(
  l0: L0Store,
  bytes: Uint8Array,
  mime: string,
  filename = "blob.bin",
): Promise<string> {
  const ref = blobRef(bytes)
  const key = `files/${ref}`
  // Write-once, but "exists" must mean "exists completely". A truncated file left by an older non-atomic write would
  // otherwise never be repaired, and every later write of the same content would point at it. The length is an O(1)
  // lower bound that catches truncation; full verification is `verifyBlobBytes`.
  if (l0.byteLength(key) !== bytes.byteLength) {
    await l0.put(key, bytes, {
      filename,
      mime,
      size: bytes.byteLength,
      uploaded_at: new Date().toISOString(),
    })
  }
  return ref
}

// Fully verifies a content-addressed blob: reads it back, rehashes it and compares with the ref in the key.
//
// Not part of the default `storeBlobBytes` path because rereading every upload is too expensive there.
export async function verifyBlobBytes(l0: L0Store, ref: string): Promise<boolean> {
  const key = `files/${ref}`
  if (!l0.has(key)) return false
  return blobRef(await l0.getBytes(key)) === ref
}
