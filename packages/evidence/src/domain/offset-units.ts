// Conversions between offset units at boundaries.
//
// The same text has three offset units in this repository, each fixed by a contract:
// - UTF-8 bytes: the wire `text-offset` / `text_range` (see `EvidenceLocatorSchema`), their source
//   `chunks.char_start/char_end` and the evidence location sets; the wire `dom-range` is also bytes, counted within one
//   element's text;
// - UTF-16 code units (JS string indices): chunk ranges (`ChunkSpan` in `@mirabase/chunking`),
//   `documents.meta.page_ranges`, and the `start` / `length` of highlights (the client's NSRange);
// - Unicode code points: window offsets of `mira.read` and the anchors of the citation resolver
//   (`processing/citation-resolver.ts`).
// Where they meet, conversion is explicit: UTF-16 to bytes when chunks are written (`byteOffsets` in
// `chunk-locators.ts`), bytes to UTF-16 in the backfill (`retrieval-index-backfill.ts`), and bytes to and from code
// points only here.
//
// The conversions here require well-formed UTF-16 (no lone surrogates). Text read from PostgreSQL always is. For a
// string with a lone surrogate, `Buffer.byteLength` counts it as the 3 bytes of U+FFFD while this code skips it
// together with the next code unit, so byte counts would disagree.

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function utf8Width(codePoint: number): number {
  if (codePoint < 0x80) return 1
  if (codePoint < 0x800) return 2
  return codePoint < 0x10000 ? 3 : 4
}

/**
 * Converts a UTF-8 byte offset to a code point offset. Returns undefined when the offset falls inside a character or
 * out of range.
 */
export function utf8ToCodePointOffset(content: string, byteOffset: number): number | undefined {
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) return undefined
  let bytes = 0
  let points = 0
  for (let index = 0; index < content.length; points += 1) {
    if (bytes === byteOffset) return points
    if (bytes > byteOffset) return undefined
    const code = content.codePointAt(index) ?? 0
    bytes += utf8Width(code)
    index += isHighSurrogate(content.charCodeAt(index)) && index + 1 < content.length ? 2 : 1
  }
  return bytes === byteOffset ? points : undefined
}

/** Converts a code point offset to a UTF-8 byte offset. Returns undefined when out of range. */
export function codePointToUtf8Offset(content: string, codePointOffset: number): number | undefined {
  if (!Number.isSafeInteger(codePointOffset) || codePointOffset < 0) return undefined
  let bytes = 0
  let points = 0
  for (let index = 0; index < content.length && points < codePointOffset; points += 1) {
    bytes += utf8Width(content.codePointAt(index) ?? 0)
    index += isHighSurrogate(content.charCodeAt(index)) && index + 1 < content.length ? 2 : 1
  }
  return points === codePointOffset ? bytes : undefined
}
