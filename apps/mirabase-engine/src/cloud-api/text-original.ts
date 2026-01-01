import { classifyFile } from "../adapters/parsers.js"
import type { Engine } from "../engine.js"
import { readCaptureBytes, type CaptureOrigin } from "../entries/capture-origin.js"
import { L0ReadError } from "../entries/l0.js"
import { decodeEditableText } from "./file-edits.js"
import { ObjectStoreError } from "../object-store/errors.js"

/**
 * Reads an original as text: `classifyFile` says text, strict UTF-8, no NUL, and at most `maxBytes`. Branch diffs, text
 * views and version diffs share this check so they agree on what a text file is. Oversized originals are not read into
 * memory: both L0 and the object store cut off at `maxBytes`.
 */
export type TextOriginal =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "not_text" }
  | { readonly kind: "too_large" }

export async function readTextOriginal(
  engine: Engine,
  tenantId: string,
  origin: CaptureOrigin,
  file: { readonly fileName: string; readonly mediaType: string },
  maxBytes: number,
): Promise<TextOriginal> {
  if (classifyFile(file.fileName, file.mediaType, engine.env) !== "text") return { kind: "not_text" }
  let bytes: Uint8Array
  try {
    bytes = await readCaptureBytes(engine, tenantId, origin, maxBytes)
  } catch (error) {
    if (error instanceof L0ReadError && error.code === "too_large") return { kind: "too_large" }
    if (error instanceof ObjectStoreError && error.status === 413) return { kind: "too_large" }
    throw error
  }
  const text = decodeEditableText(bytes)
  return text === undefined ? { kind: "not_text" } : { kind: "text", text }
}
