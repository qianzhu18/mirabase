import { describe, expect, test } from "vitest"

import { chunkSpans } from "@mirabase/chunking"
import { chunkLocatorColumns } from "../src/index.js"

/** A long transcript that splits into several chunks: segments are contiguous and their times increase. */
function transcript(segmentCount: number): {
  readonly content: string
  readonly meta: Record<string, unknown>
} {
  const texts = Array.from({ length: segmentCount }, (_unused, index) =>
    `第${index + 1}段的转写内容。`.repeat(40),
  )
  let content = ""
  let bytes = 0
  const segments = texts.map((text, index) => {
    if (index > 0) {
      content += "\n"
      bytes += 1
    }
    const start = bytes
    content += text
    bytes += Buffer.byteLength(text, "utf8")
    return { id: `s${index + 1}`, start, end: bytes, start_ms: index * 5000, end_ms: (index + 1) * 5000 }
  })
  return { content, meta: { modality: "audio", audio_segments: { language: "zh-CN", segments } } }
}

describe("chunkLocatorColumns audio and video timeline", () => {
  test("each chunk gets the start_ms/end_ms of the segment its start falls in", () => {
    const { content, meta } = transcript(8)
    const spans = chunkSpans(content)
    const columns = chunkLocatorColumns(content, spans, meta)

    expect(columns.length).toBeGreaterThan(1)
    const timed = columns.filter((column) => column.startMs !== null)
    expect(timed.length).toBeGreaterThan(0)
    for (const column of timed) {
      expect(column.endMs).not.toBeNull()
      expect(column.endMs ?? 0).toBeGreaterThan(column.startMs ?? 0)
    }
    for (let index = 1; index < timed.length; index += 1) {
      expect(timed[index]?.startMs ?? 0).toBeGreaterThanOrEqual(timed[index - 1]?.startMs ?? 0)
    }
    expect(columns[0]?.startMs).toBe(0)
    expect(columns[0]?.endMs).toBe(5000)
  })

  test("a chunk that spans segments takes its endpoints from one real segment", () => {
    const { content, meta } = transcript(8)
    const spans = chunkSpans(content)
    const columns = chunkLocatorColumns(content, spans, meta)
    const segments = (meta["audio_segments"] as { segments: readonly { start_ms: number; end_ms: number }[] }).segments

    for (const column of columns) {
      if (column.startMs === null) continue
      const matched = segments.find(
        (segment) => segment.start_ms === column.startMs && segment.end_ms === column.endMs,
      )
      expect(matched).toBeDefined()
    }
  })

  test("fractional milliseconds round outward: start down, end up", () => {
    const text = "只有一段。".repeat(200)
    const meta = {
      modality: "audio",
      audio_segments: {
        segments: [
          { id: "s1", start: 0, end: Buffer.byteLength(text, "utf8"), start_ms: 1200.6, end_ms: 4800.2 },
        ],
      },
    }
    const columns = chunkLocatorColumns(text, chunkSpans(text), meta)

    expect(columns[0]?.startMs).toBe(1200)
    expect(columns[0]?.endMs).toBe(4801)
  })

  test("non-audio modality: audio_segments in meta does not set a timeline", () => {
    const text = "这是一份 PDF 的正文。".repeat(200)
    const columns = chunkLocatorColumns(text, chunkSpans(text), {
      modality: "pdf",
      audio_segments: { segments: [{ id: "s1", start: 0, end: 10, start_ms: 0, end_ms: 1000 }] },
    })

    expect(columns.every((column) => column.startMs === null && column.endMs === null)).toBe(true)
  })

  test("an invalid segment range voids all audio_segments and sets no timeline", () => {
    const text = "只有一段。".repeat(200)
    const columns = chunkLocatorColumns(text, chunkSpans(text), {
      modality: "audio",
      audio_segments: {
        segments: [{ id: "s1", start: 0, end: Buffer.byteLength(text, "utf8"), start_ms: 4000, end_ms: 4000 }],
      },
    })

    expect(columns.every((column) => column.startMs === null && column.endMs === null)).toBe(true)
  })
})
