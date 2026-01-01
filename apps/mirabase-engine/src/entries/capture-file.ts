import { createHash } from "node:crypto"
import { mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PermanentProcessingError } from "@mirabase/document-parsing"

import type { Engine } from "../engine.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import type { CaptureOrigin } from "./capture-origin.js"
import { requireExternalObjects } from "./external-objects.js"

export type CaptureFile = {
  readonly path: string
  readonly byteLength: number
  readonly header: Uint8Array
  readonly contentHash: string
}

/** Stream an original to the existing OS temp directory, with a hard disk budget and backpressure.
 * Only a 64 KiB sniffing window and one provider chunk are retained in memory. The caller and all
 * failure paths share ownership of the temp directory through this callback's finally block.
 */
export async function withCaptureFile<T>(
  engine: Engine,
  tenant: string,
  origin: CaptureOrigin,
  maxBytes: number,
  use: (file: CaptureFile) => Promise<T>,
): Promise<T> {
  const signal = currentJobSignal()
  const opened = origin.location === "l0"
    ? await engine.l0.streamBytes(origin.l0Path, maxBytes, signal)
    : await (() => {
      const objects = requireExternalObjects(engine)
      if (objects.streamObject === undefined) throw new Error("object_store_unavailable: streaming original reader is required")
      return objects.streamObject({ tenantId: tenant, objectRef: origin.objectRef, ...(signal === undefined ? {} : { signal }) })
    })()
  const reader = opened.body.getReader()
  let directory: string | undefined
  try {
    if (!Number.isSafeInteger(opened.contentLength) || opened.contentLength < 0) throw new Error("original content length is invalid")
    if (opened.contentLength > maxBytes) throw tooLarge(maxBytes)
    directory = await mkdtemp(join(tmpdir(), "mirabase-capture-"))
    const path = join(directory, "input")
    const handle = await open(path, "wx", 0o600)
    const hash = createHash("sha256")
    const header = new Uint8Array(Math.min(64 * 1024, opened.contentLength))
    let length = 0
    try {
      for (;;) {
        signal?.throwIfAborted()
        const next = await reader.read()
        if (next.done) break
        if (length + next.value.byteLength > maxBytes) throw tooLarge(maxBytes)
        if (length + next.value.byteLength > opened.contentLength) throw new Error("original length changed while streaming")
        if (length < header.length) header.set(next.value.subarray(0, header.length - length), length)
        length += next.value.byteLength
        hash.update(next.value)
        await handle.writeFile(next.value)
      }
      if (length !== opened.contentLength) throw new Error("original length changed while streaming")
    } finally {
      await handle.close()
    }
    signal?.throwIfAborted()
    return await use({ path, byteLength: length, header, contentHash: hash.digest("hex") })
  } finally {
    try {
      await reader.cancel().catch(() => undefined)
    } finally {
      reader.releaseLock()
      if (directory !== undefined) await rm(directory, { recursive: true, force: true })
    }
  }
}

function tooLarge(maxBytes: number): PermanentProcessingError {
  return new PermanentProcessingError(`document_too_large: original exceeds ${maxBytes} bytes`)
}
