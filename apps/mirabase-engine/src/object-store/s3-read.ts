import { S3ServiceException } from "@aws-sdk/client-s3"

import { ObjectStoreError, objectStoreRequestFailed, uploadNotFound, uploadTooLarge } from "./errors.js"

/** Read and error classification helpers for `S3ObjectStore`: pure functions independent of connection and signing. */

/** Reads the object into memory; stops and aborts the provider request as soon as `maxBytes` is exceeded. */
export async function readBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  providerAbort: AbortController,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      const chunk = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
      if (length + chunk.byteLength > maxBytes) {
        const error = uploadTooLarge("object exceeds the configured read limit")
        providerAbort.abort(error)
        await reader.cancel(error)
        throw error
      }
      chunks.push(chunk)
      length += chunk.byteLength
    }
  } catch (error) {
    providerAbort.abort(error)
    if (error instanceof ObjectStoreError) throw error
    throw objectStoreRequestFailed(error)
  }
  const bytes = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export function parseContentRange(value: string | undefined): { readonly start: number; readonly end: number; readonly total: number } | undefined {
  const match = value === undefined ? null : /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(value)
  if (match === null) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total) || start > end || end >= total) {
    return undefined
  }
  return { start, end, total }
}

/**
 * No provider exception may leak. Names such as `NotFound` or `NoSuchKey` in the error envelope would reveal the
 * backend and carry status semantics that differ from this repository's.
 */
export function toObjectStoreError(error: unknown, objectRef: string): ObjectStoreError {
  if (isNotFound(error)) return uploadNotFound(objectRef)
  return objectStoreRequestFailed(error)
}

/**
 * Returns whether the outcome of a merge request is uncertain: the session is gone (404 NoSuchUpload, most likely
 * because an earlier attempt already merged), a provider 5xx, or no response at all (a transport error is not an
 * `S3ServiceException`).
 */
export function completionOutcomeUncertain(error: unknown): boolean {
  if (!(error instanceof S3ServiceException)) return true
  const status = error.$metadata.httpStatusCode
  return status === undefined || status === 404 || status >= 500
}

/**
 * Decides by HTTP status rather than exception name: HEAD has no response body, so the SDK cannot parse a modeled
 * `NotFound`.
 */
export function isNotFound(error: unknown): boolean {
  return error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404
}
