import { describe, expect, test } from "vitest"
import { assembleAudio, assembleOcr, audioSegmentsMeta, ocrRegionsMeta, toPagedBlock,
  createRecognitionReader, MAX_POSITIONAL_META_ENTRIES, type OcrLine, type RawAsr, type OutputValidator } from "../src/index.js"

const box = { x: 0, y: 0, width: 1, height: 1 }
const line = (text: string, order: number, page?: number): OcrLine => ({ text, order, box, rotation_degrees: 0, ...(page === undefined ? {} : { page }) })

describe("provider-independent positional assembly", () => {
  test("UTF-8 line offsets and UTF-16 page spans remain distinct", () => {
    const result = assembleOcr([{ kind: "lines", lines: [line("中😀", 0, 2), line("A", 0, 1)] }], { paged: true })
    expect(result.content).toBe("A\n中😀")
    expect(result.lines.map(({ start, end }) => [start, end])).toEqual([[0, 1], [2, 9]])
    expect(result.pageRanges).toEqual([{ page: 1, start: 0, end: 1 }, { page: 2, start: 2, end: 5 }])
    expect(result.lines[0]).not.toHaveProperty("confidence")
  })
  test("ties remain stable and separators belong to no region", () => {
    const result = assembleOcr([{ kind: "text", text: "前" }, { kind: "lines", lines: [line("乙", 1), line("甲", 1)] }], { paged: false })
    expect(result.content).toBe("前\n\n乙\n甲")
    expect(result.lines.map(({ start, end, page }) => [start, end, page])).toEqual([[5, 8, 1], [9, 12, 1]])
    expect(result.pageRanges).toEqual([])
  })
  test("PDF lines without a page or outside the slice are rejected", () => {
    expect(toPagedBlock([line("x", 0)], { from: 1, to: 2 }).kind).toBe("invalid")
    expect(toPagedBlock([line("x", 0, 3)], { from: 1, to: 2 }).kind).toBe("invalid")
    expect(toPagedBlock([line("x", 0, 2)], { from: 1, to: 2 }).kind).toBe("lines")
  })
  test("metadata truncates without losing text or original row count", () => {
    const count = MAX_POSITIONAL_META_ENTRIES + 1
    const result = assembleOcr([{ kind: "lines", lines: Array.from({ length: count }, (_, i) => line("x", i, 1)) }], { paged: true })
    expect(result.content.split("\n")).toHaveLength(count)
    expect(result.lines).toHaveLength(MAX_POSITIONAL_META_ENTRIES)
    expect(ocrRegionsMeta(result).truncated_from).toBe(count)
  })
  test("audio keeps Unicode byte spans, time and speaker without words in metadata", () => {
    const raw: RawAsr = { language: "zh", segments: [
      { id: "1", start_ms: 0, end_ms: 1.5, text: "中😀", words: [], speaker: "a" },
      { id: "2", start_ms: 1.5, end_ms: 3, text: "文", words: [] },
    ] }
    const result = assembleAudio(raw)
    expect(result.content).toBe("中😀\n文")
    expect(result.segments.map(({ start, end }) => [start, end])).toEqual([[0, 7], [8, 11]])
    expect(result.segments[0]).toMatchObject({ start_ms: 0, end_ms: 1.5, speaker: "a" })
    expect(audioSegmentsMeta(result)).toEqual({ language: "zh", segments: result.segments })
    expect(result.segments[0]).not.toHaveProperty("words")
  })
})

describe("long recordings", () => {
  test("more than MAX segments are merged into coarser spans, so the tail keeps its timecodes", () => {
    const count = MAX_POSITIONAL_META_ENTRIES * 2 + 501
    const raw: RawAsr = { segments: Array.from({ length: count }, (_, index) => ({
      id: `s${index}`, start_ms: index * 1000, end_ms: index * 1000 + 900, text: `第${index}句`, words: [], speaker: "a",
    })) }
    const result = assembleAudio(raw)
    expect(result.segments.length).toBeLessThanOrEqual(MAX_POSITIONAL_META_ENTRIES)
    expect(result.segments[0]).toMatchObject({ start: 0, start_ms: 0, speaker: "a" })
    expect(result.segments.at(-1)).toMatchObject({
      end: Buffer.byteLength(result.content, "utf8"),
      end_ms: (count - 1) * 1000 + 900,
    })
    let cursor = 0
    for (const [index, segment] of raw.segments.entries()) {
      const start = cursor
      const end = start + Buffer.byteLength(segment.text, "utf8")
      cursor = end + 1
      const merged = result.segments.find((candidate) => candidate.start <= start && candidate.end >= end)
      expect(merged, `segment ${index}`).toBeDefined()
      expect(merged?.start_ms).toBeLessThanOrEqual(segment.start_ms)
      expect(merged?.end_ms).toBeGreaterThanOrEqual(segment.end_ms)
    }
    const meta = audioSegmentsMeta(result)
    expect(meta).toMatchObject({ merged_from: count })
    expect(meta).not.toHaveProperty("truncated_from")
  })

  test("a merged span keeps a speaker only when every merged segment agrees", () => {
    const count = MAX_POSITIONAL_META_ENTRIES + 2
    const raw: RawAsr = { segments: Array.from({ length: count }, (_, index) => ({
      id: `s${index}`, start_ms: index, end_ms: index + 1, text: "x", words: [], speaker: index % 2 === 0 ? "a" : "b",
    })) }
    for (const segment of assembleAudio(raw).segments) expect(segment).not.toHaveProperty("speaker")
  })

  test("at or under the limit nothing is merged", () => {
    const raw: RawAsr = { segments: Array.from({ length: MAX_POSITIONAL_META_ENTRIES }, (_, index) => ({
      id: `s${index}`, start_ms: index, end_ms: index + 1, text: "x", words: [],
    })) }
    const result = assembleAudio(raw)
    expect(result.segments).toHaveLength(MAX_POSITIONAL_META_ENTRIES)
    expect(audioSegmentsMeta(result)).not.toHaveProperty("merged_from")
  })
})

describe("recognition validation port", () => {
  const reject = <T>(): OutputValidator<T> => ({ safeParse: () => ({ success: false, error: { issues: [{ message: "invalid fixture" }] } }) })
  test("plain text and malformed JSON honestly downgrade", () => {
    const reader = createRecognitionReader({ ocr: reject(), asr: reject() })
    expect(reader.readOcrStdout(" plain ")).toMatchObject({ kind: "text", text: "plain" })
    expect(reader.readAsrStdout("{oops")).toMatchObject({ kind: "text", text: "{oops" })
    expect(reader.readOcrStdout("{}")).toMatchObject({ kind: "text", reason: expect.stringContaining("invalid fixture") })
  })
  test("a replacement validator plugs in without changing the reader", () => {
    const lines = [line("text", 0)]
    const reader = createRecognitionReader({ ocr: { safeParse: () => ({ success: true, data: { lines } }) }, asr: reject() })
    expect(reader.readOcrStdout("{}")).toEqual({ kind: "structured", value: lines })
  })
})

describe("structured output that fails the contract", () => {
  const rejectAll: OutputValidator<never> = { safeParse: () => ({ success: false, error: { issues: [{ message: "segments must be monotonic" }] } }) }
  const reader = createRecognitionReader({ ocr: rejectAll, asr: rejectAll })

  test("ASR keeps the joined segment texts, never the raw JSON", () => {
    const stdout = JSON.stringify({ segments: [{ id: "a", start_ms: 0, end_ms: 10, text: "第一句", words: [] }, { id: "b", start_ms: 5, end_ms: 20, text: "第二句", words: [] }] })
    const outcome = reader.readAsrStdout(stdout)
    expect(outcome).toMatchObject({ kind: "text", text: "第一句\n第二句" })
    expect(outcome.kind === "text" ? outcome.reason : "").toContain("segments must be monotonic")
  })

  test("OCR keeps the joined line texts, never the raw JSON", () => {
    const stdout = JSON.stringify({ lines: [{ text: "发票号码 12345678", order: 0, extra: 1 }, { text: "金额 ¥1,280.00", order: 1 }] })
    expect(reader.readOcrStdout(stdout)).toMatchObject({ kind: "text", text: "发票号码 12345678\n金额 ¥1,280.00" })
  })

  test("JSON that is not a recognition shape is still treated as recognised text", () => {
    const stdout = '{"code": "console.log(1)"}'
    expect(reader.readOcrStdout(stdout)).toMatchObject({ kind: "text", text: stdout })
  })
})

describe("explicit OCR text-only host protocol", () => {
  const reject: OutputValidator<never> = { safeParse: () => ({ success: false, error: { issues: [{ message: "not spatial" }] } }) }
  const reader = createRecognitionReader({ ocr: reject, asr: reject })
  const envelope = { protocol: "mirabase.ocr-text.v1", text: "中😀\n第二行", reason: "missing_or_invalid_coordinates" }

  test("reads just the recognised text and records the missing coordinates", () => {
    expect(reader.readOcrStdout(`${JSON.stringify(envelope)}\n`)).toEqual({
      kind: "text",
      text: envelope.text,
      reason: expect.stringContaining("missing_or_invalid_coordinates"),
    })
  })

  test.each([
    ["empty text", { ...envelope, text: "" }],
    ["blank text", { ...envelope, text: " \n " }],
    ["null text", { ...envelope, text: null }],
    ["unknown reason", { ...envelope, reason: "provider_failed" }],
    ["extra field", { ...envelope, extra: 1 }],
    ["missing fields", { protocol: envelope.protocol }],
    ["positional lines", { ...envelope, lines: [] }],
  ])("a malformed known envelope fails closed instead of becoming body JSON: %s", (_name, payload) => {
    expect(() => reader.readOcrStdout(JSON.stringify(payload))).toThrow(/OCR/)
  })

  test("recognised JSON code is preserved as text without being interpreted again", () => {
    const code = JSON.stringify(envelope)
    expect(reader.readOcrStdout(JSON.stringify({ ...envelope, text: code }))).toMatchObject({ kind: "text", text: code })
    const other = '{"protocol":"application.v1","text":"code"}'
    expect(reader.readOcrStdout(other)).toMatchObject({ kind: "text", text: other })
  })

  test("ASR does not interpret the OCR protocol", () => {
    const stdout = JSON.stringify(envelope)
    expect(reader.readAsrStdout(stdout)).toMatchObject({ kind: "text", text: stdout })
  })
})
