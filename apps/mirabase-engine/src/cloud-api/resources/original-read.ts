import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { L0ReadError } from "../../entries/l0.js"
import type { AuthContext } from "../../access/auth/index.js"
import { ObjectStoreError, type ObjectStore } from "../../object-store/index.js"
import { normalizeMediaType, originalByteLimit } from "../../object-store/validation.js"
import type { VisibleOriginalCapture } from "../../entries/entry-store.js"

/** Opens an immutable original. Shared by the `/v1` original route and the `/v2` Files read. */

export function originalNotFound(): EngineError {
  return new EngineError("not_found", 404, "Original not found", "version_id")
}

function originalTooLarge(): EngineError {
  return new EngineError("payload_too_large", 413, "Original exceeds the media size limit")
}

export function originalUnavailable(): EngineError {
  return new EngineError("original_unavailable", 503, "Original is temporarily unavailable")
}

export function safeOriginalMediaType(mediaType: string): string {
  try {
    return normalizeMediaType(mediaType)
  } catch {
    return "application/octet-stream"
  }
}

export function encodedOriginalFileName(fileName: string): string {
  const cleaned = fileName.replace(/[\u0000-\u001F\u007F-\u009F]/g, "").trim() || "original.bin"
  const encoded = encodeURIComponent(cleaned).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename*=UTF-8''${encoded}`
}

/**
 * Fetches the bytes from the object store. The two deployment modes differ: `/v1` uses the principal-scoped cloud port,
 * `/v2` the engine's narrow seam.
 */
export type OriginalObjectStream = (input: {
  readonly objectRef: string
  readonly signal: AbortSignal
  readonly range?: OriginalByteRange
}) => Promise<{
  readonly body: ReadableStream<Uint8Array>
  readonly contentLength: number
  readonly mediaType?: string | undefined
  readonly range?: OriginalByteRange | undefined
}>

export type OpenedOriginal = {
  readonly body: ReadableStream<Uint8Array>
  /** Length of the whole original. */
  readonly contentLength: number
  /**
   * When set, `body` already holds only this range (fetched by range from the object store); otherwise it is the whole
   * original.
   */
  readonly range?: OriginalByteRange
}

/**
 * `rangeOf` maps the total length to the byte range the caller wants. When the original is in the object store with a
 * recorded length, the range is computed before opening and fetched by range, so reading the tail of a multi-gigabyte
 * file does not pull the whole object. Otherwise (local L0, no recorded length, or a store that ignored the range) the
 * whole original is returned and `originalRangeBody` slices it.
 */
export async function openOriginal(
  engine: Engine,
  capture: VisibleOriginalCapture,
  signal: AbortSignal,
  streamObject: OriginalObjectStream,
  rangeOf?: (contentLength: number) => OriginalByteRange | undefined,
): Promise<OpenedOriginal> {
  const maxBytes = originalByteLimit(capture.fileName, capture.mediaType, engine.env)
  if (capture.declaredLength !== undefined && capture.declaredLength > maxBytes) {
    throw originalTooLarge()
  }
  const wanted = capture.origin.location === "object" && capture.declaredLength !== undefined
    ? rangeOf?.(capture.declaredLength)
    : undefined
  try {
    const opened: {
      readonly body: ReadableStream<Uint8Array>
      readonly contentLength: number
      readonly mediaType?: string | undefined
      readonly range?: OriginalByteRange | undefined
    } = capture.origin.location === "l0"
      ? await engine.l0.streamBytes(capture.origin.l0Path, maxBytes, signal)
      : await streamObject({ objectRef: capture.origin.objectRef, signal, ...(wanted === undefined ? {} : { range: wanted }) })
    if (opened.contentLength > maxBytes) {
      await opened.body.cancel("original exceeds media size limit")
      throw originalTooLarge()
    }
    if (capture.declaredLength !== undefined && opened.contentLength !== capture.declaredLength) {
      await opened.body.cancel("immutable original length mismatch")
      throw originalUnavailable()
    }
    if (capture.origin.location === "object" && opened.mediaType !== undefined) {
      const expected = safeOriginalMediaType(capture.mediaType)
      const actual = safeOriginalMediaType(opened.mediaType)
      if (expected !== "application/octet-stream" && actual !== expected) {
        await opened.body.cancel("immutable original media type mismatch")
        throw originalUnavailable()
      }
    }
    if (opened.range === undefined) return { body: opened.body, contentLength: opened.contentLength }
    // The length already matched the recorded value, so a returned range can only equal the requested one; anything
    // else is a wrong answer from the store.
    if (wanted === undefined || opened.range.start !== wanted.start || opened.range.end !== wanted.end) {
      await opened.body.cancel("original byte range mismatch")
      throw originalUnavailable()
    }
    return { body: opened.body, contentLength: opened.contentLength, range: wanted }
  } catch (error) {
    if (error instanceof EngineError) throw error
    if (error instanceof L0ReadError) {
      if (error.code === "not_found") throw originalNotFound()
      if (error.code === "too_large") throw originalTooLarge()
      throw originalUnavailable()
    }
    if (error instanceof ObjectStoreError) {
      if (error.status === 404) throw originalNotFound()
      if (error.status === 413) throw originalTooLarge()
      throw originalUnavailable()
    }
    throw originalUnavailable()
  }
}

export type OriginalByteRange = {
  readonly start: number
  readonly end: number
}

export function originalByteRange(value: string, contentLength: number): OriginalByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value)
  if (match === null || contentLength === 0) return undefined
  const startText = match[1]!
  const endText = match[2]!
  if (startText === "" && endText === "") return undefined
  if (startText === "") {
    const suffixLength = Number(endText)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return undefined
    return {
      start: Math.max(0, contentLength - suffixLength),
      end: contentLength - 1,
    }
  }
  const start = Number(startText)
  if (!Number.isSafeInteger(start) || start >= contentLength) return undefined
  if (endText === "") return { start, end: contentLength - 1 }
  const requestedEnd = Number(endText)
  if (
    !Number.isSafeInteger(requestedEnd)
    || start > requestedEnd
  ) {
    return undefined
  }
  return { start, end: Math.min(requestedEnd, contentLength - 1) }
}

export type RequestedByteRange =
  | { readonly kind: "range"; readonly range: OriginalByteRange }
  /** Unparseable or multi-range: `Range` may be ignored (RFC 9110 section 14.2) and the whole original is served. */
  | { readonly kind: "ignored" }
  | { readonly kind: "unsatisfiable" }

/**
 * `/v2` classification: 416 only for a syntactically valid single range that lies outside the file. `originalByteRange`
 * also treats an unparseable range as unsatisfiable, and that `/v1` behavior is frozen, so this is a separate function.
 */
export function classifyByteRange(value: string, contentLength: number): RequestedByteRange {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value)
  if (match === null) return { kind: "ignored" }
  const startText = match[1]!
  const endText = match[2]!
  if (startText === "" && endText === "") return { kind: "ignored" }
  if (startText === "") {
    const suffix = Number(endText)
    if (suffix === 0) return { kind: "unsatisfiable" }
    // An empty file has no bytes to slice; serve the whole (zero-byte) original.
    if (contentLength === 0) return { kind: "ignored" }
    return { kind: "range", range: { start: Math.max(0, contentLength - suffix), end: contentLength - 1 } }
  }
  const start = Number(startText)
  // A start too large to be represented exactly is still outside the file.
  if (start >= contentLength) return { kind: "unsatisfiable" }
  if (endText === "") return { kind: "range", range: { start, end: contentLength - 1 } }
  const requestedEnd = Number(endText)
  if (start > requestedEnd) return { kind: "ignored" }
  return { kind: "range", range: { start, end: Math.min(requestedEnd, contentLength - 1) } }
}

/**
 * Converts a `/v2` `Range` header into the `rangeOf` argument of `openOriginal`. A missing, unparseable or
 * unsatisfiable header yields the whole original; the response step classifies it.
 */
export function byteRangeOf(header: string | undefined): ((contentLength: number) => OriginalByteRange | undefined) | undefined {
  if (header === undefined) return undefined
  return (contentLength) => {
    const requested = classifyByteRange(header, contentLength)
    return requested.kind === "range" ? requested.range : undefined
  }
}

/** Returns the bytes to send for a range. Uses the store's ranged body as is, otherwise slices the whole original. */
export function originalRangeBody(opened: OpenedOriginal, range: OriginalByteRange): ReadableStream<Uint8Array> {
  if (opened.range === undefined) return rangedOriginalStream(opened.body, range)
  if (opened.range.start === range.start && opened.range.end === range.end) return opened.body
  void opened.body.cancel("original byte range mismatch").catch(() => undefined)
  throw originalUnavailable()
}

export function rangedOriginalStream(
  source: ReadableStream<Uint8Array>,
  range: OriginalByteRange,
): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  const expected = range.end - range.start + 1
  let sourceOffset = 0
  let emitted = 0
  let settled = false
  const release = async (reason: unknown): Promise<void> => {
    try {
      await reader.cancel(reason)
    } catch {
      // An errored provider stream is already terminal.
    }
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (settled) return
      try {
        while (emitted < expected) {
          const next = await reader.read()
          if (next.done) throw originalUnavailable()
          const bytes = next.value
          const chunkStart = sourceOffset
          const chunkEnd = sourceOffset + bytes.byteLength
          sourceOffset = chunkEnd
          if (chunkEnd <= range.start) continue
          const from = Math.max(0, range.start - chunkStart)
          const to = Math.min(bytes.byteLength, range.end + 1 - chunkStart)
          if (to > from) {
            const selected = bytes.subarray(from, to)
            emitted += selected.byteLength
            controller.enqueue(selected)
            if (emitted < expected) return
          }
        }
        settled = true
        await release("byte range complete")
        controller.close()
      } catch (error) {
        settled = true
        await release(error)
        controller.error(error)
      }
    },
    async cancel(reason) {
      settled = true
      await release(reason)
    },
  })
}

/**
 * Turns an opened original into 200, 206 (single range) or 416 using the frozen `/v1` rules (`originalByteRange`: an
 * unparseable Range is also 416). Shared by the `/v1` original route and the gateway's Agent original route.
 */
export async function originalResponse(
  opened: OpenedOriginal,
  capture: { readonly fileName: string; readonly mediaType: string },
  rangeHeader: string | undefined,
  cacheControl: string,
  requestId: string,
): Promise<Response> {
  const range = rangeHeader === undefined
    ? undefined
    : originalByteRange(rangeHeader, opened.contentLength)
  if (rangeHeader !== undefined && range === undefined) {
    await opened.body.cancel("unsatisfiable byte range")
    return new Response(null, {
      status: 416,
      headers: {
        "accept-ranges": "bytes",
        "cache-control": cacheControl,
        "content-range": `bytes */${opened.contentLength}`,
        "x-content-type-options": "nosniff",
        "x-request-id": requestId,
      },
    })
  }
  const contentLength = range === undefined
    ? opened.contentLength
    : range.end - range.start + 1
  return new Response(range === undefined ? opened.body : originalRangeBody(opened, range), {
    status: range === undefined ? 200 : 206,
    headers: {
      "accept-ranges": "bytes",
      "cache-control": cacheControl,
      "content-disposition": encodedOriginalFileName(capture.fileName),
      "content-length": String(contentLength),
      ...(range === undefined
        ? {}
        : { "content-range": `bytes ${range.start}-${range.end}/${opened.contentLength}` }),
      "content-type": safeOriginalMediaType(capture.mediaType),
      "x-content-type-options": "nosniff",
      "x-request-id": requestId,
    },
  })
}

/** Object fetch for `/v1` and `/internal`: the principal-scoped cloud object store port. */
export function principalObjectStream(
  objects: ObjectStore,
  auth: Pick<AuthContext, "tenant_id" | "principal_id">,
): OriginalObjectStream {
  return ({ objectRef, signal, range }) => objects.streamObject({
    tenantId: auth.tenant_id, principalId: auth.principal_id, objectRef, signal, ...(range === undefined ? {} : { range }),
  })
}
