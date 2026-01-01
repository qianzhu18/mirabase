import { createChunkLocatorResolver } from "@mirabase/evidence"
import type { ContextSource } from "./context-pack.js"

type Position = { utf16: number; bytes: number; points: number }
const segmenter = new Intl.Segmenter("und", { granularity: "sentence" })

/**
 * One index per finally authorized text. Sparse checkpoints avoid rescanning the text prefix for every candidate and
 * every packing attempt.
 */
export class ContextSourceIndex {
  readonly bytes: Buffer
  readonly sentences: readonly { start: number; end: number }[]
  readonly locate: ReturnType<typeof createChunkLocatorResolver>
  private readonly checkpoints: Position[] = [{ utf16: 0, bytes: 0, points: 0 }]

  constructor(private readonly source: ContextSource) {
    this.bytes = Buffer.from(source.content)
    let utf16 = 0, bytes = 0, points = 0
    for (const character of source.content) {
      // UTF-8 byte counts are computed from the code point and equal `Buffer.byteLength(character)`; a lone surrogate
      // encodes as U+FFFD, also 3 bytes. Calling that function per character is the slowest step on long documents.
      const code = character.codePointAt(0) ?? 0
      utf16 += character.length; bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4; points++
      if (utf16 - this.checkpoints.at(-1)!.utf16 >= 1024) this.checkpoints.push({ utf16, bytes, points })
    }
    this.sentences = [...segmenter.segment(source.content)].map((part) => ({
      start: part.index + part.segment.length - part.segment.trimStart().length,
      end: part.index + part.segment.trimEnd().length,
    }))
    this.locate = createChunkLocatorResolver(source.content, source.meta)
  }

  private checkpoint(value: number, field: "utf16" | "bytes"): Position {
    let lower = 0, upper = this.checkpoints.length - 1
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2)
      if (this.checkpoints[middle]![field] <= value) lower = middle
      else upper = middle - 1
    }
    return this.checkpoints[lower]!
  }

  utf16AtByte(value: number): number {
    const point = this.checkpoint(value, "bytes")
    return point.utf16 + this.bytes.subarray(point.bytes, value).toString("utf8").length
  }

  codePointAt(value: number): number {
    const point = this.checkpoint(value, "utf16")
    return point.points + [...this.source.content.slice(point.utf16, value)].length
  }
}

// The weak reference lives as long as this request's source object, so text and authorization snapshots are not reused
// across requests.
const indices = new WeakMap<ContextSource, ContextSourceIndex>()
export function contextSourceIndex(source: ContextSource): ContextSourceIndex {
  let index = indices.get(source)
  if (index === undefined) { index = new ContextSourceIndex(source); indices.set(source, index) }
  return index
}
