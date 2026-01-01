import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { MAX_POSITIONAL_META_ENTRIES, normalizeDocumentText, type AudioSegment } from "@mirabase/document-parsing"
import { chunkLocatorColumns, chunkLocatorSets } from "@mirabase/evidence"
import { parseTextFile } from "./parsers.js"
import { subtitleFormat } from "./subtitle.js"

type AppCue = { startMs: number; start: number; end: number; text: string }
const golden = JSON.parse(readFileSync(new URL("./fixtures/subtitle-cues.cases.json", import.meta.url), "utf8")) as {
  files: { filename: string; mime?: string; expected: boolean }[]
  bodies: { id: string; body: string; cues: AppCue[]; at: { ms: number; start: number | null }[] }[]
  lines: { startMs: number; text: string; speaker?: string; line: string }[]
}

// Test-only App reader logic, mirrored from the App's subtitle cue reader (packages/contracts/src/subtitle-cues.ts there).
// The unmodified App fixture above pins this consumer independently of Core's formatter.
const CUE_LINE = /^\[(\d{1,4}):(\d{2})(?::(\d{2}))?\][ \t]+(\S.*)$/u
function appSubtitleCues(body: string): AppCue[] {
  const cues: AppCue[] = []
  let nonEmpty = 0
  let offset = 0
  for (const raw of body.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (line.trim() !== "") {
      nonEmpty += 1
      const match = CUE_LINE.exec(line)
      if (match !== null) {
        const first = Number(match[1]), second = Number(match[2]), third = match[3] === undefined ? undefined : Number(match[3])
        if (second < 60 && (third === undefined || third < 60)) {
          const seconds = third === undefined ? first * 60 + second : first * 3600 + second * 60 + third
          const startMs = seconds * 1000
          const previous = cues.at(-1)
          if (previous !== undefined && startMs < previous.startMs) return []
          cues.push({ startMs, start: offset, end: offset + line.length, text: match[4]!.trimEnd() })
        }
      }
    }
    offset += raw.length + 1
  }
  return cues.length > 0 && cues.length * 2 >= nonEmpty ? cues : []
}
function appSubtitleCueAt(cues: readonly AppCue[], ms: number): AppCue | undefined {
  if (cues.length === 0) return undefined
  let found = cues[0]!
  for (const cue of cues) {
    if (cue.startMs > ms) break
    found = cue
  }
  return found
}

type InputCue = { startMs: number; endMs: number; text: string; speaker?: string }
// Build original SRT/VTT input, not the expected Core body. Golden bodies remain literal.
function sourceClock(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return `${String(Math.floor(seconds / 3600)).padStart(2, "0")}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`
}
function parseCues(format: "srt" | "vtt", cues: readonly InputCue[]) {
  const body = cues.map((cue, index) => `${index + 1}\n${sourceClock(cue.startMs)} --> ${sourceClock(cue.endMs)}\n${cue.speaker === undefined ? "" : `<v ${cue.speaker}>`}${cue.text}`).join("\n\n")
  return parseTextFile({ filename: `golden.${format}`, mime: format === "srt" ? "text/plain" : "text/vtt", bytes: Buffer.from(`${format === "vtt" ? "WEBVTT\n\n" : ""}${body}`) })
}

test.each(golden.files)("App subtitle filename/MIME case: $filename", file => {
  expect(subtitleFormat({ filename: file.filename, mime: file.mime ?? "text/plain" }) !== undefined).toBe(file.expected)
})

test.each(golden.bodies)("App reader golden case: $id", body => {
  const cues = appSubtitleCues(body.body)
  expect(cues).toEqual(body.cues)
  for (const point of body.at) expect(appSubtitleCueAt(cues, point.ms)?.start ?? null).toBe(point.start)
})

for (const format of ["srt", "vtt"] as const) {
  test.each(golden.lines)(`${format} emits the App golden line: $line`, line => {
    const parsed = parseCues(format, [{ ...line, endMs: line.startMs + 1501 }])
    expect(parsed.content).toBe(line.line)
    expect(appSubtitleCues(parsed.content)).toHaveLength(1)
    expect(parsed.meta?.["audio_segments"]).toMatchObject({ segments: [{ start: 0, end: Buffer.byteLength(line.line), start_ms: line.startMs, end_ms: line.startMs + 1501, ...(line.speaker === undefined ? {} : { speaker: line.speaker }) }] })
  })

  test.each(golden.bodies.filter(body => body.cues.length > 0))(`${format} output satisfies the App reader: $id`, body => {
    const parsed = parseCues(format, body.cues.map((cue, index) => ({ startMs: cue.startMs + index * 100, endMs: cue.startMs + index * 100 + 1501, text: cue.text })))
    const expected = body.cues.map(cue => body.body.slice(cue.start, cue.end)).join("\n")
    expect(parsed.content).toBe(expected)
    expect(appSubtitleCues(parsed.content).map(({ startMs, text }) => ({ startMs, text }))).toEqual(body.cues.map(({ startMs, text }) => ({ startMs, text })))
    expect(normalizeDocumentText(parsed.content)).toBe(parsed.content)
  })

  test(`${format} sorts cues stably and maps whole Unicode lines to exact milliseconds and audio locators`, () => {
    const parsed = parseCues(format, [
      { startMs: 2001, endMs: 4200, text: "乙" },
      { startMs: 1999, endMs: 3500, text: "  中😀\n 文  ", speaker: "小王" },
      { startMs: 2001, endMs: 2500, text: "丙" },
    ])
    expect(parsed.content).toBe("[0:01] 小王：中😀 文\n[0:02] 乙\n[0:02] 丙")
    expect(parsed.meta?.["audio_segments"]).toMatchObject({ segments: [
      { start: 0, end: 27, start_ms: 1999, end_ms: 3500, speaker: "小王" },
      { start: 28, end: 38, start_ms: 2001, end_ms: 4200 },
      { start: 39, end: 49, start_ms: 2001, end_ms: 2500 },
    ] })
    const spans = [{ start: 0, end: 15 }, { start: 16, end: 24 }, { start: 25, end: 33 }]
    expect(chunkLocatorColumns(parsed.content, spans, parsed.meta)).toEqual([
      { charStart: 0, charEnd: 27, page: null, startMs: 1999, endMs: 3500 },
      { charStart: 28, charEnd: 38, page: null, startMs: 2001, endMs: 4200 },
      { charStart: 39, charEnd: 49, page: null, startMs: 2001, endMs: 2500 },
    ])
    expect(chunkLocatorSets(parsed.content, spans, parsed.meta).map(chunk => chunk.locations.filter(locator => locator.type === "audio-range"))).toEqual([
      [{ type: "audio-range", start_ms: 1999, end_ms: 3500 }],
      [{ type: "audio-range", start_ms: 2001, end_ms: 4200 }],
      [{ type: "audio-range", start_ms: 2001, end_ms: 2500 }],
    ])
    expect(appSubtitleCueAt(appSubtitleCues(parsed.content), 2500)?.text).toBe("丙")
  })

  test(`${format} keeps one metadata segment per line beyond the recording merge limit`, () => {
    const count = MAX_POSITIONAL_META_ENTRIES + 1
    const parsed = parseCues(format, Array.from({ length: count }, (_, index) => ({ startMs: index * 1000 + 123, endMs: index * 1000 + 987, text: `句${index}😀`, speaker: "甲" })))
    const timeline = parsed.meta?.["audio_segments"] as { segments: AudioSegment[] }
    expect(timeline.segments).toHaveLength(count)
    expect(timeline).not.toHaveProperty("merged_from")
    const lines = parsed.content.split("\n")
    expect(lines).toHaveLength(count)
    const bytes = Buffer.from(parsed.content)
    for (const [index, segment] of timeline.segments.entries()) {
      expect(bytes.subarray(segment.start, segment.end).toString("utf8")).toBe(lines[index])
      expect(segment).toMatchObject({ start_ms: index * 1000 + 123, end_ms: index * 1000 + 987, speaker: "甲" })
    }
  })

  test(`${format} treats an empty voice tag as an unnamed speaker`, () => {
    const parsed = parseCues(format, [{ startMs: 5000, endMs: 6000, text: "第一句", speaker: "   " }])
    expect(parsed.content).toBe("[0:05] 第一句")
    expect(parsed.meta?.["audio_segments"]).toMatchObject({ segments: [{ start: 0, end: 16, start_ms: 5000, end_ms: 6000 }] })
    expect((parsed.meta?.["audio_segments"] as { segments: AudioSegment[] }).segments[0]).not.toHaveProperty("speaker")
  })
}
