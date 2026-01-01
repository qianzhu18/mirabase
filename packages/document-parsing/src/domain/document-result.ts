import type { FilePayload, ParsedDocument } from './document.js'
import { PermanentProcessingError } from './permanent.js'

/**
 * The size limit is a fact of the input, so the error is permanent. The machine prefix `document_too_large:` maps to
 * the same `error_code` as the chunk-count limit of the index stage.
 */
export function assertWithinSize(file: FilePayload, limit: number, kind: string): void {
  if (file.bytes.byteLength <= limit) return
  const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`
  throw new PermanentProcessingError(
    `document_too_large: ${kind} ${file.filename} is ${mb(file.bytes.byteLength)}; the limit is ${mb(limit)}`,
  )
}

export function noRecallableDocument(
  file: FilePayload,
  modality: string,
  downgrades: readonly string[],
): ParsedDocument {
  return {
    content: "",
    format: "text",
    meta: {
      filename: file.filename,
      modality,
      outcome: "no_recallable_content",
      downgrades,
    },
    noRecallableContent: downgrades.join("; "),
  }
}

/** A 0-byte file stays 0 bytes on any rerun: this is no recallable content, not an empty-output failure. */
export function emptyFileDocument(file: FilePayload, modality: string): ParsedDocument {
  return noRecallableDocument(file, modality, [`${file.filename} is a 0-byte file; nothing to extract`])
}

