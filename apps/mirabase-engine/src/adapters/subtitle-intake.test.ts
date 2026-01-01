import { readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { assembleAudio, audioSegmentsMeta } from "@mirabase/document-parsing"
import { chunkSpans } from "@mirabase/chunking"
import { chunkLocatorSets } from "@mirabase/evidence"
import { classifyFile, isSupportedUpload, parseTextFile } from "./parsers.js"

const fixture = (name: string) => ({ filename: name, mime: "text/plain", bytes: readFileSync(new URL(`./fixtures/${name}`, import.meta.url)) })
const locations = (content: string, meta: unknown) => chunkLocatorSets(content, chunkSpans(content), meta).flatMap((chunk) => chunk.locations.filter((locator) => locator.type === "audio-range"))

test("SRT becomes clean text with the same millisecond evidence as recorded audio", () => {
  const parsed = parseTextFile(fixture("meeting.srt"))
  expect(parsed.content).toBe("[1:02] 你好，世界。 第二行\n[1:04] 继续讨论")
  expect(parsed.meta?.["subtitle"]).toEqual({ format: "srt", cue_count: 2, duration_ms: 65000 })
  const recorded = assembleAudio({ segments: [
    { id: "1", start_ms: 62345, end_ms: 64000, text: "你好，世界。 第二行", words: [] },
    { id: "2", start_ms: 64000, end_ms: 65000, text: "继续讨论", words: [] },
  ] })
  expect(locations(parsed.content, parsed.meta)).toEqual(locations(recorded.content, { modality: "audio", audio_segments: audioSegmentsMeta(recorded) }))
  expect(locations(parsed.content, parsed.meta)).toEqual([
    { type: "audio-range", start_ms: 62345, end_ms: 64000 },
    { type: "audio-range", start_ms: 64000, end_ms: 65000 },
  ])
})

test("VTT skips metadata, preserves speakers, decodes entities and deduplicates rolling cues", () => {
  const parsed = parseTextFile(fixture("meeting.vtt"))
  expect(parsed.content).toBe("[0:01] 小王：今天 & 明天 <计划>\n[0:02] 继续讨论")
  expect(parsed.meta?.["subtitle"]).toEqual({ format: "vtt", cue_count: 2, duration_ms: 4000 })
  expect(parsed.meta?.["audio_segments"]).toMatchObject({ segments: [
    { start_ms: 1000, end_ms: 2500, speaker: "小王" }, { start_ms: 2500, end_ms: 4000 },
  ] })
})

test.each(["application/x-subrip", "text/srt", "text/vtt"])("subtitle MIME %s is accepted", (mime) => {
  expect(isSupportedUpload("subtitle", mime)).toBe(true)
  expect(classifyFile("subtitle", mime)).toBe("text")
})

test("subtitle times accept over 99 hours, missing milliseconds, BOM and CRLF", () => {
  const parsed = parseTextFile({ filename: "long.srt", mime: "text/plain", bytes: Buffer.from("\ufeff100:01:02 --> 100:01:03.25\r\n{\\an8}边界\r\n") })
  expect(parsed.content).toBe("[100:01:02] 边界")
  expect(locations(parsed.content, parsed.meta)).toEqual([{ type: "audio-range", start_ms: 360062000, end_ms: 360063250 }])
})


test("growing duplicate cues retain the longest text once per speaker", () => {
  const parsed = parseTextFile({ filename: "rolling.vtt", mime: "text/vtt", bytes: Buffer.from("WEBVTT\n\n00:01 --> 00:02\n<v 小王>今天\n\n00:01 --> 00:02\n<v 小王>今天讨论预算\n\n00:01 --> 00:02\n<v 小王>今天讨论预算") })
  expect(parsed.content).toBe("[0:01] 小王：今天讨论预算")
  expect(parsed.meta?.["subtitle"]).toMatchObject({ cue_count: 1 })
})
