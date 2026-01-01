import { chunkIndexText, ftsDocument } from "@mirabase/lexical"

import { classifyFile } from "../adapters/parsers.js"
import { FRESH_TEXT_MAX_BYTES, type FreshText } from "../fresh-text/buffer.js"
import { decodeEditableText } from "./file-edits.js"

const BYTE_ORDER_MARK = "\uFEFF"

/**
 * Accepts only text of at most 64 KiB from the request body. Text is defined as for patches: `classifyFile` says text,
 * strict UTF-8, no NUL. Otherwise the result is `undefined` and the version waits for indexing. A blank file has
 * nothing to search and is not accepted either.
 *
 * Tokenization happens here, outside the transaction: `ftsDocument` is CPU work and must not hold the Space lock. The
 * title is indexed with the text, by the same rule as for chunks.
 */
export function freshTextOf(input: {
  readonly bytes: Uint8Array
  readonly fileName: string
  readonly mediaType: string
  readonly title: string
  readonly env: Readonly<Record<string, string | undefined>>
}): FreshText | undefined {
  if (input.bytes.byteLength > FRESH_TEXT_MAX_BYTES) return undefined
  if (classifyFile(input.fileName, input.mediaType, input.env) !== "text") return undefined
  const decoded = decodeEditableText(input.bytes)
  if (decoded === undefined || decoded.trim() === "") return undefined
  const text = decoded.startsWith(BYTE_ORDER_MARK) ? decoded.slice(BYTE_ORDER_MARK.length) : decoded
  return { text, document: ftsDocument(chunkIndexText(input.title, text)) }
}
